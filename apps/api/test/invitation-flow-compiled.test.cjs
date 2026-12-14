const assert = require("node:assert/strict");
const { createHmac } = require("node:crypto");
const test = require("node:test");
const Fastify = require("fastify");

function useFixture(path, exports) {
  const id = require.resolve(path);
  require.cache[id] = { id, filename: id, loaded: true, exports };
}

test("compiled invitation routes report preflight blocks, reconcile signed receipts and retry only safe failures", async (t) => {
  const campaignId = "00000000-0000-4000-8000-000000000001";
  const base = {
    campaignId,
    status: "PROCESSING",
    attempts: 1,
    sentAt: null,
    lastError: null,
    failureKind: null,
  };
  const rows = [
    { ...base, id: "delivered", messageLogId: 1 },
    { ...base, id: "rejected", messageLogId: 2 },
    { ...base, id: "replaced-attempt", messageLogId: 4, attempts: 2 },
    {
      ...base,
      id: "safe",
      messageLogId: null,
      status: "FAILED",
      failureKind: "RETRYABLE",
    },
    {
      ...base,
      id: "omitted",
      messageLogId: null,
      status: "FAILED",
      failureKind: "OMITTED",
    },
    {
      ...base,
      id: "uncertain",
      messageLogId: null,
      status: "FAILED",
      failureKind: "NEEDS_REVIEW",
    },
  ];
  const logs = [1, 2, 3, 4].map((id) => ({
    id,
    messageId: "message-" + id,
    status: "sent",
    providerStatus: "accepted",
    provider: "KAPSO",
    templateUsed: "raffle_invitation_open",
    jobId: "job-" + id,
    errorMessage: null,
  }));
  const campaign = {
    id: campaignId,
    raffleId: 5,
    invitationType: "OPEN",
    status: "PROCESSING",
    totalRecipients: rows.length,
    recipients: rows,
  };
  const match = (row, where) =>
    Object.entries(where).every(([key, value]) =>
      value && typeof value === "object" && "in" in value
        ? value.in.includes(row[key])
        : row[key] === value,
    );
  const storePrisma = {
    user: {
      findUnique: async () => ({
        id: 1,
        name: "Tester",
        role: "ADMIN",
        active: true,
      }),
    },
    setting: {
      findMany: async () => [{ key: "whatsapp_main_provider", value: "KAPSO" }],
    },
    whatsappChannel: { findMany: async () => [] },
    whatsappMessageLog: {
      findFirst: async ({ where }) =>
        logs.find((row) => match(row, where)) || null,
      findMany: async ({ where }) => logs.filter((row) => match(row, where)),
      update: async ({ where, data }) =>
        Object.assign(
          logs.find((row) => row.id === where.id),
          data,
        ),
    },
  };
  const rafflePrisma = {
    raffleInvitationRecipient: {
      findFirst: async ({ where }) =>
        rows.find((row) => match(row, where)) || null,
      findUnique: async ({ where }) =>
        rows.find((row) => match(row, where)) || null,
      updateMany: async ({ where, data }) => {
        const matched = rows.filter((row) => match(row, where));
        matched.forEach((row) => Object.assign(row, data));
        return { count: matched.length };
      },
      groupBy: async () =>
        [...new Set(rows.map((row) => row.status))].map((status) => ({
          status,
          _count: { _all: rows.filter((row) => row.status === status).length },
        })),
    },
    raffleInvitationCampaign: {
      findFirst: async () => campaign,
      findUnique: async () => campaign,
      update: async ({ data }) => Object.assign(campaign, data),
    },
    $queryRaw: async () => [],
    $transaction: async (callback) => callback(rafflePrisma),
  };
  const queued = [];
  useFixture("@nexus/db/store", { storePrisma });
  useFixture("@nexus/db/raffle", { rafflePrisma });
  useFixture("@nexus/db/platform", {});
  useFixture("../dist/queues/whatsapp.queue", {
    whatsappQueue: {
      getJob: async () => ({ data: { kind: "raffle-invitation" } }),
      add: async (_name, data) => queued.push(data),
    },
  });
  for (const path of [
    "ticket-release",
    "reservation-reminder",
    "payment-hold-release",
    "order-release",
    "media-processing",
  ]) {
    useFixture("../dist/queues/" + path + ".queue", {});
  }
  useFixture(
    "../dist/modules/raffle/ticket-sales/ticket-availability.events",
    {},
  );
  useFixture(
    "../dist/modules/raffle/ticket-sales/raffle-whatsapp-assistant.service",
    {},
  );
  process.env.KAPSO_API_KEY = "local-fixture";
  process.env.KAPSO_DELIVERY_ENABLED = "true";
  process.env.KAPSO_WEBHOOK_SECRET = "local-fixture-secret";
  process.env.EVOLUTION_WEBHOOK_TOKEN = "local-evolution-token";
  const {
    raffleRoutes,
  } = require("../dist/modules/raffle/raffles/raffle.routes");
  const {
    kapsoWebhookRoutes,
  } = require("../dist/modules/store/whatsapp-channels/kapso-pilot.routes");
  const {
    evolutionWebhookRoutes,
  } = require("../dist/modules/store/whatsapp-channels/evolution-webhook.routes");
  const {
    assertRaffleCampaignReady,
  } = require("../dist/services/whatsapp/campaign-preflight");
  const {
    raffleInvitationCampaignService,
  } = require("../dist/modules/raffle/raffles/raffle-invitation-campaign.service");
  t.mock.method(raffleInvitationCampaignService, "createCampaign", () =>
    assertRaffleCampaignReady("RAFFLE_INVITATION_OPEN"),
  );
  const app = Fastify();
  t.after(() => app.close());
  app.decorate("storePrisma", storePrisma);
  app.decorate("rafflePrisma", rafflePrisma);
  app.decorate("authenticate", async (request) => {
    request.user = { id: 1 };
  });
  await app.register(raffleRoutes);
  await app.register(kapsoWebhookRoutes);
  await app.register(evolutionWebhookRoutes);

  const blocked = await app.inject({
    method: "POST",
    url: "/admin/5/invitations",
    payload: {},
  });
  assert.equal(blocked.statusCode, 409, blocked.body);
  assert.equal(blocked.json().code, "WHATSAPP_ROUTE_UNAVAILABLE");

  async function receipt(logId, status) {
    const payload = JSON.stringify({
      message: { id: "message-" + logId, kapso: { status } },
    });
    const response = await app.inject({
      method: "POST",
      url: "/kapso",
      payload,
      headers: {
        "content-type": "application/json",
        "x-webhook-event": "whatsapp.message." + status,
        "x-webhook-signature": createHmac(
          "sha256",
          process.env.KAPSO_WEBHOOK_SECRET,
        )
          .update(payload)
          .digest("hex"),
      },
    });
    assert.equal(response.statusCode, 200, response.body);
  }

  await receipt(1, "delivered");
  await receipt(1, "failed");
  await receipt(2, "failed");
  await receipt(2, "sent");
  await receipt(3, "failed");
  assert.equal(rows[0].status, "SENT");
  assert.equal(rows[1].status, "FAILED");
  assert.equal(rows[1].failureKind, "REJECTED");
    assert.equal(logs[1].status, "failed");
  assert.equal(rows[2].status, "PROCESSING");
  assert.equal(campaign.sentCount, 1);
  assert.equal(campaign.failedCount, 4);
  assert.equal(
    queued.length,
    0,
    "provider rejections must not schedule fallback for invitations",
  );

  const evolutionReceipt = await app.inject({
    method: "POST",
    url: "/evolution",
    headers: { "x-evolution-token": process.env.EVOLUTION_WEBHOOK_TOKEN },
    payload: {
      event: "messages.update",
      data: { key: { id: "message-4" }, status: "DELIVERY_ACK" },
    },
  });
  assert.equal(evolutionReceipt.statusCode, 200, evolutionReceipt.body);
  assert.equal(rows[2].status, "SENT");
  assert.equal(campaign.sentCount, 2);

  t.mock.method(
    require("../dist/services/whatsapp/campaign-preflight"),
    "assertRaffleCampaignReady",
    async () => {},
  );
  const overview = await raffleInvitationCampaignService.retryFailed(
    rafflePrisma,
    storePrisma,
    5,
    campaignId,
  );
  assert.deepEqual(
    queued.map((job) => job.campaignRecipientId),
    ["safe"],
  );
  assert.equal(rows[1].status, "FAILED");
  assert.equal(rows[4].failureKind, "OMITTED");
  assert.equal(rows[5].failureKind, "NEEDS_REVIEW");
  assert.deepEqual(overview.failureCounts, {
    RETRYABLE: 0,
    REJECTED: 1,
    OMITTED: 1,
    NEEDS_REVIEW: 1,
  });
});

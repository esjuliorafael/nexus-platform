import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DelayedError, Queue, QueueEvents, Worker } from "bullmq";
import test from "node:test";
import Redis from "ioredis";
import { reserveSend } from "../src/services/whatsapp/campaign-gate";
import {
  allowedAt,
  jobCategory,
  nextSendAt,
  paymentReminderAt,
  recordProviderFailure,
  retryDelay,
} from "../src/services/whatsapp/communication-schedule";

const zone = "America/Mexico_City";
const utc = (time: string) => Date.parse(time + "Z");

test(
  "deferring a send in BullMQ releases the worker without consuming an attempt",
  {
    skip: !process.env.TEST_COMMUNICATION_REDIS_URL,
  },
  async () => {
    const name = "test-communications-" + randomUUID();
    const connection = new Redis(process.env.TEST_COMMUNICATION_REDIS_URL!, {
      maxRetriesPerRequest: null,
    });
    const queue = new Queue(name, { connection });
    const events = new QueueEvents(name, { connection });
    const order: string[] = [];
    const worker = new Worker(
      name,
      async (job, token) => {
        if (job.name === "campaign" && !job.data.deferred) {
          await job.updateData({ deferred: true });
          await job.moveToDelayed(Date.now() + 350, token);
          order.push("deferred");
          throw new DelayedError();
        }
        order.push(job.name);
        return job.attemptsMade;
      },
      { connection },
    );
    try {
      const campaign = await queue.add(
        "campaign",
        {},
        { attempts: 1, priority: 2 },
      );
      await events.waitUntilReady();
      const until = Date.now() + 3000;
      while (!order.length && Date.now() < until)
        await new Promise((r) => setTimeout(r, 5));
      assert.equal(order[0], "deferred");
      const confirmation = await queue.add("confirmation", {});
      assert.equal(await confirmation.waitUntilFinished(events, 3000), 0);
      assert.equal(await campaign.waitUntilFinished(events, 3000), 0);
      assert.deepEqual(order, ["deferred", "confirmation", "campaign"]);
    } finally {
      await worker.close();
      await events.close();
      await queue.obliterate({ force: true });
      await queue.close();
      connection.disconnect();
    }
  },
);

test("keeps critical and requested sends open and honors local campaign boundaries", () => {
  const midnight = utc("2026-12-13T06:00:00");
  assert.equal(nextSendAt("TRANSACTIONAL", midnight, zone), midnight);
  assert.equal(nextSendAt("ON_DEMAND", midnight, zone), midnight);
  assert.equal(
    nextSendAt("OPERATIONAL", midnight, zone),
    utc("2026-12-13T14:00:00"),
  );
  assert.equal(
    nextSendAt("PROMOTIONAL", midnight, zone),
    utc("2026-12-13T16:00:00"),
  );
  assert.equal(
    allowedAt("PROMOTIONAL", utc("2026-12-14T01:00:00"), zone),
    false,
  );
  assert.equal(
    nextSendAt("PROMOTIONAL", utc("2026-03-08T08:00:00"), "America/New_York"),
    utc("2026-03-08T14:00:00"),
  );
});

test("advances overnight reminders only if both margins can be met", () => {
  const expiry = utc("2026-12-13T12:00:00");
  assert.equal(
    paymentReminderAt(utc("2026-12-12T12:00:00"), expiry, 4, zone),
    utc("2026-12-13T02:59:00"),
  );
  assert.equal(
    paymentReminderAt(utc("2026-12-13T01:00:00"), expiry, 4, zone),
    null,
  );
  assert.equal(
    paymentReminderAt(
      utc("2026-12-12T08:00:00"),
      utc("2026-12-13T23:00:00"),
      1,
      zone,
    ),
    utc("2026-12-13T20:59:00"),
  );
});

test("retries only known transient provider failures using category intervals", () => {
  const limited = Object.assign(new Error("rate limited"), { statusCode: 429 });
  assert.equal(retryDelay("PROMOTIONAL", 1, limited), -1);
  recordProviderFailure(limited);
  assert.equal(retryDelay("TRANSACTIONAL", 4, limited), 900000);
  assert.equal(retryDelay("PROMOTIONAL", 1, limited), 300000);
  assert.equal(retryDelay("PROMOTIONAL", 2, limited), 1800000);
  assert.equal(retryDelay("PROMOTIONAL", 3, limited), -1);
  const ambiguous = Object.assign(new Error("socket closed"), {
    code: "ECONNRESET",
  });
  recordProviderFailure(ambiguous);
  assert.equal(retryDelay("TRANSACTIONAL", 1, ambiguous), -1);
  const data = {
    kind: "raffle-participant-coupon",
    campaignRecipientId: "id",
    recipientPhone: "+525555555555",
  } as const;
  assert.equal(jobCategory(data), "PROMOTIONAL");
  assert.equal(jobCategory({ ...data, compensation: true }), "OPERATIONAL");
});

test(
  "Redis serializes sender slots and rolling quotas across campaigns",
  {
    skip: !process.env.TEST_COMMUNICATION_REDIS_URL,
  },
  async () => {
    const url = process.env.TEST_COMMUNICATION_REDIS_URL!;
    const a = new Redis(url, {
      maxRetriesPerRequest: 1,
      retryStrategy: () => null,
    });
    const b = new Redis(url, {
      maxRetriesPerRequest: 1,
      retryStrategy: () => null,
    });
    const key = "test:communication:" + randomUUID();
    const hour = 3600000;
    const limits = [24 * hour, 1, 168 * hour, 2, 720 * hour, 6];
    const now = Date.now();
    const reserve = (
      client: Redis,
      sender: string,
      id: string,
      hours = 0,
      interval = 5000,
    ) =>
      client.eval(
        reserveSend,
        2,
        key + ":" + sender,
        key + ":recipient",
        now + hours * hour,
        interval,
        id,
        ...limits,
      );
    try {
      const concurrent = await Promise.all([
        reserve(a, "a", "first"),
        reserve(b, "b", "second"),
      ]);
      assert.deepEqual(concurrent.sort(), [-1, 0]);
      const admitted =
        concurrent.includes(0) &&
        (await a.zrange(key + ":recipient", 0, -1))[0];
      assert.ok(admitted);
      const heldSender = admitted === "first" ? "a" : "b";
      assert.ok(Number(await reserve(a, heldSender, "")) > 0);
      assert.equal(await reserve(b, "replacement", admitted), 0);
      assert.equal(await a.zcard(key + ":recipient"), 1);
      assert.equal(await reserve(a, "c", "third", 24), 0);
      assert.equal(await reserve(a, "d", "fourth", 48), -1);
      assert.equal(await reserve(a, "e", "fourth", 168), 0);
      for (const [index, time] of [192, 336, 360].entries()) {
        assert.equal(
          await reserve(a, "extra" + index, "extra" + index, time),
          0,
        );
      }
      assert.equal(await reserve(a, "overflow", "overflow", 504), -1);
      assert.equal(await reserve(a, "after", "after", 720), 0);
    } finally {
      try {
        if (a.status === "ready") {
          const keys = await a.keys(key + "*");
          if (keys.length) await a.del(...keys);
        }
      } finally {
        a.disconnect();
        b.disconnect();
      }
    }
  },
);

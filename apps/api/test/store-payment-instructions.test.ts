import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { storePrisma } from "@nexus/db/store";
import {
  handleStoreWhatsappMessage,
  prepareAutomaticStorePaymentInstructions,
} from "../src/modules/store/orders/store-payment-instructions.service";
import { storePaymentInstructionTrigger } from "../src/modules/store/orders/store-payment-instructions-policy";
import { getInitialWhatsappLogStatus } from "../src/services/whatsapp/whatsapp-send.service";

const fakePrisma = (orders: unknown[]) => ({
  order: {
    findMany: async () => orders,
  },
});

test("ignores ordinary inbound text in the store payment assistant", async () => {
  const result = await handleStoreWhatsappMessage({
    storePrisma: fakePrisma([]) as any,
    phone: "2218626379",
    text: "Hola",
  });

  assert.deepEqual(result, { handled: false, reply: null });
});

test("reports when PAGOS has no active pending order for the phone", async () => {
  const result = await handleStoreWhatsappMessage({
    storePrisma: fakePrisma([]) as any,
    phone: "+52 221 862 6379",
    text: "PAGOS",
  });

  assert.equal(result.handled, true);
  assert.match(result.reply || "", /No encontramos una orden pendiente/);
});

test("requires an order number when the phone has multiple pending orders", async () => {
  const result = await handleStoreWhatsappMessage({
    storePrisma: fakePrisma([
      {
        id: 41,
        customerName: "Cliente",
        total: 500,
        paymentMethod: "TRANSFER",
        expiresAt: new Date(Date.now() + 60 * 60 * 1000),
        items: [],
      },
      {
        id: 42,
        customerName: "Cliente",
        total: 700,
        paymentMethod: "TRANSFER",
        expiresAt: new Date(Date.now() + 60 * 60 * 1000),
        items: [],
      },
    ]) as any,
    phone: "2218626379",
    text: "PAGOS",
  });

  assert.equal(result.handled, true);
  assert.equal(result.paymentInstructions, undefined);
  assert.match(result.reply || "", /#41, #42/);
  assert.match(result.reply || "", /PAGOS <número de orden>/);
});

const expiry = new Date(Date.now() + 3600_000);
const phone = "+522218626379";
const log = {
  id: 12,
  orderId: "41",
  recipientPhone: phone,
  status: "delivered",
  provider: "KAPSO" as const,
  sentAt: new Date(),
  responsePayload: {
    nexusRouting: {
      storeReservationNotice: {
        sourceJobId: "original-notice",
        sourceTimestamp: Date.now(),
        sourceKind: "order",
        orderKind: { type: "mixed" },
        expiresAt: expiry.toISOString(),
      },
    },
  },
};

test("only delivered or read reservation notices schedule one follow-up per source", () => {
  const delivered = storePaymentInstructionTrigger(log, "delivered");
  assert.ok(delivered);
  assert.equal(getInitialWhatsappLogStatus("delivered", "id"), "delivered");
  assert.equal(getInitialWhatsappLogStatus("accepted", "id"), "sent");
  for (const status of ["accepted", "sent", "server_ack", "failed"]) {
    assert.equal(storePaymentInstructionTrigger(log, status), null);
  }
  const fallback = { ...log, id: 13, provider: "EVOLUTION" as const };
  assert.equal(
    storePaymentInstructionTrigger(fallback, "read")?.jobId,
    delivered.jobId,
  );
  const restored = {
    ...log,
    responsePayload: {
      nexusRouting: {
        storeReservationNotice: {
          ...log.responsePayload.nexusRouting.storeReservationNotice,
          sourceJobId: "restored-notice",
          sourceKind: "order-restored",
        },
      },
    },
  };
  assert.notEqual(
    storePaymentInstructionTrigger(restored, "read")?.jobId,
    delivered.jobId,
  );
  assert.equal(
    storePaymentInstructionTrigger({ ...log, responsePayload: {} }, "read"),
    null,
  );
});

test(
  "store and raffle follow-ups share the same delay and deduplicate repeated acknowledgements",
  {
    skip: !process.env.TEST_COMMUNICATION_REDIS_URL,
  },
  async () => {
    process.env.REDIS_URL = process.env.TEST_COMMUNICATION_REDIS_URL;
    process.env.QUEUE_NAMESPACE = "test-store-instructions-" + randomUUID();
    const { whatsappQueue } = await import("../src/queues/whatsapp.queue");
    const { enqueueStorePaymentInstructionsAfterDelivery } =
      await import("../src/modules/store/orders/store-payment-instructions-queue");
    const { enqueueRafflePaymentInstructionsAfterDelivery } =
      await import("../src/modules/raffle/ticket-sales/raffle-payment-instructions-queue");
    try {
      assert.equal(
        await enqueueStorePaymentInstructionsAfterDelivery(log, "sent"),
        false,
      );
      const raffleNotice = {
        id: "raffle-source",
        data: { kind: "reservation" as const, ticketSaleIds: [1], recipientPhone: phone },
      };
      const fallback = { ...log, id: 13, provider: "EVOLUTION" };
      await Promise.all([
        enqueueStorePaymentInstructionsAfterDelivery(log, "delivered"),
        enqueueStorePaymentInstructionsAfterDelivery(log, "read"),
        enqueueStorePaymentInstructionsAfterDelivery(fallback, "read"),
        enqueueRafflePaymentInstructionsAfterDelivery(raffleNotice),
        enqueueRafflePaymentInstructionsAfterDelivery(raffleNotice),
      ]);
      const jobs = await whatsappQueue.getJobs(["delayed"]);
      assert.equal(jobs.length, 2);
      const storeJob = jobs.find(job => job.data.kind === "store-payment-instructions");
      const raffleJob = jobs.find(job => job.data.kind === "raffle-payment-instructions");
      assert.equal(
        storeJob?.id,
        storePaymentInstructionTrigger(log, "delivered")?.jobId,
      );
      assert.equal(storeJob?.delay, 5000);
      assert.equal(raffleJob?.delay, storeJob?.delay);
    } finally {
      await whatsappQueue.obliterate({ force: true });
      await whatsappQueue.disconnect();
    }
  },
);

test("automatic follow-up reloads and validates the order before preparing current bank and balance", async (t) => {
  const order = {
    id: 41,
    customerName: "Cliente",
    customerPhone: phone,
    status: "PENDING",
    paymentStatus: "PENDING",
    paymentMethod: "TRANSFER",
    total: 4300,
    paidAmount: 0,
    expiresAt: expiry,
    items: [],
  };
  let source = log;
  let newerRestore = false;
  let alreadySent = false;
  let account = "123456789";
  let tokens = 0;
  function stub(target: any, key: string, replacement: Function) {
    const original = target[key];
    target[key] = replacement;
    t.after(() => {
      target[key] = original;
    });
  }
  stub(storePrisma.whatsappMessageLog, "findUnique", async () => source);
  stub(storePrisma.whatsappMessageLog, "findFirst", async () =>
    alreadySent ? { id: 99 } : null,
  );
  stub(storePrisma.order, "findUnique", async () => order);
  stub(storePrisma.orderEvent, "findFirst", async () =>
    newerRestore ? { id: 22 } : null,
  );
  stub(storePrisma.setting, "findMany", async () => [
    { key: "bank_main_name", value: "Banco de prueba" },
    { key: "bank_main_beneficiary", value: "Beneficiario" },
    { key: "bank_main_account", value: account },
  ]);
  stub(storePrisma.storeOrderAccessToken, "create", async () => {
    tokens += 1;
  });
  const data = storePaymentInstructionTrigger(log, "delivered")!.data;
  source = { ...log, status: "sent" };
  assert.equal(await prepareAutomaticStorePaymentInstructions(data), null);
  source = log;
  order.paymentStatus = "APPROVED";
  assert.equal(await prepareAutomaticStorePaymentInstructions(data), null);
  order.paymentStatus = "PENDING";
  order.paymentMethod = "MERCADOPAGO";
  assert.equal(await prepareAutomaticStorePaymentInstructions(data), null);
  order.paymentMethod = "TRANSFER";
  order.customerPhone = "+525555555555";
  assert.equal(await prepareAutomaticStorePaymentInstructions(data), null);
  order.customerPhone = phone;
  order.expiresAt = new Date(Date.now() - 1000);
  assert.equal(await prepareAutomaticStorePaymentInstructions(data), null);
  order.expiresAt = expiry;
  newerRestore = true;
  assert.equal(await prepareAutomaticStorePaymentInstructions(data), null);
  newerRestore = false;
  alreadySent = true;
  assert.equal(await prepareAutomaticStorePaymentInstructions(data), null);
  alreadySent = false;
  account = "N/A";
  await assert.rejects(
    prepareAutomaticStorePaymentInstructions(data),
    /datos bancarios/,
  );
  assert.equal(tokens, 0);
  account = "123456789";
  const ready = await prepareAutomaticStorePaymentInstructions(data);
  assert.equal(ready?.instructions.values.amount, "4,300.00");
  assert.equal(ready?.instructions.values.bank_account, account);
  assert.match(ready?.instructions.values.order_url || "", /\/orders\//);
  assert.equal(tokens, 1);
});

const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { performance } = require("node:perf_hooks");
const test = require("node:test");
const { DelayedError, Queue, QueueEvents, Worker } = require("bullmq");
const Redis = require("ioredis");
const {
  campaignContext,
  reserveCampaignSend,
  WaitForSender,
} = require("../dist/services/whatsapp/campaign-gate");

test("compiled WaitForSender remains identifiable by the worker", () => {
  const error = new WaitForSender(1234);
  assert.ok(error instanceof Error);
  assert.ok(error instanceof WaitForSender);
  assert.equal(error.until, 1234);
});

test("compiled campaign gate defers concurrent sends for at least five seconds", {
  skip: !process.env.TEST_COMMUNICATION_REDIS_URL,
  timeout: 30_000,
}, async (t) => {
  const name = "test-compiled-cadence-" + randomUUID();
  // Set the policy clock to midday regardless of the CI runner's time.
  const hourOffset = ((12 - new Date().getUTCHours() + 36) % 24) - 12;
  const originalZone = process.env.TZ;
  const originalNamespace = process.env.QUEUE_NAMESPACE;
  process.env.TZ = hourOffset === 0 ? "Etc/UTC" : `Etc/GMT${hourOffset > 0 ? "-" : "+"}${Math.abs(hourOffset)}`;
  process.env.QUEUE_NAMESPACE = name;
  t.after(() => {
    if (originalZone === undefined) delete process.env.TZ;
    else process.env.TZ = originalZone;
    if (originalNamespace === undefined) delete process.env.QUEUE_NAMESPACE;
    else process.env.QUEUE_NAMESPACE = originalNamespace;
  });
  const connection = new Redis(process.env.TEST_COMMUNICATION_REDIS_URL, {
    maxRetriesPerRequest: null,
    retryStrategy: () => null,
  });
  const queue = new Queue(name, { connection });
  const events = new QueueEvents(name, { connection });
  const sentAt = [];
  let deferrals = 0;
  const worker = new Worker(name, async (job, token) => {
    try {
      await campaignContext.run({ data: job.data, redis: connection }, () =>
        reserveCampaignSend("KAPSO", "same-sender", job.data.recipientPhone, "raffle_invitation_open"),
      );
    } catch (error) {
      if (!(error instanceof WaitForSender)) throw error;
      deferrals += 1;
      await job.moveToDelayed(error.until, token);
      throw new DelayedError();
    }
    sentAt.push(performance.now());
    return job.attemptsMade;
  }, { connection, concurrency: 3 });
  try {
    await events.waitUntilReady();
    const jobs = await queue.addBulk([1, 2, 3].map((index) => ({
      name: "invitation",
      data: {
        kind: "raffle-invitation",
        campaignRecipientId: String(index),
        recipientPhone: `+52555555555${index}`,
      },
      opts: { attempts: 1 },
    })));
    assert.deepEqual(await Promise.all(jobs.map((job) => job.waitUntilFinished(events, 23_000))), [0, 0, 0]);
    assert.ok(deferrals >= 2);
    assert.equal(sentAt.length, 3);
    for (let index = 1; index < sentAt.length; index += 1) {
      const interval = sentAt[index] - sentAt[index - 1];
      t.diagnostic(`Observed interval: ${interval.toFixed(0)} ms`);
      // Redis enforces 5000 ms; allow a few ms of client scheduling jitter.
      assert.ok(interval >= 4990);
    }
  } finally {
    await worker.close();
    await events.close();
    await queue.obliterate({ force: true });
    const keys = await connection.keys(`${name}-whatsapp-policy:*`);
    if (keys.length) await connection.del(...keys);
    await queue.close();
    connection.disconnect();
  }
});

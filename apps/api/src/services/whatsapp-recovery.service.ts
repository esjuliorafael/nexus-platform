import { rafflePrisma } from "@nexus/db/raffle";
import { storePrisma } from "@nexus/db/store";
import type { Job } from "bullmq";
import { whatsappQueue, type WhatsappJobData } from "../queues/whatsapp.queue";
import { evolutionClient } from "./evolution/evolution.client";
import { getEvolutionConfigFromSettings } from "./evolution/evolution.config";
import {
  isRecoverableWhatsappConnectionError,
  normalizePrincipalInstanceName,
} from "./evolution/whatsapp-delivery.service";

let reconciliationRun: Promise<WhatsappRecoveryResult> | null = null;
const instanceRecoveryRuns = new Map<
  string,
  Promise<{ recovered: number; discarded: number }>
>();

export type WhatsappRecoveryResult = {
  instancesChecked: number;
  instancesOpen: number;
  recovered: number;
  discarded: number;
};

async function isJobStillRelevant(data: WhatsappJobData) {
  if (data.kind === "raffle-ticket-image-cleanup") return false;

  if (data.kind === "order-item-changed") {
    const event = await storePrisma.orderEvent.findFirst({
      where: {
        id: data.eventId,
        orderId: Number(data.orderId),
        eventType: "ORDER_ITEM_REPLACED",
      },
      select: { id: true },
    });
    return Boolean(event);
  }

  if (
    data.kind === "order" ||
    data.kind === "order-cancelled" ||
    data.kind === "order-paid" ||
    data.kind === "order-refunded" ||
    data.kind === "order-restored" ||
    data.kind === "order-reminder"
  ) {
    const order = await storePrisma.order.findUnique({
      where: { id: Number(data.orderId) },
      select: { status: true, paymentStatus: true, mpRefundedAt: true },
    });
    if (!order) return false;

    if (data.kind === "order-cancelled") return order.status === "CANCELLED";
    if (data.kind === "order-paid") {
      return (
        order.status !== "CANCELLED" &&
        order.paymentStatus === "APPROVED" &&
        !order.mpRefundedAt
      );
    }
    if (data.kind === "order-refunded") {
      return order.paymentStatus === "REFUNDED" && Boolean(order.mpRefundedAt);
    }
    return order.status === "PENDING";
  }

  if (
    data.kind === "reservation" ||
    data.kind === "reservation-restored" ||
    data.kind === "reservation-cancelled" ||
    data.kind === "reservation-paid" ||
    data.kind === "reservation-refunded" ||
    data.kind === "reservation-reminder" ||
    data.kind === "raffle-payment-instructions"
  ) {
    const sales = await rafflePrisma.ticketSale.findMany({
      where: { id: { in: data.ticketSaleIds } },
      select: {
        paymentStatus: true,
        paymentMethod: true,
        origin: true,
        mpRefundedAt: true,
      },
    });
    if (sales.length !== data.ticketSaleIds.length) return false;

    if (data.kind === "raffle-payment-instructions") {
      return sales.every(
        (sale) =>
          sale.paymentStatus === "PENDING" &&
          sale.paymentMethod === "TRANSFER" &&
          sale.origin === "PARTICIPANT",
      );
    }

    if (data.kind === "reservation-cancelled") {
      return sales.every((sale) => sale.paymentStatus === "CANCELLED");
    }
    if (data.kind === "reservation-paid") {
      return sales.every(
        (sale) => sale.paymentStatus === "PAID" && !sale.mpRefundedAt,
      );
    }
    if (data.kind === "reservation-refunded") {
      return sales.every(
        (sale) =>
          sale.paymentStatus === "CANCELLED" && Boolean(sale.mpRefundedAt),
      );
    }
    return sales.every((sale) => sale.paymentStatus === "PENDING");
  }

  if (data.kind === "raffle-result") {
    const recipient = await rafflePrisma.raffleResultRecipient.findUnique({
      where: { id: data.campaignRecipientId },
      select: { status: true },
    });
    return Boolean(
      recipient &&
      ["PENDING", "PROCESSING", "FAILED"].includes(recipient.status),
    );
  }

  if (data.kind === "raffle-invitation") {
    const recipient =
      await rafflePrisma.raffleInvitationRecipient.findUnique({
        where: { id: data.campaignRecipientId },
        select: { status: true },
      });
    return Boolean(
      recipient &&
      ["PENDING", "PROCESSING", "FAILED"].includes(recipient.status),
    );
  }

  if (data.kind === "raffle-draw-reminder") {
    const recipient = await rafflePrisma.raffleDrawReminderRecipient.findUnique({
      where: { id: data.campaignRecipientId },
      select: { status: true },
    });
    return Boolean(
      recipient && ["PENDING", "PROCESSING", "FAILED"].includes(recipient.status),
    );
  }

  if (data.kind === "raffle-participant-coupon") {
    const recipient = await rafflePrisma.raffleParticipantCouponRecipient.findUnique({
      where: { id: data.campaignRecipientId },
      select: { status: true },
    });
    return Boolean(
      recipient && ["PENDING", "PROCESSING", "FAILED"].includes(recipient.status),
    );
  }

  if (data.kind === "raffle-draw-reminder-dispatch") {
    return false;
  }

  if (data.kind === "raffle-participation-link-manual") {
    const event = await rafflePrisma.raffleParticipationEvent.findUnique({
      where: { id: data.requestEventId },
      select: { eventType: true },
    });
    return event?.eventType === "PRIVATE_LINK_SEND_REQUESTED";
  }

  if (data.kind === "raffle-communication-test") {
    return true;
  }

  if (
    data.kind === "store-payment-recovery" ||
    data.kind === "store-payment-instructions" ||
    data.kind === "raffle-payment-recovery"
  ) {
    // The payment recovery worker validates the token, hold status and expiry
    // immediately before delivery.
    return true;
  }

  const subscription = await rafflePrisma.raffleOpeningSubscription.findUnique({
    where: { id: data.subscriptionId },
    select: { status: true },
  });
  return Boolean(
    subscription &&
    ["PENDING", "PROCESSING", "FAILED"].includes(subscription.status),
  );
}

async function recoverJob(job: Job<WhatsappJobData>) {
  if (!(await isJobStillRelevant(job.data))) {
    await job.remove();
    return "discarded" as const;
  }

  await job.retry("failed");
  return "recovered" as const;
}

async function runFailedWhatsappJobsRecovery(instanceName: string) {
  const failedLogs = await storePrisma.whatsappMessageLog.findMany({
    where: {
      instanceName,
      status: "failed",
      jobId: { not: null },
    },
    orderBy: { sentAt: "desc" },
    take: 5000,
  });

  const latestRecoverableByJob = new Map<string, (typeof failedLogs)[number]>();
  const inspectedJobIds = new Set<string>();
  for (const log of failedLogs) {
    if (!log.jobId || inspectedJobIds.has(log.jobId)) continue;
    inspectedJobIds.add(log.jobId);
    if (isRecoverableWhatsappConnectionError(log.errorMessage)) {
      latestRecoverableByJob.set(log.jobId, log);
    }
  }

  const jobIds = Array.from(latestRecoverableByJob.keys());
  if (jobIds.length === 0) return { recovered: 0, discarded: 0 };

  const successfulLogs = await storePrisma.whatsappMessageLog.findMany({
    where: {
      jobId: { in: jobIds },
      status: { in: ["sent", "server_ack", "delivered", "read"] },
    },
    select: { jobId: true },
  });
  const completedJobIds = new Set(
    successfulLogs.map((log) => log.jobId).filter(Boolean),
  );

  let recovered = 0;
  let discarded = 0;
  for (const jobId of jobIds) {
    if (completedJobIds.has(jobId)) continue;
    const job = await whatsappQueue.getJob(jobId);
    if (!job || job.data.kind === "raffle-invitation" || (await job.getState()) !== "failed") continue;

    const result = await recoverJob(job);
    if (result === "recovered") recovered += 1;
    else discarded += 1;
  }

  return { recovered, discarded };
}

export function recoverFailedWhatsappJobsForInstance(instanceName: string) {
  const activeRun = instanceRecoveryRuns.get(instanceName);
  if (activeRun) return activeRun;

  const run = runFailedWhatsappJobsRecovery(instanceName).finally(() => {
    instanceRecoveryRuns.delete(instanceName);
  });
  instanceRecoveryRuns.set(instanceName, run);
  return run;
}

async function runWhatsappRecoveryReconciliation(): Promise<WhatsappRecoveryResult> {
  const failedLogs = await storePrisma.whatsappMessageLog.findMany({
    where: {
      status: "failed",
      jobId: { not: null },
    },
    orderBy: { sentAt: "desc" },
    select: { instanceName: true, errorMessage: true },
    take: 5000,
  });
  const instanceNames = Array.from(
    new Set(
      failedLogs
        .filter((log) => isRecoverableWhatsappConnectionError(log.errorMessage))
        .map((log) => log.instanceName)
        .filter((name) => name && name !== "missing"),
    ),
  );

  if (instanceNames.length === 0) {
    return {
      instancesChecked: 0,
      instancesOpen: 0,
      recovered: 0,
      discarded: 0,
    };
  }

  const [globalConfig, principalSetting, channels] = await Promise.all([
    getEvolutionConfigFromSettings(),
    storePrisma.setting.findUnique({
      where: { key: "whatsapp_evolution_instance" },
      select: { value: true },
    }),
    storePrisma.whatsappChannel.findMany({
      where: { active: true, instanceName: { in: instanceNames } },
      select: { instanceName: true, evolutionUrl: true, evolutionKey: true },
    }),
  ]);

  let instancesOpen = 0;
  let recovered = 0;
  let discarded = 0;
  const principalInstanceName = normalizePrincipalInstanceName(
    principalSetting?.value,
  );
  let principalOpen = false;

  if (principalInstanceName && globalConfig.baseUrl && globalConfig.apiKey) {
    try {
      const connection = await evolutionClient.getConnectionState({
        instanceName: principalInstanceName,
        baseUrl: globalConfig.baseUrl,
        apiKey: globalConfig.apiKey,
      });
      principalOpen = connection.instance.state === "open";
    } catch (error: any) {
      console.warn(
        `[WhatsApp recovery] Could not inspect principal ${principalInstanceName}: ${error?.message || error}`,
      );
    }
  }

  for (const instanceName of instanceNames) {
    const channel = channels.find((item) => item.instanceName === instanceName);
    const baseUrl = channel?.evolutionUrl || globalConfig.baseUrl;
    const apiKey = channel?.evolutionKey || globalConfig.apiKey;
    if (!baseUrl || !apiKey) continue;

    let preferredOpen = instanceName === principalInstanceName && principalOpen;
    if (!preferredOpen) {
      try {
        const connection = await evolutionClient.getConnectionState({
          instanceName,
          baseUrl,
          apiKey,
        });
        preferredOpen = connection.instance.state === "open";
      } catch (error: any) {
        console.warn(
          `[WhatsApp recovery] Could not inspect ${instanceName}: ${error?.message || error}`,
        );
      }
    }

    if (!preferredOpen && !principalOpen) continue;

    instancesOpen += 1;
    const result = await recoverFailedWhatsappJobsForInstance(instanceName);
    recovered += result.recovered;
    discarded += result.discarded;
  }

  return {
    instancesChecked: instanceNames.length,
    instancesOpen,
    recovered,
    discarded,
  };
}

export function reconcileRecoverableWhatsappJobs() {
  if (!reconciliationRun) {
    reconciliationRun = runWhatsappRecoveryReconciliation().finally(() => {
      reconciliationRun = null;
    });
  }
  return reconciliationRun;
}

import type {
  PrismaClient as RafflePrismaClient,
  RaffleInvitationRecipient,
} from "@prisma/client-raffle";
import type { WhatsappMessageLog } from "@prisma/client-store";
import { deriveRaffleResultCampaignStatus } from "./raffle-result-communication.utils";

type DeliveryLog = Pick<
  WhatsappMessageLog,
  "id" | "messageId" | "status" | "providerStatus" | "errorMessage"
>;
type RecipientState = Pick<
  RaffleInvitationRecipient,
  | "id"
  | "campaignId"
  | "messageLogId"
  | "status"
  | "lastError"
  | "failureKind"
  | "sentAt"
>;
export type RaffleInvitationFailureKind =
  | "RETRYABLE"
  | "REJECTED"
  | "OMITTED"
  | "NEEDS_REVIEW";

const legacyOmissions = new Set([
  "La invitación ya no corresponde al estado de la rifa.",
  "El destinatario ya participa en esta rifa.",
  "Invitación omitida por preferencias de WhatsApp.",
  "Límite de promociones alcanzado para este destinatario.",
]);

export function getRaffleInvitationFailureKind(
  recipient: Pick<RecipientState, "status" | "lastError" | "failureKind">,
  log?: DeliveryLog | null,
): RaffleInvitationFailureKind | null {
  if (recipient.status !== "FAILED") return null;
  if (log?.messageId && log.status === "failed") return "REJECTED";
  switch (recipient.failureKind) {
    case "RETRYABLE":
    case "REJECTED":
    case "OMITTED":
    case "NEEDS_REVIEW":
      return recipient.failureKind;
  }
  if (recipient.lastError && legacyOmissions.has(recipient.lastError))
    return "OMITTED";
  if (!log && recipient.lastError === "Esperando turno de envío")
    return "RETRYABLE";
  return "NEEDS_REVIEW";
}

export async function refreshRaffleInvitationCampaign(
  prisma: RafflePrismaClient,
  campaignId: string,
) {
  return prisma.$transaction(async (tx) => {
    // Serialize count refreshes for concurrent receipts of the same campaign.
    await tx.$queryRaw`SELECT id FROM raffle_invitation_campaigns WHERE id = ${campaignId}::uuid FOR UPDATE`;
    const grouped = await tx.raffleInvitationRecipient.groupBy({
      by: ["status"],
      where: { campaignId },
      _count: { _all: true },
    });
    const count = (status: RaffleInvitationRecipient["status"]) =>
      grouped.find((row) => row.status === status)?._count._all || 0;
    const sentCount = count("SENT");
    const failedCount = count("FAILED");
    const processingCount = count("PENDING") + count("PROCESSING");
    return tx.raffleInvitationCampaign.update({
      where: { id: campaignId },
      data: {
        status: deriveRaffleResultCampaignStatus({
          sentCount,
          failedCount,
          processingCount,
        }),
        totalRecipients: sentCount + failedCount + processingCount,
        sentCount,
        failedCount,
        completedAt: processingCount ? null : new Date(),
      },
    });
  });
}

export async function applyRaffleInvitationReceipt(
  prisma: RafflePrismaClient,
  log: DeliveryLog,
  knownRecipient?: RecipientState,
) {
  // A failed local request without a provider message ID is not a delivery receipt.
  if (!log.messageId) return null;
  const providerState = String(log.providerStatus || "").toLowerCase();
  const status = String(log.status).toLowerCase();
  const rejected = status === "failed";
  const confirmed = status === "read" || status === "delivered";
  const sent =
    confirmed ||
    (["sent", "server_ack"].includes(status) &&
      !["accepted", "pending"].includes(providerState));
  if (!sent && !rejected) return null;
  const recipient =
    knownRecipient ??
    (await prisma.raffleInvitationRecipient.findFirst({
      where: { messageLogId: log.id },
    }));
  if (
    !recipient ||
    recipient.messageLogId !== log.id ||
    recipient.status === "PENDING"
  )
    return null;
  if (sent && !confirmed && recipient.status === "FAILED") return null;
  const nextStatus = rejected ? "FAILED" : "SENT";
  const lastError = rejected
    ? log.errorMessage || "El proveedor no entregó la invitación."
    : null;
  const failureKind = rejected ? "REJECTED" : null;
  if (
    recipient.status === nextStatus &&
    recipient.lastError === lastError &&
    recipient.failureKind === failureKind
  )
    return null;
  const updated = await prisma.raffleInvitationRecipient.updateMany({
    where: { id: recipient.id, messageLogId: log.id, status: recipient.status },
    data: {
      status: nextStatus,
      sentAt: rejected ? null : recipient.sentAt || new Date(),
      lastError,
      failureKind,
    },
  });
  return updated.count ? recipient.campaignId : null;
}

const invitationTemplates = new Set([
  "raffle_invitation",
  "raffle_invitation_upcoming",
  "raffle_invitation_open",
  "raffle_early_access",
]);

export function shouldKeepRaffleInvitationRejection(
  log: Pick<WhatsappMessageLog, "templateUsed" | "status">,
  nextStatus: string,
) {
  return invitationTemplates.has(log.templateUsed) && log.status === "failed" &&
    !["failed", "delivered", "read"].includes(nextStatus);
}

export async function reconcileRaffleInvitationReceipt(
  prisma: RafflePrismaClient,
  log: DeliveryLog & Pick<WhatsappMessageLog, "templateUsed">,
) {
  if (!invitationTemplates.has(log.templateUsed)) return;
  const campaignId = await applyRaffleInvitationReceipt(prisma, log);
  if (campaignId) await refreshRaffleInvitationCampaign(prisma, campaignId);
}

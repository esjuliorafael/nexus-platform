import { createHash } from "crypto";
import type {
  WhatsappJobData,
  WhatsappJobRouting,
} from "../../queues/whatsapp.queue";
import type { WhatsappProviderKind } from "./whatsapp-provider.types";
import type { StoreReservationNotice } from "../../modules/store/orders/store-payment-instructions-policy";

const MAX_ASYNC_FALLBACK_DEPTH = 2;
const TICKET_NOTIFICATION_KINDS = new Set([
  "reservation",
  "reservation-restored",
  "reservation-paid",
  "reservation-cancelled",
]);

export type WhatsappRoutingSnapshot = {
  route?: "DIRECT" | "PRINCIPAL_FALLBACK";
  preferredInstanceName?: string | null;
  storeReservationNotice?: StoreReservationNotice;
};

export function buildWhatsappAsyncFallbackPatch(params: {
  failedProvider: WhatsappProviderKind;
  routing?: WhatsappRoutingSnapshot | null;
  originalJob: WhatsappJobData;
  originalJobId?: string;
}): WhatsappJobRouting | null {
  const fallbackDepth = Number(params.originalJob.fallbackDepth || 0);
  if (fallbackDepth >= MAX_ASYNC_FALLBACK_DEPTH) return null;

  const hasPreferredChannel = Boolean(
    params.routing?.preferredInstanceName ||
    (!params.originalJob.forcePrincipal &&
      params.routing?.route === "PRINCIPAL_FALLBACK"),
  );
  const failedAtPrincipal =
    params.routing?.route === "PRINCIPAL_FALLBACK" ||
    !hasPreferredChannel ||
    params.originalJob.forcePrincipal === true;

  const fallbackProvider =
    params.failedProvider === "KAPSO" ? "EVOLUTION" : "KAPSO";
  const job = params.originalJob;
  const sameProviderOnly = job.kind === "raffle-invitation" ||
    job.kind === "raffle-participant-coupon" ||
    (job.kind === "raffle-communication-test" && job.requiresMarketingConsent);
  if (sameProviderOnly && failedAtPrincipal) return null;
  const patch: WhatsappJobRouting = {
    forcePrincipal: failedAtPrincipal ? !hasPreferredChannel : true,
    forceProvider: sameProviderOnly ? params.failedProvider : failedAtPrincipal ? fallbackProvider : undefined,
    forceEvolution: undefined,
    fallbackDepth: fallbackDepth + 1,
  };

  const sourceJobId = params.originalJob.sourceJobId || params.originalJobId;
  const sourceNoticeTimestamp = job.sourceNoticeTimestamp ?? params.routing?.storeReservationNotice?.sourceTimestamp;
  if (Number.isFinite(sourceNoticeTimestamp)) patch.sourceNoticeTimestamp = sourceNoticeTimestamp;
  return sourceJobId ? { ...patch, sourceJobId: String(sourceJobId) } : patch;
}

export function buildWhatsappTicketTextFallbackPatch(params: {
  routing?: WhatsappRoutingSnapshot | null;
  originalJob: WhatsappJobData;
  originalJobId?: string;
}): WhatsappJobRouting | null {
  const fallbackDepth = Number(params.originalJob.fallbackDepth || 0);
  if (
    fallbackDepth >= MAX_ASYNC_FALLBACK_DEPTH ||
    params.originalJob.forceTextOnly ||
    !TICKET_NOTIFICATION_KINDS.has(params.originalJob.kind)
  ) {
    return null;
  }

  const sourceJobId = params.originalJob.sourceJobId || params.originalJobId;
  return {
    forcePrincipal:
      params.routing?.route === "PRINCIPAL_FALLBACK" ||
      params.originalJob.forcePrincipal === true,
    forceProvider: "KAPSO",
    forceEvolution: undefined,
    forceTextOnly: true,
    fallbackDepth: fallbackDepth + 1,
    ...(sourceJobId ? { sourceJobId: String(sourceJobId) } : {}),
  };
}

export function getWhatsappTicketTextFallbackJobId(messageId: string) {
  const digest = createHash("sha256").update(messageId).digest("hex").slice(0, 32);
  return `kapso-ticket-text-fallback-${digest}`;
}

import type { WhatsappJobData } from "../../queues/whatsapp.queue";
import {
  communicationPolicy as policy,
  type CommunicationCategory,
} from "./communication-policy";

const hour = 3600000;
const minute = 60000;
const clocks = new Map<string, Intl.DateTimeFormat>();

export function allowedAt(
  category: CommunicationCategory,
  at: number,
  zone = process.env.TZ || "America/Mexico_City",
) {
  const window = policy.categories[category].window;
  if (!window) return true;
  let clock = clocks.get(zone);
  if (!clock) {
    clock = new Intl.DateTimeFormat("en-GB", {
      timeZone: zone,
      hour: "2-digit",
      hourCycle: "h23",
    });
    clocks.set(zone, clock);
  }
  const h = Number(clock.format(at));
  return h >= window[0] && h < window[1];
}

// Search in absolute time so changes of UTC offset cannot shift a local boundary.
export function nextSendAt(
  category: CommunicationCategory,
  now: number,
  zone?: string,
) {
  if (allowedAt(category, now, zone)) return now;
  let at = Math.floor(now / minute) * minute + minute;
  while (!allowedAt(category, at, zone)) at += minute;
  return at;
}

export function paymentReminderAt(
  start: number,
  expiry: number,
  beforeHours: number,
  zone?: string,
) {
  if (
    !Number.isFinite(start) ||
    !Number.isFinite(expiry) ||
    !Number.isFinite(beforeHours) ||
    beforeHours <= 0
  )
    return null;
  const earliest = start + policy.reminder.minHoursAfterReservation * hour;
  const latest = expiry - policy.reminder.minHoursBeforeExpiry * hour;
  // Leave a minute for dispatch at the hard expiry margin.
  let at = Math.min(expiry - beforeHours * hour, latest - minute);
  if (!allowedAt("OPERATIONAL", at, zone)) {
    at = Math.floor(at / minute) * minute;
    while (at >= earliest && !allowedAt("OPERATIONAL", at, zone)) at -= minute;
  }
  return at >= earliest ? at : null;
}

export function canRemind(start: number, expiry: number, now = Date.now()) {
  return (
    now >= start + policy.reminder.minHoursAfterReservation * hour &&
    now <= expiry - policy.reminder.minHoursBeforeExpiry * hour &&
    allowedAt("OPERATIONAL", now)
  );
}

export function formatTimeRemaining(expiresAt: Date) {
  const minutes = Math.max(
    1,
    Math.ceil((expiresAt.getTime() - Date.now()) / minute),
  );
  if (minutes < 60) return `${minutes} minuto${minutes === 1 ? "" : "s"}`;
  const hours = Math.ceil(minutes / 60);
  return `${hours} hora${hours === 1 ? "" : "s"}`;
}

export function jobCategory(data: WhatsappJobData): CommunicationCategory {
  switch (data.kind) {
    case "raffle-invitation":
      return "PROMOTIONAL";
    case "raffle-participant-coupon":
      return data.compensation ? "OPERATIONAL" : "PROMOTIONAL";
    case "raffle-draw-reminder":
    case "raffle-opening":
    case "raffle-result":
    case "reservation-reminder":
    case "order-reminder":
      return "OPERATIONAL";
    case "raffle-communication-test":
    case "raffle-participation-link-manual":
      return "ON_DEMAND";
    case "order":
    case "reservation":
    case "order-cancelled":
    case "reservation-cancelled":
    case "order-paid":
    case "order-item-changed":
    case "order-refunded":
    case "order-restored":
    case "reservation-paid":
    case "reservation-refunded":
    case "reservation-restored":
    case "raffle-payment-instructions":
    case "store-payment-instructions":
    case "store-payment-recovery":
    case "raffle-payment-recovery":
    case "raffle-draw-reminder-dispatch":
    case "raffle-ticket-image-cleanup":
      return "TRANSACTIONAL";
  }
}

const safeProviderErrors = new WeakSet<object>();

export function isSafeProviderFailure(error: unknown) {
  return Boolean(error && typeof error === "object" && safeProviderErrors.has(error));
}

export function recordProviderFailure(error: any) {
  // Read timeouts and broken connections after writing are ambiguous, not safe retries.
  const code = error?.cause?.code ?? error?.code;
  const transient =
    Number(error?.statusCode ?? error?.response?.status) === 429 ||
    [
      "ECONNREFUSED",
      "EAI_AGAIN",
      "ENETUNREACH",
      "UND_ERR_CONNECT_TIMEOUT",
    ].includes(code);
  if (transient && error && typeof error === "object")
    safeProviderErrors.add(error);
}

export function retryDelay(
  category: CommunicationCategory,
  failures: number,
  error: Error | undefined,
) {
  const seconds = policy.categories[category].retrySeconds[failures - 1];
  return isSafeProviderFailure(error) && seconds
    ? seconds * 1000
    : -1;
}

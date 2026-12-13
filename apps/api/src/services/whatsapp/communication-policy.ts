import type { CloudTemplateType } from "./whatsapp-cloud-template.service";

// Shared defaults for scheduling, frequency and delivery retries.
export const communicationPolicy = {
  version: 1,
  categories: {
    TRANSACTIONAL: {
      priority: "CRITICAL",
      window: null,
      retrySeconds: [15, 60, 300, 900],
    },
    OPERATIONAL: {
      priority: "HIGH",
      window: [8, 21],
      retrySeconds: [60, 300, 900],
    },
    ON_DEMAND: { priority: "HIGH", window: null, retrySeconds: [10, 30] },
    PROMOTIONAL: {
      priority: "NORMAL",
      window: [10, 19],
      retrySeconds: [300, 1800],
    },
  },
  promotionLimits: [
    { hours: 24, max: 1 },
    { hours: 168, max: 2 },
    { hours: 720, max: 6 },
  ],
  invitationsPerRaffle: 1,
  reminder: { minHoursAfterReservation: 4, minHoursBeforeExpiry: 2 },
  instructionsAfterDeliverySeconds: 5,
  evolutionCampaignIntervalSeconds: 30,
} as const;

export type CommunicationCategory = keyof typeof communicationPolicy.categories;
export type TransportClass = "CRITICAL" | "OPERATIONAL" | "CAMPAIGN";

type Rule = {
  category: CommunicationCategory;
  kapsoIntervalSeconds?: number;
};

const transactional = { category: "TRANSACTIONAL" } as const;
const onDemand = { category: "ON_DEMAND" } as const;
const operational = { category: "OPERATIONAL" } as const;
const operationalCampaign = {
  ...operational,
  kapsoIntervalSeconds: 3,
} as const;
const promotion = { category: "PROMOTIONAL", kapsoIntervalSeconds: 5 } as const;

// Transport classes preserve existing provider routing, independently of business intent.
export const whatsappCatalog = {
  RESERVATION: { transport: "OPERATIONAL", rule: transactional },
  RELEASE: { transport: "OPERATIONAL", rule: transactional },
  PAYMENT_CONFIRMED: { transport: "CRITICAL", rule: transactional },
  PAYMENT_REFUNDED: { transport: "CRITICAL", rule: transactional },
  PAYMENT_RECOVERY: { transport: "OPERATIONAL", rule: transactional },
  PAYMENT_INSTRUCTIONS: { transport: "OPERATIONAL", rule: transactional },
  ORDER_ITEM_CHANGED: { transport: "OPERATIONAL", rule: transactional },
  RESTORED: { transport: "OPERATIONAL", rule: transactional },
  REMINDER: { transport: "OPERATIONAL", rule: operational },
  OPENING: { transport: "CAMPAIGN", rule: operationalCampaign },
  DRAW_REMINDER: { transport: "OPERATIONAL", rule: operationalCampaign },
  DATE_CHANGE: { transport: "OPERATIONAL", rule: operationalCampaign },
  RAFFLE_INVITATION: { transport: "CAMPAIGN", rule: promotion },
  RAFFLE_INVITATION_UPCOMING: { transport: "CAMPAIGN", rule: promotion },
  RAFFLE_INVITATION_OPEN: { transport: "CAMPAIGN", rule: promotion },
  RAFFLE_EARLY_ACCESS: { transport: "CAMPAIGN", rule: promotion },
  PARTICIPANT_COUPON: { transport: "CAMPAIGN", rule: promotion },
  RESULT_WINNER: {
    transport: "CRITICAL",
    rule: { ...operational, kapsoIntervalSeconds: 2 },
  },
  RESULT_PARTICIPANTS: { transport: "CAMPAIGN", rule: operationalCampaign },
  PARTICIPATION_LOOKUP_CODE: { transport: "OPERATIONAL", rule: onDemand },
  PARTICIPATION_LINK_MANUAL: { transport: "OPERATIONAL", rule: onDemand },
} as const satisfies Record<
  CloudTemplateType,
  { transport: TransportClass; rule: Rule }
>;

type CommunicationEvent =
  | {
      type: Exclude<
        CloudTemplateType,
        "PARTICIPANT_COUPON" | "PAYMENT_INSTRUCTIONS"
      >;
    }
  | {
      type: "PARTICIPANT_COUPON";
      purpose: "DATE_CHANGE" | "SEASONAL_PROMOTION" | "OTHER";
    }
  | { type: "PAYMENT_INSTRUCTIONS"; trigger: "AUTOMATIC" | "REQUESTED" }
  | { type: "MARKETING_SUBSCRIBED" | "MARKETING_UNSUBSCRIBED" };

export function resolveCommunicationRule(event: CommunicationEvent): Rule {
  if (
    event.type === "MARKETING_SUBSCRIBED" ||
    event.type === "MARKETING_UNSUBSCRIBED"
  ) {
    return onDemand;
  }
  if (event.type === "PARTICIPANT_COUPON" && event.purpose === "DATE_CHANGE") {
    return operationalCampaign;
  }
  if (event.type === "PAYMENT_INSTRUCTIONS" && event.trigger === "REQUESTED") {
    return onDemand;
  }
  return getWhatsappPolicyEntry(event.type).rule;
}

export function getWhatsappPolicyEntry(type: CloudTemplateType) {
  if (!Object.prototype.hasOwnProperty.call(whatsappCatalog, type)) {
    throw new Error("UNCLASSIFIED_COMMUNICATION");
  }
  return whatsappCatalog[type];
}

import { Queue } from "bullmq";
import IORedis from "ioredis";
import type { OrderKind } from "../services/evolution/channel.resolver";
import type { WhatsappProviderKind } from "../services/whatsapp/whatsapp-provider.types";
import type { CloudTemplateType } from "../services/whatsapp/whatsapp-cloud-template.service";
import { queueName } from "./queue-name";

const REDIS_URL = process.env.REDIS_URL || "redis://127.0.0.1:6379";
const connection = new IORedis(REDIS_URL, { maxRetriesPerRequest: null });

export type WhatsappJobRouting = {
  forcePrincipal?: boolean;
  forceProvider?: WhatsappProviderKind;
  forceTextOnly?: boolean;
  fallbackDepth?: number;
  sourceJobId?: string;
  sourceNoticeTimestamp?: number;
  /** @deprecated Use forceProvider instead. */
  forceEvolution?: boolean;
  fallbackOfMessageId?: string;
};

export type WhatsappJobData = (
  | {
      kind: "order";
      orderId: string;
      recipientPhone: string;
      orderKind: OrderKind;
      timeLimit?: string;
    }
  | {
      kind: "reservation";
      ticketSaleIds: number[];
      recipientPhone: string;
      timeLimit?: string;
      participationUrl?: string;
      ticketExpiresAt?: string | null;
    }
  | {
      kind: "order-cancelled";
      orderId: string;
      recipientPhone: string;
      orderKind: OrderKind;
      timeLimit?: string;
    }
  | {
      kind: "reservation-cancelled";
      ticketSaleIds: number[];
      recipientPhone: string;
      timeLimit?: string;
      participationUrl?: string;
    }
  | {
      kind: "order-paid";
      orderId: string;
      recipientPhone: string;
      orderKind: OrderKind;
    }
  | {
      kind: "order-item-changed";
      orderId: string;
      eventId: number;
      recipientPhone: string;
      orderKind: OrderKind;
    }
  | {
      kind: "order-refunded";
      orderId: string;
      recipientPhone: string;
      orderKind: OrderKind;
    }
  | {
      kind: "order-restored";
      orderId: string;
      recipientPhone: string;
      orderKind: OrderKind;
      timeLimit?: string;
    }
  | {
      kind: "order-reminder";
      deadline?: string;
      orderId: string;
      recipientPhone: string;
      orderKind: OrderKind;
      timeRemaining: string;
    }
  | {
      kind: "reservation-paid";
      ticketSaleIds: number[];
      recipientPhone: string;
      participationUrl?: string;
    }
  | {
      kind: "reservation-refunded";
      ticketSaleIds: number[];
      recipientPhone: string;
      participationUrl?: string;
    }
  | {
      kind: "reservation-restored";
      ticketSaleIds: number[];
      recipientPhone: string;
      timeLimit: string;
      participationUrl?: string;
      ticketExpiresAt?: string | null;
    }
  | {
      kind: "reservation-reminder";
      deadline?: string;
      ticketSaleIds: number[];
      recipientPhone: string;
      timeRemaining: string;
      participationUrl?: string;
    }
  | {
      kind: "raffle-payment-instructions";
      sourceKind: "reservation" | "reservation-restored";
      ticketSaleIds: number[];
      recipientPhone: string;
      timeLimit?: string;
      participationUrl?: string;
    }
  | {
      kind: "raffle-participation-link-manual";
      requestEventId: number;
      ticketSaleId: number;
      recipientPhone: string;
      participationUrl: string;
      accessToken: string;
      customerName: string;
      raffleName: string;
    }
  | {
      kind: "raffle-opening";
      subscriptionId: string;
      recipientPhone: string;
    }
  | {
      kind: "raffle-result";
      campaignRecipientId: string;
      recipientPhone: string;
    }
  | {
      kind: "raffle-draw-reminder";
      campaignRecipientId: string;
      recipientPhone: string;
    }
  | {
      kind: "raffle-draw-reminder-dispatch";
      campaignId: string;
    }
  | {
      kind: "raffle-ticket-image-cleanup";
      storageKey: string;
    }
  | {
      kind: "raffle-invitation";
      campaignRecipientId: string;
      recipientPhone: string;
    }
  | {
      kind: "raffle-participant-coupon";
      compensation?: boolean;
      campaignRecipientId: string;
      recipientPhone: string;
    }
  | {
      kind: "raffle-communication-test";
      communicationType: Extract<
        CloudTemplateType,
        | "DRAW_REMINDER"
        | "DATE_CHANGE"
        | "RAFFLE_INVITATION"
        | "RAFFLE_INVITATION_UPCOMING"
        | "RAFFLE_INVITATION_OPEN"
        | "RAFFLE_EARLY_ACCESS"
        | "PARTICIPANT_COUPON"
      >;
      recipientPhone: string;
      sourceContent: string;
      principalSourceContent: string;
      values: Record<string, string>;
      templateName: string;
      mediaHeaderUrl?: string;
      requiresMarketingConsent: boolean;
    }
  | {
      kind: "store-payment-instructions";
      noticeLogId: number;
      orderId: string;
      recipientPhone: string;
    }
  | {
      kind: "store-payment-recovery";
      holdId: string;
      recoveryToken: string;
      recipientPhone: string;
    }
  | {
      kind: "raffle-payment-recovery";
      holdId: string;
      recoveryToken: string;
      recipientPhone: string;
    }
) &
  WhatsappJobRouting;

export const whatsappQueue = new Queue<WhatsappJobData>(
  queueName("whatsapp-notifications"),
  {
    connection,
    defaultJobOptions: {
      attempts: 5,
      backoff: { type: "communication-policy" },
      removeOnComplete: 100,
      // Disconnected instances are recovered after Evolution reports them open again.
      removeOnFail: 5000,
    },
  },
);

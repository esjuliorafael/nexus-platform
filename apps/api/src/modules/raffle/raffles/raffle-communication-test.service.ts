import { assertRaffleCampaignReady } from "../../../services/whatsapp/campaign-preflight";
import { randomUUID } from "node:crypto";
import {
  PrismaClient as RafflePrismaClient,
  type RaffleParticipantCouponPurpose,
} from "@prisma/client-raffle";
import type { PrismaClient as StorePrismaClient } from "@prisma/client-store";
import { whatsappQueue } from "../../../queues/whatsapp.queue";
import {
  customerPhoneCandidates,
  normalizeCustomerPhone,
} from "../../../utils/customer-phone";
import type { CloudTemplateType } from "../../../services/whatsapp/whatsapp-cloud-template.service";
import { raffleDrawReminderService } from "./raffle-draw-reminder.service";
import { raffleInvitationCampaignService } from "./raffle-invitation-campaign.service";
import { raffleParticipantCouponService } from "./raffle-participant-coupon.service";

export type RaffleCommunicationTestKind =
  | "DRAW_REMINDER"
  | "DATE_CHANGE"
  | "RAFFLE_INVITATION"
  | "PARTICIPANT_COUPON";

type TestTarget = {
  available: boolean;
  displayName: string | null;
  maskedPhone: string | null;
  marketingConsentGranted: boolean;
  reason?:
    | "NO_ACTIVE_SUPERADMIN"
    | "MULTIPLE_ACTIVE_SUPERADMINS"
    | "SUPERADMIN_PHONE_MISSING"
    | "SUPERADMIN_PHONE_INVALID";
};

const maskPhone = (phone: string) =>
  `${phone.slice(0, 3)}${"•".repeat(Math.max(3, phone.length - 7))}${phone.slice(-4)}`;

async function resolveTestRecipient(storePrisma: StorePrismaClient) {
  const superadmins = await storePrisma.user.findMany({
    where: { role: "SUPERADMIN", active: true },
    orderBy: { id: "asc" },
    select: { id: true, name: true, phone: true },
  });

  if (superadmins.length !== 1) {
    return {
      target: {
        available: false,
        displayName: null,
        maskedPhone: null,
        marketingConsentGranted: false,
        reason: superadmins.length
          ? "MULTIPLE_ACTIVE_SUPERADMINS"
          : "NO_ACTIVE_SUPERADMIN",
      } satisfies TestTarget,
      phone: null,
    };
  }

  const superadmin = superadmins[0];
  if (!superadmin.phone?.trim()) {
    return {
      target: {
        available: false,
        displayName: superadmin.name,
        maskedPhone: null,
        marketingConsentGranted: false,
        reason: "SUPERADMIN_PHONE_MISSING",
      } satisfies TestTarget,
      phone: null,
    };
  }

  const phone = normalizeCustomerPhone(superadmin.phone);
  if (!phone) {
    return {
      target: {
        available: false,
        displayName: superadmin.name,
        maskedPhone: null,
        marketingConsentGranted: false,
        reason: "SUPERADMIN_PHONE_INVALID",
      } satisfies TestTarget,
      phone: null,
    };
  }

  const preference = await storePrisma.whatsappMarketingPreference.findFirst({
    where: { phone: { in: customerPhoneCandidates(phone) } },
    select: { status: true },
  });
  return {
    target: {
      available: true,
      displayName: superadmin.name,
      maskedPhone: maskPhone(phone),
      marketingConsentGranted: preference?.status === "GRANTED",
    } satisfies TestTarget,
    phone,
  };
}

export const raffleCommunicationTestService = {
  async getTarget(storePrisma: StorePrismaClient): Promise<TestTarget> {
    return (await resolveTestRecipient(storePrisma)).target;
  },

  async enqueue(
    rafflePrisma: RafflePrismaClient,
    storePrisma: StorePrismaClient,
    raffleId: number,
    kind: RaffleCommunicationTestKind,
    input: {
      couponId?: number;
      purpose?: RaffleParticipantCouponPurpose;
      message?: string;
      instructions?: string;
    } = {},
  ) {
    const { target, phone } = await resolveTestRecipient(storePrisma);
    if (!target.available || !phone) {
      throw new Error(target.reason || "RAFFLE_TEST_RECIPIENT_UNAVAILABLE");
    }

    if (
      (kind === "RAFFLE_INVITATION" ||
        (kind === "PARTICIPANT_COUPON" && input.purpose !== "DATE_CHANGE")) &&
      !target.marketingConsentGranted
    ) {
      throw new Error("RAFFLE_TEST_MARKETING_CONSENT_REQUIRED");
    }

    const displayName = target.displayName || "Superadmin";
    const message =
      kind === "RAFFLE_INVITATION"
        ? await raffleInvitationCampaignService.buildTestMessage(
            rafflePrisma,
            storePrisma,
            raffleId,
            displayName,
          )
        : kind === "DRAW_REMINDER" || kind === "DATE_CHANGE"
          ? await raffleDrawReminderService.buildTestMessage(
              rafflePrisma,
              storePrisma,
              raffleId,
              kind,
              displayName,
            )
          : await raffleParticipantCouponService.buildTestMessage(
              rafflePrisma,
              storePrisma,
              raffleId,
              {
                couponId: input.couponId!,
                purpose: input.purpose!,
                message: input.message || "",
                instructions: input.instructions,
              },
              displayName,
            );

    await assertRaffleCampaignReady(message.communicationType, {
      sourceContent: message.sourceContent,
      values: message.values,
      mediaHeaderUrl: "mediaHeaderUrl" in message ? message.mediaHeaderUrl : undefined,
    });
    const jobId = `raffle-communication-test-${raffleId}-${kind.toLowerCase()}-${randomUUID()}`;
    await whatsappQueue.add(
      "raffle-communication-test",
      {
        kind: "raffle-communication-test",
        communicationType: message.communicationType as Extract<
          CloudTemplateType,
          | "DRAW_REMINDER"
          | "DATE_CHANGE"
          | "RAFFLE_INVITATION"
          | "RAFFLE_INVITATION_UPCOMING"
          | "RAFFLE_INVITATION_OPEN"
          | "RAFFLE_EARLY_ACCESS"
          | "PARTICIPANT_COUPON"
        >,
        recipientPhone: phone,
        sourceContent: message.sourceContent,
        principalSourceContent: message.principalSourceContent,
        values: message.values,
        templateName: message.templateName,
        mediaHeaderUrl:
          "mediaHeaderUrl" in message ? message.mediaHeaderUrl : undefined,
        requiresMarketingConsent: message.requiresMarketingConsent,
      },
      { jobId },
    );

    return {
      status: "QUEUED" as const,
      jobId,
      recipient: {
        displayName: target.displayName,
        maskedPhone: target.maskedPhone,
      },
    };
  },
};

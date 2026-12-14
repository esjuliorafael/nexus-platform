import { Worker, Job, UnrecoverableError, DelayedError } from "bullmq";
import { campaignContext, CampaignOmitted, WaitForSender } from "../services/whatsapp/campaign-gate";
import { canRemind, formatTimeRemaining, isSafeProviderFailure, jobCategory, nextSendAt, retryDelay } from "../services/whatsapp/communication-schedule";
import { getActiveRaffleInvitationType } from "../modules/raffle/raffles/raffle-invitation.types";
import { customerPhoneCandidates } from "../utils/customer-phone";
import { canReceiveRafflePromotion } from "../services/whatsapp/campaign-preflight";
import IORedis from "ioredis";
import { storePrisma } from "@nexus/db/store";
import { rafflePrisma } from "@nexus/db/raffle";
import { resolveChannels } from "../services/evolution/channel.resolver";
import { resolveWhatsappChannels, channelSettingKeys } from "../services/whatsapp/channel-settings";
import { sendBusinessWhatsappNotification } from "../services/whatsapp/whatsapp-business-delivery.service";
import type { WhatsappJobData } from "../queues/whatsapp.queue";
import type { OrderKind } from "../services/evolution/channel.resolver";
import { queueName } from "../queues/queue-name";
import { whatsappQueue } from "../queues/whatsapp.queue";
import { formatRaffleTicketList } from "../utils/raffle-ticket-list";
import { refreshRaffleResultCampaign } from "../modules/raffle/raffles/raffle-result-communication.service";
import {
  raffleDrawReminderService,
  refreshRaffleDrawReminderCampaign,
} from "../modules/raffle/raffles/raffle-draw-reminder.service";
import { applyRaffleInvitationReceipt, refreshRaffleInvitationCampaign } from "../modules/raffle/raffles/raffle-invitation-delivery";
import { getRaffleInvitationTemplateType } from "../modules/raffle/raffles/raffle-invitation.types";
import { decryptRaffleAccessCode } from "../modules/raffle/raffles/raffle-access-code-crypto";
import { refreshRaffleParticipantCouponCampaign } from "../modules/raffle/raffles/raffle-participant-coupon.service";
import { paymentRecoveryService } from "../services/payment-recovery.service";

import { createRaffleParticipationAccess } from "../modules/raffle/ticket-sales/raffle-participation-access.service";
import { createParticipationLookupAccess } from "../modules/raffle/ticket-sales/raffle-participation-lookup.service";
import { getParticipationUnitPrice } from "../modules/raffle/ticket-sales/shared-participation";
import { createStoreOrderAccess } from "../modules/store/orders/store-order-access.service";
import { canSendStorePaymentInstructions } from "../modules/store/orders/store-payment-instructions-policy";
import { enqueueStorePaymentInstructionsAfterDelivery } from "../modules/store/orders/store-payment-instructions-queue";
import { deliverStorePaymentInstructions, prepareAutomaticStorePaymentInstructions } from "../modules/store/orders/store-payment-instructions.service";
import {
  getCloudTemplateDefaultContent,
  getCloudTemplateSimplifiedDefaultContent,
  getActiveCloudTemplateVariant,
  omitOptionalRaffleInvitationAdditionalInfo,
  omitOptionalRaffleParticipationInfo,
  resolveCloudTemplateOwner,
} from "../services/whatsapp/whatsapp-cloud-template.service";
import {
  isRaffleReservationNoticeDelivered,
  shouldSendRafflePaymentInstructions,
} from "../modules/raffle/ticket-sales/raffle-payment-instructions";
import { enqueueRafflePaymentInstructionsAfterDelivery } from "../modules/raffle/ticket-sales/raffle-payment-instructions-queue";
import { finalizeManualParticipationLinkDelivery } from "../modules/raffle/ticket-sales/raffle-participation-private-link-delivery";
import {
  formatParticipationTicketDateTime,
  getParticipationTicketCleanupJobId,
  getParticipationTicketStorageKey,
  uploadParticipationTicketImage,
} from "../modules/raffle/ticket-sales/raffle-participation-ticket.service";
import { storageService } from "../services/storage.service";

const REDIS_URL = process.env.REDIS_URL || "redis://127.0.0.1:6379";
const connection = new IORedis(REDIS_URL, { maxRetriesPerRequest: null });
const SHARED_PARTICIPATION_INFO =
  "ℹ️ Participación compartida: pagas el 50% del boleto y, si resulta ganador, te corresponde el 50% del premio. Las oportunidades adicionales, si existen, se incluyen en tu participación y conservan la misma proporción.";
const PARTICIPATION_TICKET_IMAGE_RETENTION_MS = 2 * 60 * 60 * 1000;

async function defer(job: Job<WhatsappJobData>, token: string | undefined, until: number) {
  await job.moveToDelayed(until, token);
  throw new DelayedError();
}

export const whatsappWorker = new Worker<WhatsappJobData>(
  queueName("whatsapp-notifications"),
  async (job: Job<WhatsappJobData>, token) => {
    const now = Date.now();
    const at = nextSendAt(jobCategory(job.data), now);
    if (at > now) {
      if (job.data.kind === "order-reminder" || job.data.kind === "reservation-reminder") return;
      return defer(job, token, at);
    }
    return campaignContext.run({data: job.data, redis: connection}, () => processNotification(job, token));
  },
  { connection, concurrency: 5, settings: {
    backoffStrategy: (attempts, _type, error, job) => {
      if (!job) return -1;
      if (job.data.kind === "raffle-ticket-image-cleanup" || job.data.kind === "raffle-draw-reminder-dispatch") {
        return attempts < 3 ? 5000 * 2 ** (attempts - 1) : -1;
      }
      return retryDelay(jobCategory(job.data), attempts, error);
    },
  } },
);

async function processNotification(job: Job<WhatsappJobData>, token?: string) {
    const { data } = job;
    if (data.kind === "raffle-ticket-image-cleanup") {
      if (
        !data.storageKey.startsWith("whatsapp/raffle-participation-tickets/")
      ) {
        throw new Error("Clave de limpieza de ticket no válida.");
      }
      await storageService.deleteKey(data.storageKey);
      return;
    }
    if (data.kind === "raffle-draw-reminder-dispatch") {
      await raffleDrawReminderService.dispatchScheduledCampaign(
        rafflePrisma,
        storePrisma,
        data.campaignId,
      );
      return;
    }
    const forcePrincipal = data.forcePrincipal === true;
    const forceEvolution = data.forceEvolution === true;
    const forceProvider =
      data.forceProvider ||
      (forceEvolution ? ("EVOLUTION" as const) : undefined);

    // Load global Evolution settings, all active WhatsApp channels, and payment channels
    const [settings, waChannels, payChannels] = await Promise.all([
      storePrisma.setting.findMany({
        where: {
          key: {
            in: [
              ...channelSettingKeys,
              "whatsapp_global_store_res",
              "whatsapp_global_store_rel",
              "whatsapp_global_store_pay",
              "whatsapp_global_store_item_changed",
              "whatsapp_global_store_item_changed_simplified",
              "whatsapp_global_store_refunded",
              "whatsapp_global_store_payment_recovery",
              "whatsapp_global_store_restored",
              "whatsapp_global_store_reminder",
              "whatsapp_global_raffle_res",
              "whatsapp_global_raffle_restored",
              "whatsapp_global_raffle_rel",
              "whatsapp_global_raffle_pay",
              "whatsapp_global_raffle_refunded",
              "whatsapp_global_raffle_payment_recovery",
              "whatsapp_global_raffle_reminder",
              "whatsapp_global_raffle_payment_instructions_simplified",
              "whatsapp_global_raffle_participation_link_manual",
              "whatsapp_global_raffle_opening",
              "whatsapp_global_raffle_draw_reminder",
              "whatsapp_global_raffle_invitation",
              "whatsapp_global_raffle_participant_coupon",
              "whatsapp_global_raffle_winner",
              "whatsapp_global_raffle_results",
              "bank_main_name",
              "bank_main_beneficiary",
              "bank_main_account",
              "bank_main_clabe",
              "bank_main_card",
            ],
          },
        },
      }),
      storePrisma.whatsappChannel.findMany({
        where: { active: true },
      }),
      storePrisma.paymentChannel.findMany(),
    ]);

    const getSetting = (k: string) =>
      settings.find((s) => s.key === k)?.value ?? null;

    const getRaffleBankInfo = () => {
      const payChannel = payChannels.find(
        (channel) => channel.purpose.toUpperCase() === "RAFFLES",
      );
      return resolveBankInfo(
        payChannel
          ? {
              bank: payChannel.bank,
              beneficiary: payChannel.beneficiary,
              account: payChannel.accountNumber ?? undefined,
              clabe: payChannel.clabe ?? undefined,
              card: payChannel.card ?? undefined,
            }
          : null,
        {
          bank: getSetting("bank_main_name") ?? "",
          beneficiary: getSetting("bank_main_beneficiary") ?? "",
          account: getSetting("bank_main_account") ?? undefined,
          clabe: getSetting("bank_main_clabe") ?? undefined,
          card: getSetting("bank_main_card") ?? undefined,
        },
      );
    };

    const { principalWhatsapp, principalInstanceName, resolvedWhatsappChannels, kapsoEnabled } =
      await resolveWhatsappChannels(settings, waChannels, forceEvolution);

    if (data.kind === "raffle-communication-test") {
      if ((data.requiresMarketingConsent || data.communicationType === "PARTICIPANT_COUPON") &&
        !(await canReceiveRafflePromotion(data.recipientPhone, !data.requiresMarketingConsent))) {
          throw new UnrecoverableError(
            "El número del superadmin ya no tiene consentimiento para recibir promociones.",
          );
      }

      const raffleChannel = resolvedWhatsappChannels.find(
        (channel) =>
          channel.purpose.toUpperCase() === "RAFFLES" && channel.active,
      );
      const renderedText = renderTemplate(data.sourceContent, data.values);
      const principalRenderedText = renderTemplate(
        data.principalSourceContent,
        data.values,
      );
      const sent = await sendBusinessWhatsappNotification({
        preferredChannel: forcePrincipal ? null : raffleChannel,
        principal: principalWhatsapp,
        scope: "RAFFLES",
        type: data.communicationType,
        sourceContent: data.sourceContent,
        principalSourceContent: data.principalSourceContent,
        recipientPhone: data.recipientPhone,
        renderedText,
        principalRenderedText,
        values: data.values,
        mediaHeaderUrl: data.mediaHeaderUrl,
        templateName: data.templateName,
        jobId: String(job.id ?? ""),
        attempt: job.attemptsMade + 1,
        forceProvider,
        kapsoEnabled,
      });
      if (!sent) {
        throw new Error(
          "No hay un canal de WhatsApp disponible para enviar la prueba.",
        );
      }
      return;
    }

    if (data.kind === "raffle-participation-link-manual") {
      const raffleChannel = resolvedWhatsappChannels.find(
        (channel) =>
          channel.purpose.toUpperCase() === "RAFFLES" && channel.active,
      );
      const template =
        getSetting("whatsapp_global_raffle_participation_link_manual") ||
        getCloudTemplateDefaultContent("PARTICIPATION_LINK_MANUAL");
      const values = {
        customer_name: data.customerName,
        raffle_name: data.raffleName,
        participation_url: data.participationUrl,
      };
      const renderedText = renderTemplate(template, values);
      const sent = await sendBusinessWhatsappNotification({
        preferredChannel: forcePrincipal ? null : raffleChannel,
        principal: principalWhatsapp,
        scope: "RAFFLES",
        type: "PARTICIPATION_LINK_MANUAL",
        sourceContent: template,
        principalSourceContent: template,
        renderedText,
        principalRenderedText: renderedText,
        values,
        recipientPhone: data.recipientPhone,
        templateName: "participation_link_manual",
        ticketSaleId: data.ticketSaleId,
        jobId: String(job.id ?? ""),
        attempt: job.attemptsMade + 1,
        forceProvider,
        kapsoEnabled,
      });
      if (!sent) {
        throw new Error(
          "No se pudo enviar el enlace privado por ninguno de los canales configurados.",
        );
      }
      return;
    }

    if (
      data.kind === "store-payment-recovery" ||
      data.kind === "raffle-payment-recovery"
    ) {
      const recoveryKind =
        data.kind === "store-payment-recovery" ? "store" : "raffle";
      const hold = await paymentRecoveryService.getForDelivery(
        recoveryKind,
        data.holdId,
        data.recoveryToken,
      );
      if (!hold) return;

      const isStore = recoveryKind === "store";
      const principalTemplate =
        getSetting(
          isStore
            ? "whatsapp_global_store_payment_recovery"
            : "whatsapp_global_raffle_payment_recovery",
        ) || "";
      const preferredChannel = isStore
        ? resolveChannels(
            resolvePaymentRecoveryOrderKind((hold as any).items),
            resolvedWhatsappChannels,
          ).whatsappChannel
        : resolvedWhatsappChannels.find(
            (channel) =>
              channel.purpose.toUpperCase() === "RAFFLES" && channel.active,
          ) || null;
      const template = principalTemplate;

      if (!template) {
        await storePrisma.whatsappMessageLog.create({
          data: {
            attempt: job.attemptsMade + 1,
            recipientPhone: data.recipientPhone,
            instanceName: preferredChannel?.instanceName || "missing",
            jobId: String(job.id ?? ""),
            templateUsed: isStore
              ? "store_payment_recovery"
              : "raffle_payment_recovery",
            status: "failed",
            errorMessage:
              "No hay plantilla de recuperacion de pago configurada.",
          },
        });
        return;
      }

      const recoveryUrl = paymentRecoveryService.buildRecoveryUrl(
        recoveryKind,
        hold,
        data.recoveryToken,
      );
      const values: Record<string, string> = isStore
        ? buildStorePaymentRecoveryValues(hold as any, recoveryUrl)
        : buildRafflePaymentRecoveryValues(hold as any, recoveryUrl);
      if (!isStore) {
        const raffleHold = hold as any;
        values.opportunity_count = String(
          raffleHold.raffle?.opportunities || 1,
        );
        values.additional_opportunity_count = String(
          Math.max(0, Number(raffleHold.raffle?.opportunities || 1) - 1),
        );
      }
      const renderedTemplate =
        !isStore && !String(values.part_info || "").trim()
          ? omitOptionalRaffleParticipationInfo(template)
          : template;
      const principalTemplateContent = principalTemplate || template;
      const renderedPrincipalTemplate =
        !isStore && !String(values.part_info || "").trim()
          ? omitOptionalRaffleParticipationInfo(principalTemplateContent)
          : principalTemplateContent;
      const sent = await sendBusinessWhatsappNotification({
        preferredChannel,
        principal: principalWhatsapp,
        scope: isStore ? "STORE" : "RAFFLES",
        type: "PAYMENT_RECOVERY",
        sourceContent: template,
        principalSourceContent: principalTemplate,
        recipientPhone: data.recipientPhone,
        renderedText: renderTemplate(renderedTemplate, values),
        principalRenderedText: renderTemplate(
          renderedPrincipalTemplate,
          values,
        ),
        values,
        templateName: isStore
          ? "store_payment_recovery"
          : "raffle_payment_recovery",
        jobId: String(job.id ?? ""),
        attempt: job.attemptsMade + 1,
        forceProvider,
        kapsoEnabled,
      });
      if (sent) {
        await paymentRecoveryService.markSent(recoveryKind, data.holdId);
        if (!isStore) {
          const messageLog = await storePrisma.whatsappMessageLog.findFirst({
            where: { jobId: String(job.id ?? "") },
            orderBy: { id: "desc" },
            select: { id: true },
          });
          await rafflePrisma.rafflePaymentHold.update({
            where: { id: data.holdId },
            data: { recoveryMessageLogId: messageLog?.id ?? null },
          });
        }
      }
      return;
    }

    if (data.kind === "raffle-result") {
      const claimed = await rafflePrisma.raffleResultRecipient.updateMany({
        where: {
          id: data.campaignRecipientId,
          status: {
            in: data.fallbackOfMessageId
              ? ["PENDING", "FAILED", "PROCESSING"]
              : ["PENDING", "FAILED"],
          },
        },
        data: {
          status: "PROCESSING",
          attempts: { increment: 1 },
          lastError: null,
        },
      });
      if (claimed.count === 0) return;

      const recipient = await rafflePrisma.raffleResultRecipient.findUnique({
        where: { id: data.campaignRecipientId },
        include: {
          campaign: {
            include: { raffle: true },
          },
        },
      });
      if (!recipient) return;

      const raffleChannel = resolvedWhatsappChannels.find(
        (channel) =>
          channel.purpose.toUpperCase() === "RAFFLES" && channel.active,
      );
      const values = { ...(recipient.payload as Record<string, string>) };
      const templateType =
        recipient.campaign.audience === "WINNERS"
          ? ("RESULT_WINNER" as const)
          : ("RESULT_PARTICIPANTS" as const);
      const templateName =
        recipient.campaign.audience === "WINNERS"
          ? "raffle_result_winner"
          : "raffle_result_participants";
      const winnerSales =
        templateType === "RESULT_WINNER"
          ? await rafflePrisma.ticketSale.findMany({
              where: {
                raffleId: recipient.campaign.raffleId,
                reservationId: { in: recipient.participationIds },
              },
              orderBy: { ticketNumber: "asc" },
            })
          : [];
      if (templateType === "RESULT_WINNER") {
        values.opportunity_count = String(
          recipient.campaign.raffle.opportunities || 1,
        );
        values.additional_opportunity_count = String(
          Math.max(0, Number(recipient.campaign.raffle.opportunities || 1) - 1),
        );
        if (winnerSales[0]?.customerPhone) {
          try {
            const access = await createParticipationLookupAccess({
              rafflePrisma,
              raffleId: recipient.campaign.raffleId,
              phone: winnerSales[0].customerPhone,
            });
            if (access) values.participation_url = access.url;
          } catch (error) {
            console.error(
              "[Raffle result] Could not create winner participation link:",
              error,
            );
          }
        }
      }
      const renderedText = renderTemplate(
        recipient.campaign.templateContent,
        values,
      );
      const principalRenderedText = renderTemplate(
        recipient.campaign.principalTemplateContent,
        values,
      );
      try {
        if (recipient.campaign.raffle.resultPublishedAt?.getTime() !== recipient.campaign.resultPublishedAt.getTime()) {
          throw new UnrecoverableError("Los resultados publicados cambiaron.");
        }
        const sent = await sendBusinessWhatsappNotification({
          preferredChannel: forcePrincipal ? null : raffleChannel,
          principal: principalWhatsapp,
          scope: "RAFFLES",
          type: templateType,
          sourceContent: recipient.campaign.templateContent,
          principalSourceContent: recipient.campaign.principalTemplateContent,
          recipientPhone: recipient.phone,
          renderedText,
          principalRenderedText,
          values:
            templateType === "RESULT_WINNER"
              ? {
                  ...values,
                  ticket_list: formatRaffleTicketList(winnerSales),
                }
              : values,
          templateName,
          jobId: String(job.id ?? ""),
          attempt: recipient.attempts,
          forceProvider,
          kapsoEnabled,
        });
        if (!sent) {
          throw new Error(
            "No existe un proveedor de WhatsApp preparado para esta notificación.",
          );
        }
        const messageLog = await storePrisma.whatsappMessageLog.findFirst({
          where: { jobId: String(job.id ?? "") },
          orderBy: { id: "desc" },
        });
        const waitsForProviderResolution =
          messageLog?.provider === "KAPSO" &&
          ["accepted", "pending"].includes(
            String(
              messageLog.providerStatus || messageLog.status,
            ).toLowerCase(),
          );
        await rafflePrisma.raffleResultRecipient.update({
          where: { id: recipient.id },
          data: {
            status: waitsForProviderResolution ? "PROCESSING" : "SENT",
            sentAt: waitsForProviderResolution ? null : new Date(),
            messageLogId: messageLog?.id ?? null,
            lastError: null,
          },
        });
        await refreshRaffleResultCampaign(rafflePrisma, recipient.campaignId);
        return;
      } catch (error: any) {
        if (error instanceof WaitForSender) {
          await rafflePrisma.raffleResultRecipient.update({
            where: { id: recipient.id }, data: {status: "PENDING", attempts: {decrement: 1}},
          });
          return defer(job, token, error.until);
        }
        const message =
          error?.message || "No se pudo enviar la notificación de resultados.";
        const messageLog = await storePrisma.whatsappMessageLog.findFirst({
          where: { jobId: String(job.id ?? "") },
          orderBy: { id: "desc" },
        });
        await rafflePrisma.raffleResultRecipient.update({
          where: { id: recipient.id },
          data: {
            status: "FAILED",
            lastError: message,
            messageLogId: messageLog?.id ?? null,
          },
        });
        await refreshRaffleResultCampaign(rafflePrisma, recipient.campaignId);
        throw error;
      }
    }

    if (data.kind === "raffle-draw-reminder") {
      const claimed = await rafflePrisma.raffleDrawReminderRecipient.updateMany(
        {
          where: {
            id: data.campaignRecipientId,
            campaign: { status: { not: "CLOSED" } },
            status: {
              in: data.fallbackOfMessageId
                ? ["PENDING", "FAILED", "PROCESSING"]
                : ["PENDING", "FAILED"],
            },
          },
          data: {
            status: "PROCESSING",
            attempts: { increment: 1 },
            lastError: null,
          },
        },
      );
      if (claimed.count === 0) return;

      const recipient =
        await rafflePrisma.raffleDrawReminderRecipient.findUnique({
          where: { id: data.campaignRecipientId },
          include: { campaign: { include: { raffle: true } } },
        });
      if (!recipient) return;
      if (recipient.campaign.status === "CLOSED") return;
      const raffleChannel = resolvedWhatsappChannels.find(
        (channel) =>
          channel.purpose.toUpperCase() === "RAFFLES" && channel.active,
      );
      const values = { ...(recipient.payload as Record<string, string>) };
      values.opportunity_count = String(
        recipient.campaign.raffle.opportunities || 1,
      );
      values.additional_opportunity_count = String(
        Math.max(0, Number(recipient.campaign.raffle.opportunities || 1) - 1),
      );
      const sales = await rafflePrisma.ticketSale.findMany({
        where: {
          raffleId: recipient.campaign.raffleId,
          reservationId: { in: recipient.participationIds },
        },
        orderBy: { ticketNumber: "asc" },
      });
      if (sales[0]?.customerPhone) {
        try {
          values.participation_url = (
            await createRaffleParticipationAccess({
              rafflePrisma,
              raffleId: sales[0].raffleId,
              participationId:
                sales[0].reservationId || `ticket-sale:${sales[0].id}`,
              phone: sales[0].customerPhone,
            })
          ).url;
        } catch (error) {
          console.error(
            "[Raffle date change] Could not create participation link:",
            error,
          );
        }
      }
      const renderedText = renderTemplate(
        recipient.campaign.templateContent,
        values,
      );
      const principalRenderedText = renderTemplate(
        recipient.campaign.principalTemplateContent,
        values,
      );
      try {
        if (recipient.campaign.drawDate.getTime() <= Date.now() ||
            recipient.campaign.raffle.drawDate?.getTime() !== recipient.campaign.drawDate.getTime()) {
          throw new UnrecoverableError("La fecha de esta comunicación ya no está vigente.");
        }
        const sent = await sendBusinessWhatsappNotification({
          preferredChannel: forcePrincipal ? null : raffleChannel,
          principal: principalWhatsapp,
          scope: "RAFFLES",
          type:
            recipient.campaign.kind === "DATE_CHANGE"
              ? "DATE_CHANGE"
              : "DRAW_REMINDER",
          sourceContent: recipient.campaign.templateContent,
          principalSourceContent: recipient.campaign.principalTemplateContent,
          recipientPhone: recipient.phone,
          renderedText,
          principalRenderedText,
          values: {
            ...values,
            ticket_list: formatRaffleTicketList(sales),
          },
          templateName:
            recipient.campaign.kind === "DATE_CHANGE"
              ? "raffle_date_change"
              : "raffle_draw_reminder",
          jobId: String(job.id ?? ""),
          attempt: recipient.attempts,
          forceProvider,
          kapsoEnabled,
        });
        if (!sent)
          throw new Error(
            "No existe un proveedor de WhatsApp preparado para esta notificación.",
          );
        const messageLog = await storePrisma.whatsappMessageLog.findFirst({
          where: { jobId: String(job.id ?? "") },
          orderBy: { id: "desc" },
        });
        const waitsForProviderResolution =
          messageLog?.provider === "KAPSO" &&
          ["accepted", "pending"].includes(
            String(
              messageLog.providerStatus || messageLog.status,
            ).toLowerCase(),
          );
        await rafflePrisma.raffleDrawReminderRecipient.update({
          where: { id: recipient.id },
          data: {
            status: waitsForProviderResolution ? "PROCESSING" : "SENT",
            sentAt: waitsForProviderResolution ? null : new Date(),
            messageLogId: messageLog?.id ?? null,
            lastError: null,
          },
        });
        await refreshRaffleDrawReminderCampaign(
          rafflePrisma,
          recipient.campaignId,
        );
        return;
      } catch (error: any) {
        if (error instanceof WaitForSender) {
          await rafflePrisma.raffleDrawReminderRecipient.update({
            where: { id: recipient.id }, data: {status: "PENDING", attempts: {decrement: 1}},
          });
          return defer(job, token, error.until);
        }
        const messageLog = await storePrisma.whatsappMessageLog.findFirst({
          where: { jobId: String(job.id ?? "") },
          orderBy: { id: "desc" },
        });
        await rafflePrisma.raffleDrawReminderRecipient.update({
          where: { id: recipient.id },
          data: {
            status: "FAILED",
            lastError:
              error?.message ||
              "No se pudo enviar el aviso del día de la rifa.",
            messageLogId: messageLog?.id ?? null,
          },
        });
        await refreshRaffleDrawReminderCampaign(
          rafflePrisma,
          recipient.campaignId,
        );
        throw error;
      }
    }

    if (data.kind === "raffle-participant-coupon") {
      const claimed =
        await rafflePrisma.raffleParticipantCouponRecipient.updateMany({
          where: {
            id: data.campaignRecipientId,
            campaign: { status: { not: "CLOSED" } },
            status: {
              in: data.fallbackOfMessageId
                ? ["PENDING", "FAILED", "PROCESSING"]
                : ["PENDING", "FAILED"],
            },
          },
          data: {
            status: "PROCESSING",
            attempts: { increment: 1 },
            lastError: null,
          },
        });
      if (claimed.count === 0) return;

      const recipient =
        await rafflePrisma.raffleParticipantCouponRecipient.findUnique({
          where: { id: data.campaignRecipientId },
          include: { campaign: { include: { raffle: true, coupon: true } } },
        });
      if (!recipient) return;
      if (recipient.campaign.status === "CLOSED") return;

      const raffleChannel = resolvedWhatsappChannels.find(
        (channel) =>
          channel.purpose.toUpperCase() === "RAFFLES" && channel.active,
      );
      const values = { ...(recipient.payload as Record<string, string>) };
      const renderedText = renderTemplate(
        recipient.campaign.templateContent,
        values,
      );
      const principalRenderedText = renderTemplate(
        recipient.campaign.principalTemplateContent,
        values,
      );
      try {
        data.compensation = recipient.campaign.purpose === "DATE_CHANGE";
        const coupon = recipient.campaign.coupon;
        if (!coupon.active || (coupon.expiresAt && coupon.expiresAt <= new Date()) ||
            (coupon.usageLimit !== null && coupon.usedCount >= coupon.usageLimit)) {
          throw new UnrecoverableError("El cupón ya no está disponible.");
        }
        if (!(await canReceiveRafflePromotion(recipient.phone, recipient.campaign.purpose === "DATE_CHANGE"))) {
          throw new UnrecoverableError("Cupón omitido por preferencias de WhatsApp.");
        }
        const sent = await sendBusinessWhatsappNotification({
          preferredChannel: forcePrincipal ? null : raffleChannel,
          principal: principalWhatsapp,
          scope: "RAFFLES",
          type: "PARTICIPANT_COUPON",
          sourceContent: recipient.campaign.templateContent,
          principalSourceContent: recipient.campaign.principalTemplateContent,
          recipientPhone: recipient.phone,
          renderedText,
          principalRenderedText,
          values,
          templateName: "raffle_participant_coupon",
          jobId: String(job.id ?? ""),
          attempt: recipient.attempts,
          forceProvider,
          kapsoEnabled,
        });
        if (!sent) {
          throw new Error(
            "No existe un proveedor de WhatsApp preparado para este cupón.",
          );
        }
        const messageLog = await storePrisma.whatsappMessageLog.findFirst({
          where: { jobId: String(job.id ?? "") },
          orderBy: { id: "desc" },
        });
        const waitsForProviderResolution =
          messageLog?.provider === "KAPSO" &&
          ["accepted", "pending"].includes(
            String(
              messageLog.providerStatus || messageLog.status,
            ).toLowerCase(),
          );
        await rafflePrisma.raffleParticipantCouponRecipient.update({
          where: { id: recipient.id },
          data: {
            status: waitsForProviderResolution ? "PROCESSING" : "SENT",
            sentAt: waitsForProviderResolution ? null : new Date(),
            messageLogId: messageLog?.id ?? null,
            lastError: null,
          },
        });
        if (messageLog && !data.compensation) {
          await storePrisma.whatsappMarketingPreference.updateMany({
            where: { phone: recipient.phone, status: "GRANTED" },
            data: { lastMarketingAt: new Date() },
          });
        }
        await refreshRaffleParticipantCouponCampaign(
          rafflePrisma,
          recipient.campaignId,
        );
        return;
      } catch (error: any) {
        if (error instanceof WaitForSender) {
          await rafflePrisma.raffleParticipantCouponRecipient.update({
            where: { id: recipient.id }, data: {status: "PENDING", attempts: {decrement: 1}},
          });
          return defer(job, token, error.until);
        }
        const messageLog = await storePrisma.whatsappMessageLog.findFirst({
          where: { jobId: String(job.id ?? "") },
          orderBy: { id: "desc" },
        });
        await rafflePrisma.raffleParticipantCouponRecipient.update({
          where: { id: recipient.id },
          data: {
            status: "FAILED",
            lastError:
              error?.message || "No se pudo enviar el cupón a participantes.",
            messageLogId: messageLog?.id ?? null,
          },
        });
        await refreshRaffleParticipantCouponCampaign(
          rafflePrisma,
          recipient.campaignId,
        );
        throw error;
      }
    }

    if (data.kind === "raffle-invitation") {
      const claimed = await rafflePrisma.raffleInvitationRecipient.updateMany({
        where: {
          id: data.campaignRecipientId,
          status: {
            in: data.fallbackOfMessageId
              ? ["PENDING", "FAILED", "PROCESSING"]
              : ["PENDING", "FAILED"],
          },
        },
        data: {
          status: "PROCESSING",
          attempts: { increment: 1 },
          lastError: null,
          failureKind: null,
          messageLogId: null,
        },
      });
      if (claimed.count === 0) return;

      const recipient = await rafflePrisma.raffleInvitationRecipient.findUnique(
        {
          where: { id: data.campaignRecipientId },
          include: { campaign: {include: {raffle: true}} },
        },
      );
      if (!recipient) return;

      const raffleChannel = resolvedWhatsappChannels.find(
        (channel) =>
          channel.purpose.toUpperCase() === "RAFFLES" && channel.active,
      );
      const values = { ...(recipient.payload as Record<string, string>) };
      const communicationType = getRaffleInvitationTemplateType(
        recipient.campaign.invitationType,
      );

      try {
        const active = getActiveRaffleInvitationType(recipient.campaign.raffle);
        if (!active || (recipient.campaign.invitationType !== "LEGACY" && active !== recipient.campaign.invitationType)) {
          throw new CampaignOmitted("La invitación ya no corresponde al estado de la rifa.");
        }
        const participating = await rafflePrisma.ticketSale.findFirst({
          where: {raffleId: recipient.campaign.raffleId, customerPhone: {in: customerPhoneCandidates(recipient.phone)},
            paymentStatus: {in: ["PENDING","PAID"]}},
          select: {id:true},
        });
        if (participating) throw new CampaignOmitted("El destinatario ya participa en esta rifa.");
        if (!(await canReceiveRafflePromotion(recipient.phone))) {
          throw new CampaignOmitted("Invitación omitida por preferencias de WhatsApp.");
        }
        if (recipient.campaign.invitationType === "EARLY_ACCESS") {
          if (!recipient.campaign.accessCodeEncrypted) {
            throw new Error("RAFFLE_EARLY_ACCESS_CODE_REENTRY_REQUIRED");
          }
          values.access_code = decryptRaffleAccessCode(
            recipient.campaign.accessCodeEncrypted,
            recipient.campaign.raffleId,
          );
        }
        const renderedText = renderTemplate(
          recipient.campaign.templateContent,
          values,
        );
        const principalRenderedText = renderTemplate(
          recipient.campaign.principalTemplateContent,
          values,
        );
        const sent = await sendBusinessWhatsappNotification({
          preferredChannel: forcePrincipal ? null : raffleChannel,
          principal: principalWhatsapp,
          scope: "RAFFLES",
          type: communicationType,
          sourceContent: recipient.campaign.templateContent,
          principalSourceContent: recipient.campaign.principalTemplateContent,
          recipientPhone: recipient.phone,
          renderedText,
          principalRenderedText,
          values,
          mediaHeaderUrl: values.media_header_url || undefined,
          templateName: communicationType.toLowerCase(),
          jobId: String(job.id ?? ""),
          attempt: recipient.attempts,
          forceProvider,
          kapsoEnabled,
        });
        if (!sent) {
          throw new Error(
            "No existe un proveedor de WhatsApp preparado para esta invitación.",
          );
        }
        const messageLog = await storePrisma.whatsappMessageLog.findFirst({
          where: { jobId: String(job.id ?? "") },
          orderBy: { id: "desc" },
        });
        await rafflePrisma.raffleInvitationRecipient.updateMany({
          where: { id: recipient.id, attempts: recipient.attempts, status: "PROCESSING" },
          data: {
            messageLogId: messageLog?.id ?? null,
            ...(!messageLog?.messageId ? {
              status: "FAILED" as const,
              failureKind: "NEEDS_REVIEW",
              lastError: "El proveedor no devolvió un identificador de mensaje.",
            } : {}),
          },
        });
        if (messageLog?.messageId) {
          // A receipt may have arrived between the provider response and linking this attempt.
          const latestLog = await storePrisma.whatsappMessageLog.findUnique({ where: { id: messageLog.id } });
          if (latestLog) await applyRaffleInvitationReceipt(rafflePrisma, latestLog);
          await storePrisma.whatsappMarketingPreference.updateMany({
            where: { phone: recipient.phone, status: "GRANTED" },
            data: { lastMarketingAt: new Date() },
          });
        }
        await refreshRaffleInvitationCampaign(
          rafflePrisma,
          recipient.campaignId,
        );
        return;
      } catch (error: any) {
        if (error instanceof WaitForSender) {
          await rafflePrisma.raffleInvitationRecipient.update({
            where: { id: recipient.id }, data: {status: "PENDING", attempts: {decrement: 1}},
          });
          return defer(job, token, error.until);
        }
        const message =
          error?.message || "No se pudo enviar la invitación de la rifa.";
        const messageLog = await storePrisma.whatsappMessageLog.findFirst({
          where: { jobId: String(job.id ?? "") },
          orderBy: { id: "desc" },
        });
        const safeRetry = isSafeProviderFailure(error) && !messageLog?.messageId;
        const autoRetry = safeRetry && job.attemptsMade + 1 < Number(job.opts.attempts ?? 1) &&
          retryDelay("PROMOTIONAL", job.attemptsMade + 1, error) >= 0;
        const statusCode = Number(error?.statusCode ?? error?.response?.status);
        const failureKind = error instanceof CampaignOmitted ? "OMITTED" :
          safeRetry ? "RETRYABLE" :
          statusCode >= 400 && statusCode < 500 && statusCode !== 409 && statusCode !== 429 ? "REJECTED" :
          "NEEDS_REVIEW";
        await rafflePrisma.raffleInvitationRecipient.updateMany({
          where: { id: recipient.id, attempts: recipient.attempts, status: "PROCESSING" },
          data: {
            status: autoRetry ? "PENDING" : "FAILED",
            failureKind: autoRetry ? null : failureKind,
            lastError: message,
            messageLogId: messageLog?.id ?? null,
          },
        });
        await refreshRaffleInvitationCampaign(
          rafflePrisma,
          recipient.campaignId,
        );
        if (messageLog?.messageId && safeRetry === false) {
          throw new UnrecoverableError(message);
        }
        throw error;
      }
    }

    if (data.kind === "store-payment-instructions") {
      const prepared = await prepareAutomaticStorePaymentInstructions(data);
      if (!prepared) return;
      const sent = await deliverStorePaymentInstructions({
        paymentInstructions: prepared.instructions,
        preferredChannel: forcePrincipal ? null : resolveChannels(prepared.orderKind, resolvedWhatsappChannels).whatsappChannel,
        principal: principalWhatsapp,
        forceProvider,
        kapsoEnabled,
        jobId: String(job.id ?? ""),
        attempt: job.attemptsMade + 1,
      });
      if (!sent) throw new Error("No se pudo enviar la plantilla de instrucciones de pago de la tienda.");
      return;
    }

    if (
      data.kind === "order" ||
      data.kind === "order-cancelled" ||
      data.kind === "order-paid" ||
      data.kind === "order-item-changed" ||
      data.kind === "order-refunded" ||
      data.kind === "order-restored" ||
      data.kind === "order-reminder"
    ) {
      const resolved = resolveChannels(
        data.orderKind,
        resolvedWhatsappChannels,
      );
      const wa = resolved.whatsappChannel;

      // Preserve the intended identity in configuration-error logs.
      const instanceName = forcePrincipal
        ? principalInstanceName
        : wa?.instanceName || principalInstanceName;

      const principalTemplate =
        data.kind === "order"
          ? getSetting("whatsapp_global_store_res") || ""
          : data.kind === "order-item-changed"
            ? getSetting("whatsapp_global_store_item_changed_simplified") ||
              getCloudTemplateSimplifiedDefaultContent(
                "STORE",
                "ORDER_ITEM_CHANGED",
              )
            : data.kind === "order-paid"
              ? getSetting("whatsapp_global_store_pay") || ""
              : data.kind === "order-refunded"
                ? getSetting("whatsapp_global_store_refunded") || ""
                : data.kind === "order-restored"
                  ? getSetting("whatsapp_global_store_restored") || ""
                  : data.kind === "order-reminder"
                    ? getSetting("whatsapp_global_store_reminder") || ""
                    : getSetting("whatsapp_global_store_rel") || "";

      const template = principalTemplate;

      if (!template) {
        console.warn(
          `[WhatsApp] No template found for order ${data.orderId}, kind: ${data.kind}`,
        );
        await storePrisma.whatsappMessageLog.create({
          data: {
            attempt: job.attemptsMade + 1,
            orderId: data.orderId,
            recipientPhone: data.recipientPhone,
            instanceName,
            jobId: String(job.id ?? ""),
            templateUsed: data.kind,
            status: "failed",
            errorMessage:
              "No hay plantilla de WhatsApp configurada para este tipo de notificación.",
          },
        });
        return;
      }

      // Fetch full order data to inject variables
      const order = await storePrisma.order.findUnique({
        where: { id: parseInt(data.orderId) },
        include: { items: true },
      });

      if (!order) {
        console.error(
          `[WhatsApp] Order ${data.orderId} not found for notification`,
        );
        await storePrisma.whatsappMessageLog.create({
          data: {
            attempt: job.attemptsMade + 1,
            orderId: data.orderId,
            recipientPhone: data.recipientPhone,
            instanceName,
            jobId: String(job.id ?? ""),
            templateUsed: data.kind,
            status: "failed",
            errorMessage: "La orden no existe al procesar la notificación.",
          },
        });
        return;
      }

      if (data.kind === "order-reminder" && (order.status !== "PENDING" || !order.expiresAt ||
        (data.deadline && order.expiresAt.toISOString() !== data.deadline) ||
        !canRemind(order.createdAt.getTime(),order.expiresAt.getTime()))) return;
      let replacedProducts: {
        previous: string;
        replacement: string;
        due: string;
      } | null = null;
      if (data.kind === "order-item-changed") {
        const event = await storePrisma.orderEvent.findFirst({
          where: {
            id: data.eventId,
            orderId: order.id,
            eventType: "ORDER_ITEM_REPLACED",
          },
          select: { previousState: true, nextState: true, metadata: true },
        });
        const previousState = event?.previousState as {
          item?: { name?: string };
        } | null;
        const nextState = event?.nextState as {
          item?: { name?: string };
        } | null;
        const eventMetadata = event?.metadata as { due?: unknown } | null;
        const previous = previousState?.item?.name?.trim();
        const replacement = nextState?.item?.name?.trim();
        if (!previous || !replacement) {
          await storePrisma.whatsappMessageLog.create({
            data: {
              attempt: job.attemptsMade + 1,
              orderId: data.orderId,
              recipientPhone: data.recipientPhone,
              instanceName,
              jobId: String(job.id ?? ""),
              templateUsed: "order_item_changed",
              status: "failed",
              errorMessage:
                "No se encontró el evento o los productos de la sustitución.",
            },
          });
          return;
        }
        replacedProducts = {
          previous,
          replacement,
          due: typeof eventMetadata?.due === "string" ? eventMetadata.due : "",
        };
      }

      let paymentChannel = null;
      if (data.orderKind.type === "birds_only" && data.orderKind.purpose) {
        const orderPurpose = data.orderKind.purpose;
        paymentChannel =
          payChannels.find(
            (channel) => channel.purpose.toUpperCase() === orderPurpose,
          ) ?? null;
      }

      const bankInfo = resolveBankInfo(
        paymentChannel
          ? {
              bank: paymentChannel.bank,
              beneficiary: paymentChannel.beneficiary,
              account: paymentChannel.accountNumber ?? undefined,
              clabe: paymentChannel.clabe ?? undefined,
              card: paymentChannel.card ?? undefined,
            }
          : null,
        {
          bank: getSetting("bank_main_name") ?? "",
          beneficiary: getSetting("bank_main_beneficiary") ?? "",
          account: getSetting("bank_main_account") ?? undefined,
          clabe: getSetting("bank_main_clabe") ?? undefined,
          card: getSetting("bank_main_card") ?? undefined,
        },
      );

      const itemList = order.items
        .map((i) => `${i.quantity}x ${i.productName}`)
        .join("\n");

      // Generate the private order link for every order lifecycle notification.
      // Cloud API turns its marker into the dynamic Ver orden button; Evolution
      // receives the rendered URL when the simplified version is active.
      const orderUrl = (
        await createStoreOrderAccess({
          orderId: order.id,
          phone: order.customerPhone,
        })
      ).url;

      const notification = buildOrderNotification(
        template,
        order,
        bankInfo,
        "timeLimit" in data ? data.timeLimit : undefined,
        itemList,
        data.kind === "order-reminder" && order.expiresAt
          ? formatTimeRemaining(order.expiresAt)
          : undefined,
        orderUrl,
        replacedProducts
          ? {
              previous_product: replacedProducts.previous,
              replacement_product: replacedProducts.replacement,
              due: replacedProducts.due,
            }
          : undefined,
      );

      const expiry = order.expiresAt?.toISOString() ?? null;
      const notice = (data.kind === "order" || data.kind === "order-restored") &&
        job.id && canSendStorePaymentInstructions(order,data.recipientPhone,expiry)
        ? {
          sourceJobId: data.sourceJobId || job.id,
          sourceTimestamp: data.sourceNoticeTimestamp ?? job.timestamp,
          sourceKind: data.kind,
          orderKind: data.orderKind,
          expiresAt: expiry,
        } : undefined;
      const sent = await sendBusinessWhatsappNotification({
        preferredChannel: forcePrincipal ? null : wa,
        principal: principalWhatsapp,
        scope: "STORE",
        type:
          data.kind === "order"
            ? "RESERVATION"
            : data.kind === "order-paid"
              ? "PAYMENT_CONFIRMED"
              : data.kind === "order-item-changed"
                ? "ORDER_ITEM_CHANGED"
                : data.kind === "order-refunded"
                  ? "PAYMENT_REFUNDED"
                  : data.kind === "order-restored"
                    ? "RESTORED"
                    : data.kind === "order-reminder"
                      ? "REMINDER"
                      : "RELEASE",
        sourceContent: template,
        principalSourceContent: principalTemplate,
        recipientPhone: data.recipientPhone,
        renderedText: notification.message,
        principalRenderedText: renderTemplate(
          principalTemplate || template,
          notification.values,
        ),
        values: notification.values,
        templateName:
          data.kind === "order"
            ? wa
              ? `order_${wa.purpose}`
              : "order_principal"
            : data.kind === "order-paid"
              ? "order_paid"
              : data.kind === "order-item-changed"
                ? "order_item_changed"
                : data.kind === "order-refunded"
                  ? "order_refunded"
                  : data.kind === "order-restored"
                    ? "order_restored"
                    : data.kind === "order-reminder"
                      ? "order_reminder"
                      : "order_cancelled",
        orderId: data.orderId,
        jobId: String(job.id ?? ""),
        attempt: job.attemptsMade + 1,
        forceProvider,
        kapsoEnabled,
        requiredCloudVariant:
          data.kind === "order-item-changed" ? "SIMPLIFIED" : undefined,
        storeReservationNotice: notice,
      });
      if (sent && notice) {
        try {
          const acknowledged = await storePrisma.whatsappMessageLog.findFirst({
            where: {jobId: String(job.id), status: {in: ["delivered","read"]}},
            orderBy: {id:"desc"},
          });
          if (acknowledged) await enqueueStorePaymentInstructionsAfterDelivery(acknowledged, acknowledged.status);
        } catch (error) {
          console.error("[Store payment instructions] Could not schedule the follow-up:", error);
        }
      }
    }

    if (data.kind === "raffle-opening") {
      const subscription =
        await rafflePrisma.raffleOpeningSubscription.findUnique({
          where: { id: data.subscriptionId },
          include: { raffle: true },
        });
      if (
        !subscription ||
        subscription.status === "CANCELLED" ||
        (subscription.status === "SENT" && !forcePrincipal)
      ) {
        return;
      }

      if (!forcePrincipal) {
        const claimed = await rafflePrisma.raffleOpeningSubscription.updateMany(
          {
            where: {
              id: subscription.id,
              status: { in: ["PENDING", "FAILED"] },
            },
            data: {
              status: "PROCESSING",
              lastError: null,
            },
          },
        );
        if (claimed.count === 0) return;
      }

      const now = new Date();
      const raffle = subscription.raffle;
      if (
        raffle.status !== "ACTIVE" ||
        !raffle.participationStartsAt ||
        (raffle.participationEndsAt && raffle.participationEndsAt <= now)
      ) {
        await rafflePrisma.raffleOpeningSubscription.update({
          where: { id: subscription.id },
          data: { status: "CANCELLED" },
        });
        return;
      }

      if (!raffle.published || raffle.participationStartsAt > now) {
        await rafflePrisma.raffleOpeningSubscription.update({
          where: { id: subscription.id },
          data: { status: "PENDING" },
        });
        return;
      }

      const raffleChannel = resolvedWhatsappChannels.find(
        (channel) =>
          channel.purpose.toUpperCase() === "RAFFLES" && channel.active,
      );
      const instanceName = forcePrincipal
        ? principalInstanceName
        : raffleChannel?.instanceName || principalInstanceName;
      const principalTemplate =
        getSetting("whatsapp_global_raffle_opening") || "";
      const template = principalTemplate;

      if (!template) {
        const errorMessage = !template
          ? "No hay plantilla de aviso de apertura configurada."
          : "No hay configuración de Evolution API para enviar el aviso de apertura.";
        await rafflePrisma.raffleOpeningSubscription.update({
          where: { id: subscription.id },
          data: {
            status: "FAILED",
            attempts: { increment: 1 },
            lastError: errorMessage,
          },
        });
        await storePrisma.whatsappMessageLog.create({
          data: {
            attempt: subscription.attempts + 1,
            recipientPhone: subscription.phone,
            instanceName: instanceName || "missing",
            jobId: String(job.id ?? ""),
            templateUsed: "raffle_opening",
            status: "failed",
            errorMessage,
          },
        });
        return;
      }

      const storefrontUrl = (
        process.env.STOREFRONT_HTTPS_URL ||
        process.env.STOREFRONT_URL ||
        "http://localhost:3000"
      ).replace(/\/+$/, "");
      const raffleUrl = `${storefrontUrl}/raffles/${raffle.id}`;
      const openingDate = formatOpeningDate(raffle.participationStartsAt);
      const openingValues = {
        raffle_name: raffle.title,
        raffle_url: raffleUrl,
        opening_date: openingDate,
      };
      const message = renderTemplate(template, openingValues);

      try {
        const sent = await sendBusinessWhatsappNotification({
          preferredChannel: forcePrincipal ? null : raffleChannel,
          principal: principalWhatsapp,
          scope: "RAFFLES",
          type: "OPENING",
          sourceContent: template,
          principalSourceContent: principalTemplate,
          recipientPhone: subscription.phone,
          renderedText: message,
          principalRenderedText: renderTemplate(
            principalTemplate || template,
            openingValues,
          ),
          values: openingValues,
          templateName: "raffle_opening",
          jobId: String(job.id ?? ""),
          attempt: subscription.attempts + 1,
          forceProvider,
          kapsoEnabled,
        });
        if (!sent) {
          await rafflePrisma.raffleOpeningSubscription.update({
            where: { id: subscription.id },
            data: {
              status: "FAILED",
              attempts: { increment: 1 },
              lastError:
                "No existe un proveedor preparado para enviar el aviso.",
            },
          });
          return;
        }
        const messageLog = await storePrisma.whatsappMessageLog.findFirst({
          where: { jobId: String(job.id ?? "") },
          orderBy: { id: "desc" },
          select: { id: true },
        });
        await rafflePrisma.raffleOpeningSubscription.update({
          where: { id: subscription.id },
          data: {
            status: "SENT",
            sentAt: new Date(),
            attempts: { increment: 1 },
            lastError: null,
            messageLogId: messageLog?.id ?? null,
          },
        });
      } catch (error: any) {
        if (error instanceof WaitForSender) {
          await rafflePrisma.raffleOpeningSubscription.update({
            where: {id: subscription.id}, data: {status:"PENDING"},
          });
          return defer(job, token, error.until);
        }
        await rafflePrisma.raffleOpeningSubscription.update({
          where: { id: subscription.id },
          data: {
            status: "FAILED",
            attempts: { increment: 1 },
            lastError:
              error?.message || "No se pudo enviar el aviso de apertura.",
          },
        });
        throw error;
      }
    }

    if (data.kind === "raffle-payment-instructions") {
      const raffleChannel = resolvedWhatsappChannels.find(
        (channel) =>
          channel.purpose.toUpperCase() === "RAFFLES" && channel.active,
      );
      const sales = await rafflePrisma.ticketSale.findMany({
        where: { id: { in: data.ticketSaleIds } },
        include: {
          raffle: {
            include: { extraOpportunities: true },
          },
        },
        orderBy: { ticketNumber: "asc" },
      });
      const bankInfo = getRaffleBankInfo();
      const bankValues = getBankTemplateValues(bankInfo);
      if (
        !shouldSendRafflePaymentInstructions({
          kind: data.sourceKind,
          sales,
          expectedSaleCount: data.ticketSaleIds.length,
          recipientPhone: data.recipientPhone,
          bankValues,
        })
      ) {
        return;
      }

      const template =
        getSetting("whatsapp_global_raffle_payment_instructions_simplified") ||
        "";
      if (!template.trim()) return;

      let participationUrl = data.participationUrl || "";
      if (!participationUrl && sales[0]?.raffle?.id) {
        participationUrl = (
          await createRaffleParticipationAccess({
            rafflePrisma,
            raffleId: sales[0].raffle.id,
            participationId: sales[0].reservationId || `sale-${sales[0].id}`,
            phone: sales[0].customerPhone,
          })
        ).url;
      }

      const notification = buildReservationNotification(
        template,
        sales,
        bankInfo,
        data.timeLimit,
        undefined,
        participationUrl,
      );
      const sent = await sendBusinessWhatsappNotification({
        preferredChannel: forcePrincipal ? null : raffleChannel,
        principal: principalWhatsapp,
        scope: "RAFFLES",
        type: "PAYMENT_INSTRUCTIONS",
        sourceContent: template,
        principalSourceContent: template,
        renderedText: notification.message,
        principalRenderedText: notification.message,
        values: {
          ...notification.values,
          ticket_list: formatRaffleTicketList(sales),
        },
        recipientPhone: data.recipientPhone,
        templateName: "raffle_payment_instructions",
        ticketSaleId: sales[0].id,
        jobId: String(job.id ?? ""),
        attempt: job.attemptsMade + 1,
        forceProvider,
        kapsoEnabled,
      });
      if (!sent) {
        throw new Error(
          "No se pudo enviar la plantilla de instrucciones de pago de la rifa.",
        );
      }
      return;
    }

    if (
      data.kind === "reservation" ||
      data.kind === "reservation-restored" ||
      data.kind === "reservation-cancelled" ||
      data.kind === "reservation-paid" ||
      data.kind === "reservation-refunded" ||
      data.kind === "reservation-reminder"
    ) {
      const raffleChannel = resolvedWhatsappChannels.find(
        (c) => c.purpose.toUpperCase() === "RAFFLES" && c.active,
      );

      // Preserve the intended identity in configuration-error logs.
      const instanceName = forcePrincipal
        ? principalInstanceName
        : raffleChannel?.instanceName || principalInstanceName;

      const sales = await rafflePrisma.ticketSale.findMany({
        where: { id: { in: data.ticketSaleIds } },
        include: {
          raffle: {
            include: { extraOpportunities: true },
          },
        },
        orderBy: { ticketNumber: "asc" },
      });
      if (sales.length === 0) return;
      if (data.kind === "reservation-reminder" && (!data.deadline ||
        sales.some(sale => sale.paymentStatus !== "PENDING") ||
        !canRemind(sales[0].createdAt.getTime(), Date.parse(data.deadline)))) return;
      if (data.kind === "reservation-reminder") {
        const changed = await rafflePrisma.raffleParticipationEvent.findFirst({
          where: {
            participationId: sales[0].reservationId || `sale-${sales[0].id}`,
            eventType: {in: ["RESTORED", "PAYMENT_CONFIRMATION_REVERTED", "RESERVATION_DEADLINE_UPDATED"]},
            createdAt: {gt: new Date(job.timestamp)},
          },
          select: {id: true},
        });
        if (changed) return;
      }

      const principalTemplate =
        data.kind === "reservation"
          ? getSetting("whatsapp_global_raffle_res") || ""
          : data.kind === "reservation-restored"
            ? getSetting("whatsapp_global_raffle_restored") || ""
            : data.kind === "reservation-paid"
              ? getSetting("whatsapp_global_raffle_pay") || ""
              : data.kind === "reservation-refunded"
                ? getSetting("whatsapp_global_raffle_refunded") || ""
                : data.kind === "reservation-reminder"
                  ? getSetting("whatsapp_global_raffle_reminder") || ""
                  : getSetting("whatsapp_global_raffle_rel") || "";

      const template = principalTemplate;

      if (!template) {
        await storePrisma.whatsappMessageLog.create({
          data: {
            attempt: job.attemptsMade + 1,
            recipientPhone: data.recipientPhone,
            instanceName,
            jobId: String(job.id ?? ""),
            templateUsed: data.kind,
            status: "failed",
            ticketSaleId: sales[0].id,
            errorMessage:
              "No hay plantilla de WhatsApp configurada para este tipo de notificación.",
          },
        });
        return;
      }

      let raffleBankInfo = "";
      if (
        data.kind === "reservation" ||
        data.kind === "reservation-restored" ||
        data.kind === "reservation-reminder"
      ) {
        raffleBankInfo = getRaffleBankInfo();
      }

      let participationUrl =
        "participationUrl" in data ? data.participationUrl || "" : "";
      if (
        !participationUrl &&
        sales[0]?.raffle?.id &&
        sales[0]?.customerPhone
      ) {
        try {
          participationUrl = (
            await createRaffleParticipationAccess({
              rafflePrisma,
              raffleId: sales[0].raffle.id,
              participationId: sales[0].reservationId || `sale-${sales[0].id}`,
              phone: sales[0].customerPhone,
            })
          ).url;
        } catch (error) {
          console.error(
            "[Raffle participation access] Could not create notification link:",
            error,
          );
        }
      }

      const notification = buildReservationNotification(
        template,
        sales,
        raffleBankInfo,
        "timeLimit" in data ? data.timeLimit : undefined,
        data.kind === "reservation-reminder" && data.deadline
          ? formatTimeRemaining(new Date(data.deadline))
          : undefined,
        participationUrl,
        data.kind !== "reservation-cancelled",
      );
      notification.values.opportunity_count = String(
        sales[0].raffle.opportunities || 1,
      );
      notification.values.additional_opportunity_count = String(
        Math.max(0, Number(sales[0].raffle.opportunities || 1) - 1),
      );

      let ticketImage: { key: string; url: string } | null = null;
      const participationTicketStatus =
        data.kind === "reservation" || data.kind === "reservation-restored"
          ? "RESERVED"
          : data.kind === "reservation-paid"
            ? "CONFIRMED"
            : data.kind === "reservation-cancelled"
              ? "RELEASED"
              : null;
      const participationTicketTemplateType =
        data.kind === "reservation"
          ? "RESERVATION"
          : data.kind === "reservation-restored"
            ? "RESTORED"
            : data.kind === "reservation-paid"
              ? "PAYMENT_CONFIRMED"
              : data.kind === "reservation-cancelled"
                ? "RELEASE"
                : null;
      let ticketVariantActive = false;
      if (
        participationTicketStatus &&
        participationTicketTemplateType &&
        kapsoEnabled &&
        forceProvider !== "EVOLUTION" &&
        !data.forceTextOnly
      ) {
        try {
          const activeVariants = [
            getActiveCloudTemplateVariant({
              scope: "RAFFLES",
              type: participationTicketTemplateType,
              provider: "CLOUD",
              owner: { kind: "principal" },
            }),
          ];
          if (
            !forcePrincipal &&
            raffleChannel?.kapsoPhoneNumberId &&
            raffleChannel.kapsoBusinessAccountId
          ) {
            activeVariants.push(
              getActiveCloudTemplateVariant({
                scope: "RAFFLES",
                type: participationTicketTemplateType,
                provider: "CLOUD",
                owner: resolveCloudTemplateOwner({
                  channelOwner: {
                    kind: "channel",
                    channelId: raffleChannel.id,
                    purpose: raffleChannel.purpose,
                  },
                  channelBusinessAccountId:
                    raffleChannel.kapsoBusinessAccountId,
                  principalBusinessAccountId:
                    principalWhatsapp.kapsoBusinessAccountId,
                }),
              }),
            );
          }
          ticketVariantActive = (await Promise.all(activeVariants)).includes(
            "SIMPLIFIED_TICKET",
          );
        } catch (error) {
          console.warn(
            `[Raffle participation ticket] Could not check active version for job ${String(job.id)}:`,
            error,
          );
        }
      }
      if (participationTicketStatus && ticketVariantActive && job.id != null) {
        try {
          const participationId =
            sales[0].reservationId || `sale-${sales[0].id}`;
          const eventTypes =
            participationTicketStatus === "RESERVED"
              ? data.kind === "reservation-restored"
                ? ["RESTORED"]
                : ["PARTICIPATION_CREATED"]
              : participationTicketStatus === "CONFIRMED"
                ? ["PAYMENT_CONFIRMED", "RESTORED_AND_PAID"]
                : ["AUTO_CANCELLED", "CANCELLED"];
          const ticketEvent =
            await rafflePrisma.raffleParticipationEvent.findFirst({
              where: {
                participationId,
                eventType: { in: eventTypes },
              },
              orderBy: { createdAt: "desc" },
              select: { eventType: true, createdAt: true, metadata: true },
            });
          const eventMetadata =
            ticketEvent?.metadata &&
            typeof ticketEvent.metadata === "object" &&
            !Array.isArray(ticketEvent.metadata)
              ? (ticketEvent.metadata as Record<string, unknown>)
              : {};
          const eventAt = ticketEvent?.createdAt || sales[0].createdAt;
          const expiresAtValue =
            data.kind === "reservation" || data.kind === "reservation-restored"
              ? data.ticketExpiresAt || eventMetadata.expectedReleaseAt
              : null;
          const expiresAt = expiresAtValue
            ? new Date(String(expiresAtValue))
            : null;
          const duration = expiresAt
            ? (() => {
                const minutes = Math.max(
                  1,
                  Math.ceil((expiresAt.getTime() - eventAt.getTime()) / 60_000),
                );
                const hours = Math.ceil(minutes / 60);
                return hours === 1 ? "1 hora" : `${hours} horas`;
              })()
            : null;
          const opportunityMap = new Map<string, string[]>();
          for (const opportunity of sales[0].raffle.extraOpportunities || []) {
            const numbers = Array.isArray(opportunity.extraOpportunities)
              ? opportunity.extraOpportunities
                  .filter(
                    (value: unknown) =>
                      typeof value === "string" || typeof value === "number",
                  )
                  .map(String)
                  .sort(
                    (a: string, b: string) =>
                      Number(a) - Number(b) || a.localeCompare(b),
                  )
              : [];
            opportunityMap.set(String(opportunity.mainTicketNumber), numbers);
          }
          const total = Math.max(
            0,
            sales.reduce(
              (sum: number, sale: any) =>
                sum +
                getParticipationUnitPrice(
                  sale.raffle.ticketPrice.toString(),
                  sale.participationMode === "SHARED" ? "SHARED" : "FULL",
                ),
              0,
            ) - Number(sales[0].discountTotal || 0),
          );
          const brandLogo = await storePrisma.setting.findUnique({
            where: { key: "branding_logo_url" },
            select: { value: true },
          });
          const ticketJobId = String(job.id);
          const ticketStorageKey =
            getParticipationTicketStorageKey(ticketJobId);
          await whatsappQueue.add(
            "raffle-ticket-image-cleanup",
            {
              kind: "raffle-ticket-image-cleanup",
              storageKey: ticketStorageKey,
            },
            {
              delay: PARTICIPATION_TICKET_IMAGE_RETENTION_MS,
              jobId: getParticipationTicketCleanupJobId(
                ticketJobId,
                job.attemptsMade + 1,
              ),
            },
          );
          ticketImage = await uploadParticipationTicketImage({
            jobId: ticketJobId,
            logoUrl: brandLogo?.value,
            data: {
              status: participationTicketStatus,
              raffleName: sales[0].raffle.title,
              editionNumber: sales[0].raffle.editionNumber,
              drawDate: sales[0].raffle.drawDate
                ? formatParticipationTicketDateTime(
                    sales[0].raffle.drawDate,
                    true,
                  )
                : "Fecha por confirmar",
              participantName: sales[0].customerName,
              eventDate: formatParticipationTicketDateTime(eventAt),
              ticketNumbers: sales.map((sale: any) =>
                String(sale.ticketNumber),
              ),
              opportunities: sales.map((sale: any) => ({
                ticketNumber: String(sale.ticketNumber),
                numbers: opportunityMap.get(String(sale.ticketNumber)) || [],
              })),
              amount: total.toLocaleString("en-US", {
                minimumFractionDigits: 2,
                maximumFractionDigits: 2,
              }),
              expiresAt: expiresAt
                ? formatParticipationTicketDateTime(expiresAt)
                : null,
              reservedDuration: duration,
              releaseReason:
                ticketEvent?.eventType === "AUTO_CANCELLED"
                  ? "DEADLINE"
                  : "CANCELLED",
            },
          });
        } catch (error) {
          console.warn(
            `[Raffle participation ticket] Could not prepare image for job ${String(job.id)}:`,
            error,
          );
        }
      }

      const sent = await sendBusinessWhatsappNotification({
        preferredChannel: forcePrincipal ? null : raffleChannel,
        principal: principalWhatsapp,
        scope: "RAFFLES",
        type:
          data.kind === "reservation"
            ? "RESERVATION"
            : data.kind === "reservation-restored"
              ? "RESTORED"
              : data.kind === "reservation-paid"
                ? "PAYMENT_CONFIRMED"
                : data.kind === "reservation-refunded"
                  ? "PAYMENT_REFUNDED"
                  : data.kind === "reservation-reminder"
                    ? "REMINDER"
                    : "RELEASE",
        sourceContent: template,
        principalSourceContent: principalTemplate,
        recipientPhone: data.recipientPhone,
        renderedText: notification.message,
        principalRenderedText: renderTemplate(
          principalTemplate || template,
          notification.values,
        ),
        values: {
          ...notification.values,
          ticket_list: formatRaffleTicketList(sales),
        },
        mediaHeaderUrl: ticketImage?.url,
        templateName:
          data.kind === "reservation"
            ? "reservation_rifas"
            : data.kind === "reservation-restored"
              ? "reservation_restored_rifas"
              : data.kind === "reservation-paid"
                ? "reservation_paid_rifas"
                : data.kind === "reservation-refunded"
                  ? "reservation_refunded_rifas"
                  : data.kind === "reservation-reminder"
                    ? "reservation_reminder_rifas"
                    : "reservation_cancelled_rifas",
        ticketSaleId: sales[0].id,
        jobId: String(job.id ?? ""),
        attempt: job.attemptsMade + 1,
        forceProvider,
        kapsoEnabled,
      });
      const reservationMessageLog = sent
        ? await storePrisma.whatsappMessageLog.findFirst({
            where: {
              jobId: String(job.id ?? ""),
              ticketSaleId: sales[0].id,
            },
            orderBy: { id: "desc" },
            select: { status: true },
          })
        : null;

      const instructionsTemplate =
        getSetting("whatsapp_global_raffle_payment_instructions_simplified") ||
        "";
      if (
        isRaffleReservationNoticeDelivered(reservationMessageLog?.status) &&
        (data.kind === "reservation" || data.kind === "reservation-restored") &&
        instructionsTemplate.trim() &&
        shouldSendRafflePaymentInstructions({
          kind: data.kind,
          sales,
          expectedSaleCount: data.ticketSaleIds.length,
          recipientPhone: data.recipientPhone,
          bankValues: notification.values,
        })
      ) {
        try {
          await enqueueRafflePaymentInstructionsAfterDelivery(job);
        } catch (error) {
          console.error(
            "[Raffle payment instructions] Could not enqueue the follow-up message:",
            error,
          );
        }
      }
    }
}

whatsappWorker.on("failed", (job, err) => {
  console.error(`[WhatsApp Worker] Job ${job?.id} failed:`, err.message);
  if (
    job?.data.kind === "raffle-participation-link-manual" &&
    (job.attemptsMade >= Number(job.opts.attempts ?? 1) ||
      (typeof job.opts.backoff === "object" && job.opts.backoff.type === "communication-policy" &&
        retryDelay(jobCategory(job.data), job.attemptsMade, err) < 0))
  ) {
    void finalizeManualParticipationLinkDelivery({
      rafflePrisma,
      jobData: job.data,
      outcome: "FAILED",
    }).catch((error) => {
      console.error(
        "[Raffle participation link] Could not finalize exhausted delivery:",
        error,
      );
    });
  }
});

function renderTemplate(
  template: string,
  values: Record<string, string>,
): string {
  const content = String(values.raffle_extra || "").trim()
    ? template
    : omitOptionalRaffleInvitationAdditionalInfo(template);
  return Object.entries(values).reduce(
    (message, [key, value]) =>
      message.replace(new RegExp(`\\{\\{${key}\\}\\}`, "g"), value),
    content
      .replace(
        /\n*Consulta el detalle de tu participaci[^\n]*:\s*\n\s*\{\{participation_url\}\}\s*/i,
        "",
      )
      .replace(/(?:^|\n)[^\n]*\{\{order_url\}\}[^\n]*(?=\n|$)/gi, ""),
  );
}

function formatRecoveryExpiration(value: Date) {
  return new Intl.DateTimeFormat("es-MX", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: process.env.TZ || "America/Mexico_City",
  }).format(value);
}

function formatRecoveryAmount(value: number) {
  return value.toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

function formatNotificationDate(value: Date | string | null | undefined) {
  if (!value) return "";
  return new Intl.DateTimeFormat("es-MX", {
    dateStyle: "long",
    timeStyle: "short",
    timeZone: process.env.TZ || "America/Mexico_City",
  }).format(new Date(value));
}

function resolvePaymentRecoveryOrderKind(
  items: Array<{
    productType: string;
    product?: { purpose?: string | null } | null;
  }>,
): OrderKind {
  const birds = items.filter((item) => item.productType === "BIRD");
  const hasItems = items.some((item) => item.productType === "ITEM");
  if (birds.length > 0 && !hasItems) {
    const purposes = Array.from(
      new Set(birds.map((item) => item.product?.purpose || null)),
    );
    const purpose =
      purposes.length === 1 &&
      (purposes[0] === "COMBAT" || purposes[0] === "BREEDING")
        ? purposes[0]
        : null;
    return { type: "birds_only", purpose };
  }
  return birds.length === 0 && hasItems
    ? { type: "articles_only" }
    : { type: "mixed" };
}

function buildStorePaymentRecoveryValues(hold: any, recoveryUrl: string) {
  return {
    customer_name: hold.customerName || "",
    item_list: hold.items
      .map((item: any) => `${item.quantity}x ${item.productName}`)
      .join("\n"),
    amount: formatRecoveryAmount(Number(hold.total)),
    expires_at: formatRecoveryExpiration(hold.expiresAt),
    recovery_url: recoveryUrl,
  };
}

function buildRafflePaymentRecoveryValues(hold: any, recoveryUrl: string) {
  const ticketList = formatRaffleTicketList(
    hold.tickets.map((ticket: any) => ({
      ticketNumber: ticket.ticketNumber,
      raffle: hold.raffle,
    })),
  );
  const total =
    getParticipationUnitPrice(
      hold.raffle.ticketPrice.toString(),
      hold.participationMode === "SHARED" ? "SHARED" : "FULL",
    ) *
      hold.tickets.length -
    Number(hold.discountTotal);
  return {
    customer_name: hold.customerName || "",
    raffle_name: hold.raffle.title || "",
    ticket_list: ticketList,
    amount: formatRecoveryAmount(Math.max(0, total)),
    part_info:
      hold.participationMode === "SHARED" ? SHARED_PARTICIPATION_INFO : "",
    expires_at: formatRecoveryExpiration(hold.expiresAt),
    recovery_url: recoveryUrl,
  };
}

function buildOrderNotification(
  template: string,
  order: any,
  bankInfo: string,
  timeLimit?: string,
  itemList?: string,
  timeRemaining?: string,
  orderUrl?: string,
  additionalValues?: Record<string, string>,
) {
  const hour = new Date().getHours();
  let greeting = "Buen día";
  if (hour >= 12 && hour < 19) greeting = "Buena tarde";
  else if (hour >= 19 || hour < 6) greeting = "Buena noche";

  const values: Record<string, string> = {
    greeting,
    order_id: order.id.toString(),
    customer_name: order.customerName ?? "",
    item_list: itemList || "",
    amount: Number(order.total).toLocaleString("en-US", {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }),
    refund_amount: Number(order.mpRefundedAmount || 0).toLocaleString("en-US", {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }),
    refund_id: order.mpRefundId || "",
    refunded_at: formatNotificationDate(order.mpRefundedAt),
    bank_info: bankInfo,
    ...getBankTemplateValues(bankInfo),
    time_store: timeLimit || "",
    time_remaining: timeRemaining || "",
    order_url: orderUrl || "",
    ...additionalValues,
  };
  return { message: renderTemplate(template, values), values };
}

interface BankData {
  bank: string;
  beneficiary: string;
  account?: string;
  clabe?: string;
  card?: string;
}

function resolveBankInfo(
  specialized: BankData | null,
  principal: BankData,
): string {
  const selected = hasCompleteBankInfo(specialized) ? specialized : principal;
  return formatBankInfo(selected);
}

function hasCompleteBankInfo(data: BankData | null): data is BankData {
  return Boolean(data?.bank?.trim() && data?.beneficiary?.trim());
}

function formatBankInfo(data: BankData): string {
  if (!data.bank || !data.beneficiary) return "";

  let info = `Banco: ${data.bank}\nBeneficiario: ${data.beneficiary}`;
  if (data.account && data.account.trim()) {
    info += `\nNo. Cuenta: ${data.account.trim()}`;
  }
  if (data.clabe && data.clabe.trim()) {
    info += `\nCLABE: ${data.clabe.trim()}`;
  }
  if (data.card && data.card.trim()) {
    info += `\nTarjeta: ${data.card.trim()}`;
  }
  return info;
}

function getBankTemplateValues(bankInfo: string) {
  const valueFor = (label: string) => {
    const line = bankInfo
      .split(/\r?\n/)
      .find((entry) => entry.startsWith(`${label}:`));
    return line?.slice(label.length + 1).trim() || "N/A";
  };

  return {
    bank_name: valueFor("Banco"),
    bank_beneficiary: valueFor("Beneficiario"),
    bank_account: valueFor("No. Cuenta"),
    bank_clabe: valueFor("CLABE"),
    bank_card: valueFor("Tarjeta"),
  };
}

function buildReservationNotification(
  template: string,
  sales: any[],
  bankInfo: string,
  timeLimit?: string,
  timeRemaining?: string,
  participationUrl?: string,
  includeParticipationInfo = true,
) {
  const firstSale = sales[0];
  const ticketList = formatRaffleTicketList(sales);
  const isSharedParticipation =
    includeParticipationInfo &&
    sales.some((sale) => sale.participationMode === "SHARED");
  const subtotal = sales.reduce(
    (sum, s) =>
      sum +
      getParticipationUnitPrice(
        s.raffle.ticketPrice.toString(),
        s.participationMode === "SHARED" ? "SHARED" : "FULL",
      ),
    0,
  );
  const discountTotal = parseFloat(firstSale.discountTotal?.toString() || "0");
  const totalAmount = Math.max(0, subtotal - discountTotal);

  const values: Record<string, string> = {
    customer_name: firstSale.customerName ?? "",
    ticket_list: ticketList,
    raffle_name: firstSale.raffle?.title ?? "",
    amount: totalAmount.toLocaleString("en-US", {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }),
    refund_amount: Number(firstSale.mpRefundedAmount || 0).toLocaleString(
      "en-US",
      {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      },
    ),
    refund_id: firstSale.mpRefundId || "",
    refunded_at: formatNotificationDate(firstSale.mpRefundedAt),
    customer_phone: firstSale.customerPhone ?? "",
    bank_info: bankInfo,
    ...getBankTemplateValues(bankInfo),
    time_raffle: timeLimit || "",
    time_remaining: timeRemaining || "",
    part_info: isSharedParticipation ? SHARED_PARTICIPATION_INFO : "",
    participation_url: participationUrl || "",
  };
  const renderedTemplate = isSharedParticipation
    ? template
    : omitOptionalRaffleParticipationInfo(template);
  return { message: renderTemplate(renderedTemplate, values), values };
}

function formatOpeningDate(value: Date): string {
  const formatted = new Intl.DateTimeFormat("es-MX", {
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZone: process.env.TZ || "America/Mexico_City",
  }).format(value);

  return formatted.charAt(0).toLocaleUpperCase("es-MX") + formatted.slice(1);
}

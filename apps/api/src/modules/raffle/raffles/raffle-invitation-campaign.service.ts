import { assertRaffleCampaignReady } from "../../../services/whatsapp/campaign-preflight";
import { customerPhoneIdentity } from "../../../utils/customer-phone";
import {
  Prisma,
  PrismaClient as RafflePrismaClient,
  RaffleResultCampaignStatus,
  RaffleResultRecipientStatus,
} from "@prisma/client-raffle";
import type { PrismaClient as StorePrismaClient } from "@prisma/client-store";
import { whatsappQueue } from "../../../queues/whatsapp.queue";
import type { AuditActor } from "../../../utils/admin-authorization";
import {
  raffleAudienceRulesSchema,
  type RaffleAudienceRules,
} from "../intelligence/raffle-audience.schema";
import { raffleAudienceService } from "../intelligence/raffle-audience.service";
import { deriveRaffleResultCampaignStatus } from "./raffle-result-communication.utils";
import { ensureRaffleWhatsappHeader } from "./raffle-whatsapp-media.service";
import {
  getActiveRaffleInvitationType,
  getRaffleInvitationTemplateType,
  type RaffleInvitationType,
} from "./raffle-invitation.types";
import { decryptRaffleAccessCode } from "./raffle-access-code-crypto";

const DEFAULT_AUDIENCE_NAME = "Participantes pagados";
const DEFAULT_AUDIENCE_RULES: RaffleAudienceRules = {
  minPaidParticipations: 1,
};
const AUTHORIZED_AUDIENCE_NAME = "Participantes autorizados";
const AUTHORIZED_AUDIENCE_RULES: RaffleAudienceRules = {};
export type RaffleInvitationAudiencePreset =
  | "PAID_PARTICIPANTS"
  | "AUTHORIZED_PARTICIPANTS";

const DEFAULT_INVITATION_TEMPLATES = {
  UPCOMING: `¡Hola, {{customer_name}}! 🎟️

La “{{raffle_name}}” abrirá pronto.

ℹ️ {{raffle_description}}

{{raffle_extra}}

📅 Apertura pública: {{opening_date}}
💰 Precio por boleto: \${{ticket_price}} MXN

🔎 Consulta los detalles y conoce los premios desde este enlace:

{{raffle_url}}`,
  OPEN: `¡Hola, {{customer_name}}! 🎟️

La “{{raffle_name}}” ya está abierta. ¡Te invitamos a participar!

ℹ️ {{raffle_description}}

{{raffle_extra}}

💰 Precio por boleto: \${{ticket_price}} MXN

🔎 Conoce los premios y selecciona tus boletos desde este enlace:

{{raffle_url}}`,
  EARLY_ACCESS: `¡Hola, {{customer_name}}! 🎟️

Tienes acceso anticipado a la “{{raffle_name}}”.

ℹ️ {{raffle_description}}

{{raffle_extra}}

📅 Apertura pública: {{opening_date}}
💰 Precio por boleto: \${{ticket_price}} MXN

🔑 Código de acceso anticipado: {{access_code}}

🔎 Abre la rifa desde este enlace, ingresa el código y selecciona tus boletos antes de la apertura pública:

{{raffle_url}}`,
} as const;

const INVITATION_TEMPLATE_KEYS = {
  UPCOMING: "whatsapp_global_raffle_invitation_upcoming",
  OPEN: "whatsapp_global_raffle_invitation_open",
  EARLY_ACCESS: "whatsapp_global_raffle_early_access",
} as const;

const storefrontRaffleUrl = (raffleId: number) => {
  const baseUrl = (
    process.env.STOREFRONT_HTTPS_URL ||
    process.env.STOREFRONT_URL ||
    "http://localhost:3000"
  ).replace(/\/+$/, "");
  return `${baseUrl}/raffles/${raffleId}`;
};

const formatOpeningDate = (value: Date | null) =>
  value
    ? value.toLocaleString("es-MX", {
        timeZone: "America/Mexico_City",
        weekday: "long",
        day: "numeric",
        month: "long",
        year: "numeric",
        hour: "numeric",
        minute: "2-digit",
      })
    : "Disponible ahora";

const formatPrice = (value: unknown) =>
  Number(value || 0).toLocaleString("es-MX", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });

const buildInvitationDescription = (
  shortDescription: string | null | undefined,
) => shortDescription?.trim() || "";

const buildInvitationExtra = (additionalInfo: string | null | undefined) =>
  additionalInfo?.trim() ? `📌 ${additionalInfo.trim()}` : "";

async function resolveAudience(
  rafflePrisma: RafflePrismaClient,
  audienceId?: string | null,
  audiencePreset: RaffleInvitationAudiencePreset = "PAID_PARTICIPANTS",
) {
  if (!audienceId) {
    if (audiencePreset === "AUTHORIZED_PARTICIPANTS") {
      return {
        id: null,
        name: AUTHORIZED_AUDIENCE_NAME,
        rules: AUTHORIZED_AUDIENCE_RULES,
      };
    }
    return {
      id: null,
      name: DEFAULT_AUDIENCE_NAME,
      rules: DEFAULT_AUDIENCE_RULES,
    };
  }
  const audience = await rafflePrisma.raffleAudience.findUnique({
    where: { id: audienceId },
  });
  if (!audience || !audience.active)
    throw new Error("RAFFLE_AUDIENCE_NOT_FOUND");
  return {
    id: audience.id,
    name: audience.name,
    rules: raffleAudienceRulesSchema.parse(audience.rules),
  };
}

async function resolveTemplate(
  storePrisma: StorePrismaClient,
  invitationType: Exclude<RaffleInvitationType, "LEGACY">,
) {
  const key = INVITATION_TEMPLATE_KEYS[invitationType];
  const settings = await storePrisma.setting.findMany({
    where: { key: { in: [key, `${key}_simplified`] } },
    select: { key: true, value: true },
  });
  const byKey = new Map(
    settings.map((setting) => [setting.key, setting.value]),
  );
  const template =
    byKey.get(key)?.trim() || DEFAULT_INVITATION_TEMPLATES[invitationType];
  if (!template) throw new Error("RAFFLE_INVITATION_TEMPLATE_MISSING");
  return {
    template,
    activeTemplate: byKey.get(`${key}_simplified`)?.trim() || template,
  };
}

export async function refreshRaffleInvitationCampaign(
  rafflePrisma: RafflePrismaClient,
  campaignId: string,
) {
  const grouped = await rafflePrisma.raffleInvitationRecipient.groupBy({
    by: ["status"],
    where: { campaignId },
    _count: { _all: true },
  });
  const count = (status: RaffleResultRecipientStatus) =>
    grouped.find((group) => group.status === status)?._count._all || 0;
  const sentCount = count(RaffleResultRecipientStatus.SENT);
  const failedCount = count(RaffleResultRecipientStatus.FAILED);
  const processingCount =
    count(RaffleResultRecipientStatus.PENDING) +
    count(RaffleResultRecipientStatus.PROCESSING);
  return rafflePrisma.raffleInvitationCampaign.update({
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
      completedAt: processingCount === 0 ? new Date() : null,
    },
  });
}

async function enqueueRecipients(
  rafflePrisma: RafflePrismaClient,
  recipientIds: string[],
) {
  for (const recipientId of recipientIds) {
    const recipient = await rafflePrisma.raffleInvitationRecipient.findUnique({
      where: { id: recipientId },
      select: { id: true, phone: true, attempts: true },
    });
    if (!recipient) continue;
    await whatsappQueue.add(
      "raffle-invitation",
      {
        kind: "raffle-invitation",
        campaignRecipientId: recipient.id,
        recipientPhone: recipient.phone,
      },
      { jobId: `raffle-invitation-${recipient.id}-${recipient.attempts + 1}`, priority: 2 },
    );
  }
}

async function campaignView(
  rafflePrisma: RafflePrismaClient,
  storePrisma: StorePrismaClient,
  campaignId: string,
) {
  const campaign = await rafflePrisma.raffleInvitationCampaign.findUnique({
    where: { id: campaignId },
    include: { recipients: { orderBy: { customerName: "asc" } } },
  });
  if (!campaign) return null;
  const { accessCodeEncrypted: _accessCodeEncrypted, ...campaignWithoutSecret } =
    campaign;
  const logIds = campaign.recipients
    .map((recipient) => recipient.messageLogId)
    .filter((id): id is number => id !== null);
  const logs = logIds.length
    ? await storePrisma.whatsappMessageLog.findMany({
        where: { id: { in: logIds } },
      })
    : [];
  const byId = new Map(logs.map((log) => [log.id, log]));
  let changed = false;
  for (const recipient of campaign.recipients) {
    if (!recipient.messageLogId) continue;
    const log = byId.get(recipient.messageLogId);
    if (!log) continue;
    const providerState = String(
      log.providerStatus || log.status,
    ).toLowerCase();
    const nextStatus = ["sent", "delivered", "read", "server_ack"].includes(
      providerState,
    )
      ? RaffleResultRecipientStatus.SENT
      : providerState === "failed"
        ? RaffleResultRecipientStatus.FAILED
        : null;
    if (nextStatus && nextStatus !== recipient.status) {
      await rafflePrisma.raffleInvitationRecipient.update({
        where: { id: recipient.id },
        data: {
          status: nextStatus,
          sentAt:
            nextStatus === RaffleResultRecipientStatus.SENT
              ? recipient.sentAt || new Date()
              : recipient.sentAt,
          lastError:
            nextStatus === RaffleResultRecipientStatus.FAILED
              ? log.errorMessage || "El proveedor no entregó la invitación."
              : null,
        },
      });
      recipient.status = nextStatus;
      changed = true;
    }
  }
  if (changed) {
    await refreshRaffleInvitationCampaign(rafflePrisma, campaign.id);
    return campaignView(rafflePrisma, storePrisma, campaign.id);
  }
  return {
    ...campaignWithoutSecret,
    recipients: campaign.recipients.map((recipient) => ({
      ...recipient,
      messageLog: recipient.messageLogId
        ? byId.get(recipient.messageLogId) || null
        : null,
    })),
  };
}

export const raffleInvitationCampaignService = {
  async buildTestMessage(
    rafflePrisma: RafflePrismaClient,
    storePrisma: StorePrismaClient,
    raffleId: number,
    displayName: string,
  ) {
    const raffle = await rafflePrisma.raffle.findUnique({
      where: { id: raffleId },
      select: {
        id: true,
        title: true,
        shortDescription: true,
        additionalInfo: true,
        ticketPrice: true,
        status: true,
        published: true,
        participationStartsAt: true,
        participationEndsAt: true,
        earlyAccessEnabled: true,
        earlyAccessCodeHash: true,
        earlyAccessCodeEncrypted: true,
        image: true,
        imageType: true,
        imagePoster: true,
        whatsappHeaderUrl: true,
      },
    });
    if (!raffle) throw new Error("RAFFLE_NOT_FOUND");
    const invitationType = getActiveRaffleInvitationType(raffle);
    if (!invitationType) throw new Error("RAFFLE_INVITATION_UNAVAILABLE");
    if (
      invitationType === "EARLY_ACCESS" &&
      (!raffle.earlyAccessEnabled || !raffle.earlyAccessCodeHash)
    ) {
      throw new Error("RAFFLE_EARLY_ACCESS_NOT_CONFIGURED");
    }
    const templateData = await resolveTemplate(storePrisma, invitationType);
    if (
      /{{raffle_description}}/i.test(templateData.activeTemplate) &&
      !raffle.shortDescription?.trim()
    ) {
      throw new Error("RAFFLE_INVITATION_DESCRIPTION_MISSING");
    }
    if (
      invitationType === "EARLY_ACCESS" &&
      !raffle.earlyAccessCodeEncrypted
    ) {
      throw new Error("RAFFLE_EARLY_ACCESS_CODE_REENTRY_REQUIRED");
    }
    if (
      invitationType === "EARLY_ACCESS" &&
      (!/{{access_code}}/i.test(templateData.template) ||
        !/{{access_code}}/i.test(templateData.activeTemplate))
    ) {
      throw new Error("RAFFLE_EARLY_ACCESS_TEMPLATE_CODE_VARIABLE_MISSING");
    }

    const coverSource =
      raffle.imageType === "VIDEO"
        ? raffle.imagePoster || raffle.image
        : raffle.image;
    let mediaHeaderUrl = raffle.whatsappHeaderUrl;
    if (!mediaHeaderUrl) {
      try {
        mediaHeaderUrl = await ensureRaffleWhatsappHeader(
          raffleId,
          coverSource,
        );
        if (mediaHeaderUrl) {
          await rafflePrisma.raffle.update({
            where: { id: raffleId },
            data: { whatsappHeaderUrl: mediaHeaderUrl },
          });
        }
      } catch (error) {
        console.warn(
          `No se pudo preparar la portada de WhatsApp para la rifa ${raffleId}:`,
          error,
        );
      }
    }
    const earlyAccessCode =
      invitationType === "EARLY_ACCESS"
        ? decryptRaffleAccessCode(raffle.earlyAccessCodeEncrypted!, raffleId)
        : undefined;
    const communicationType = getRaffleInvitationTemplateType(invitationType);
    return {
      communicationType,
      templateName: communicationType.toLowerCase(),
      sourceContent: templateData.template,
      principalSourceContent: templateData.template,
      mediaHeaderUrl: mediaHeaderUrl || undefined,
      requiresMarketingConsent: true,
      values: {
        customer_name: displayName,
        raffle_name: raffle.title,
        raffle_description: buildInvitationDescription(raffle.shortDescription),
        raffle_extra: buildInvitationExtra(raffle.additionalInfo),
        opening_date: formatOpeningDate(raffle.participationStartsAt),
        ticket_price: formatPrice(raffle.ticketPrice),
        raffle_url: storefrontRaffleUrl(raffleId),
        ...(earlyAccessCode ? { access_code: earlyAccessCode } : {}),
      },
    };
  },

  async getOverview(
    rafflePrisma: RafflePrismaClient,
    storePrisma: StorePrismaClient,
    raffleId: number,
    audienceId?: string | null,
    frequencyWindowDays = 0,
    audiencePreset: RaffleInvitationAudiencePreset = "PAID_PARTICIPANTS",
  ) {
    const raffle = await rafflePrisma.raffle.findUnique({
      where: { id: raffleId },
    });
    if (!raffle) return null;
    const invitationType = getActiveRaffleInvitationType(raffle);
    const audience = await resolveAudience(
      rafflePrisma,
      null,
      "AUTHORIZED_PARTICIPANTS",
    );
    const selection = await raffleAudienceService.selectEligible(
      rafflePrisma,
      storePrisma,
      {
        rules: audience.rules,
        targetRaffleId: raffleId,
        frequencyWindowDays,
        excludeTargetRaffleParticipants: true,
      },
    );
    if (invitationType) {
      const previousRecipients =
        await rafflePrisma.raffleInvitationRecipient.findMany({
          where: { campaign: { raffleId } },
          select: { phone: true },
        });
      const previouslyTargeted = new Set(
        previousRecipients.map(({ phone }) => customerPhoneIdentity(phone)),
      );
      selection.eligible = selection.eligible.filter(
        (profile) => !previouslyTargeted.has(customerPhoneIdentity(profile.phone)),
      );
    }
    selection.summary.eligible = selection.eligible.length;
    selection.sample = selection.eligible.slice(0, selection.sample.length);
    const campaigns = await rafflePrisma.raffleInvitationCampaign.findMany({
      where: { raffleId },
      orderBy: { createdAt: "desc" },
      take: 10,
      select: { id: true },
    });
    return {
      raffleId,
      invitationType,
      audience,
      preview: { summary: selection.summary, sample: selection.sample },
      campaigns: (
        await Promise.all(
          campaigns.map((campaign) =>
            campaignView(rafflePrisma, storePrisma, campaign.id),
          ),
        )
      ).filter(Boolean),
    };
  },

  async createCampaign(
    rafflePrisma: RafflePrismaClient,
    storePrisma: StorePrismaClient,
    raffleId: number,
    input: {
      audienceId?: string | null;
      frequencyWindowDays: number;
      audiencePreset?: RaffleInvitationAudiencePreset;
    },
    actor: AuditActor,
  ) {
    const [raffle, audience] = await Promise.all([
      rafflePrisma.raffle.findUnique({ where: { id: raffleId } }),
      resolveAudience(rafflePrisma, null, "AUTHORIZED_PARTICIPANTS"),
    ]);
    if (!raffle) throw new Error("RAFFLE_NOT_FOUND");
    const invitationType = getActiveRaffleInvitationType(raffle);
    if (!invitationType) throw new Error("RAFFLE_INVITATION_UNAVAILABLE");
    if (
      invitationType === "EARLY_ACCESS" &&
      (!raffle.earlyAccessEnabled || !raffle.earlyAccessCodeHash)
    ) {
      throw new Error("RAFFLE_EARLY_ACCESS_NOT_CONFIGURED");
    }
    const templateData = await resolveTemplate(storePrisma, invitationType);
    const template = templateData.template;
    if (
      /{{raffle_description}}/i.test(templateData.activeTemplate) &&
      !raffle.shortDescription?.trim()
    ) {
      throw new Error("RAFFLE_INVITATION_DESCRIPTION_MISSING");
    }
    if (
      invitationType === "EARLY_ACCESS" &&
      !raffle.earlyAccessCodeEncrypted
    ) {
      throw new Error("RAFFLE_EARLY_ACCESS_CODE_REENTRY_REQUIRED");
    }
    if (
      invitationType === "EARLY_ACCESS" &&
      (!/{{access_code}}/i.test(templateData.template) ||
        !/{{access_code}}/i.test(templateData.activeTemplate))
    ) {
      throw new Error("RAFFLE_EARLY_ACCESS_TEMPLATE_CODE_VARIABLE_MISSING");
    }
    const selection = await raffleAudienceService.selectEligible(
      rafflePrisma,
      storePrisma,
      {
        rules: audience.rules,
        targetRaffleId: raffleId,
        frequencyWindowDays: input.frequencyWindowDays,
        excludeTargetRaffleParticipants: true,
      },
    );
    const openingDate = formatOpeningDate(raffle.participationStartsAt);
    const ticketPrice = formatPrice(raffle.ticketPrice);
    const coverSource =
      raffle.imageType === "VIDEO"
        ? raffle.imagePoster || raffle.image
        : raffle.image;
    let mediaHeaderUrl = raffle.whatsappHeaderUrl;
    if (!mediaHeaderUrl) {
      try {
        mediaHeaderUrl = await ensureRaffleWhatsappHeader(
          raffleId,
          coverSource,
        );
        if (mediaHeaderUrl) {
          await rafflePrisma.raffle.update({
            where: { id: raffleId },
            data: { whatsappHeaderUrl: mediaHeaderUrl },
          });
        }
      } catch (error) {
        console.warn(
          `No se pudo preparar la portada de WhatsApp para la rifa ${raffleId}:`,
          error,
        );
      }
    }
    const invitationValues = {
        raffle_name: raffle.title,
        raffle_description: buildInvitationDescription(raffle.shortDescription),
        raffle_extra: buildInvitationExtra(raffle.additionalInfo),
        opening_date: openingDate,
        ticket_price: ticketPrice,
        raffle_url: storefrontRaffleUrl(raffleId),
        media_header_url: mediaHeaderUrl || "",
    };
    await assertRaffleCampaignReady(getRaffleInvitationTemplateType(invitationType), {
      sourceContent: template,
      mediaHeaderUrl: mediaHeaderUrl || undefined,
      values: {
        ...invitationValues,
        customer_name: selection.eligible[0]?.displayName || "",
        ...(invitationType === "EARLY_ACCESS"
          ? { access_code: decryptRaffleAccessCode(raffle.earlyAccessCodeEncrypted!, raffleId) }
          : {}),
      },
    });
    const campaign = await rafflePrisma.$transaction(async (tx) => {
      // Serialize invitations for this raffle across variants and API processes.
      await tx.$queryRaw`SELECT id FROM raffles WHERE id = ${raffleId} FOR UPDATE`;
      const previousRecipients = await tx.raffleInvitationRecipient.findMany({
        where: { campaign: { raffleId } },
        select: { phone: true },
      });
      const alreadyInvited = new Set(previousRecipients.map(({ phone }) => customerPhoneIdentity(phone)));
      const eligible = selection.eligible.filter(({phone}) => !alreadyInvited.has(customerPhoneIdentity(phone)));
      const created = await tx.raffleInvitationCampaign.create({
        data: {
          raffleId,
          invitationType,
          accessCodeEncrypted:
            invitationType === "EARLY_ACCESS"
              ? raffle.earlyAccessCodeEncrypted
              : null,
          audienceId: audience.id,
          audienceName: audience.name,
          audienceRules: audience.rules as Prisma.InputJsonValue,
          frequencyWindowDays: input.frequencyWindowDays,
          status:
            eligible.length > 0
              ? RaffleResultCampaignStatus.QUEUED
              : RaffleResultCampaignStatus.EMPTY,
          templateContent: template,
          principalTemplateContent: template,
          totalRecipients: eligible.length,
          initiatedByUserId: actor.userId ?? null,
          initiatedByName: actor.name,
          initiatedByRole: actor.role ?? null,
          completedAt: eligible.length ? null : new Date(),
        },
      });
      if (eligible.length) {
        await tx.raffleInvitationRecipient.createMany({
          data: eligible.map((profile) => {
            return {
              campaignId: created.id,
              phone: profile.phone,
              customerName: profile.displayName,
              payload: {
                customer_name: profile.displayName,
                ...invitationValues,
              } as Prisma.InputJsonValue,
            };
          }),
        });
      }
      return created;
    });
    const recipients = await rafflePrisma.raffleInvitationRecipient.findMany({
      where: { campaignId: campaign.id },
      select: { id: true },
    });
    await enqueueRecipients(
      rafflePrisma,
      recipients.map(({ id }) => id),
    );
    return campaignView(rafflePrisma, storePrisma, campaign.id);
  },

  async retryFailed(
    rafflePrisma: RafflePrismaClient,
    storePrisma: StorePrismaClient,
    raffleId: number,
    campaignId: string,
  ) {
    const campaign = await rafflePrisma.raffleInvitationCampaign.findFirst({
      where: { id: campaignId, raffleId },
      include: { recipients: true },
    });
    if (!campaign) throw new Error("RAFFLE_INVITATION_CAMPAIGN_NOT_FOUND");
    const retryable = campaign.recipients.filter(
      (recipient) => recipient.status === RaffleResultRecipientStatus.FAILED,
    );
    if (!retryable.length) throw new Error("NO_RETRYABLE_RECIPIENTS");
    await assertRaffleCampaignReady(getRaffleInvitationTemplateType(campaign.invitationType));
    await rafflePrisma.raffleInvitationRecipient.updateMany({
      where: { id: { in: retryable.map(({ id }) => id) } },
      data: { status: RaffleResultRecipientStatus.PENDING, lastError: null },
    });
    await enqueueRecipients(
      rafflePrisma,
      retryable.map(({ id }) => id),
    );
    await refreshRaffleInvitationCampaign(rafflePrisma, campaign.id);
    return campaignView(rafflePrisma, storePrisma, campaign.id);
  },
};

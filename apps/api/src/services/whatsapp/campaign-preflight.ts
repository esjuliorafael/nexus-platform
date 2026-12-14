import { storePrisma } from "@nexus/db/store";
import { customerPhoneCandidates } from "../../utils/customer-phone";
import {
  getKapsoConfigForChannel,
  isKapsoDeliveryEnabled,
} from "../kapso/kapso.config";
import {
  channelSettingKeys,
  resolveWhatsappChannels,
} from "./channel-settings";
import { getBusinessProviderPriority } from "./whatsapp-business-delivery.service";
import {
  getActiveCloudTemplateVariant,
  getApprovedCloudTemplate,
  getCloudTemplateOwnerKey,
  resolveCloudTemplateOwner,
  isRichInvitation,
  type CloudTemplateType,
  type CloudTemplateOwner,
} from "./whatsapp-cloud-template.service";

export class CampaignBlocked extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    Object.setPrototypeOf(this, new.target.prototype);
    this.name = "CampaignBlocked";
  }
}

export async function canReceiveRafflePromotion(
  phone: string,
  compensation = false,
) {
  const preferences = await storePrisma.whatsappMarketingPreference.findMany({
    where: { phone: { in: customerPhoneCandidates(phone) } },
    select: { status: true },
  });
  if (preferences.some((p) => p.status === "OPTED_OUT")) return false;
  return compensation || preferences.some((p) => p.status === "GRANTED");
}

type Sample = {
  sourceContent: string;
  values: Record<string, string>;
  mediaHeaderUrl?: string;
};

// Read the active mapping, never an approved draft. No remote sync or sends.
async function checkCloud(
  owner: CloudTemplateOwner,
  type: CloudTemplateType,
  sample?: Sample,
) {
  const scope = "RAFFLES";
  const variant = await getActiveCloudTemplateVariant({
    scope,
    type,
    provider: "CLOUD",
    owner,
  });
  const mapping = await storePrisma.whatsappCloudTemplate.findUnique({
    where: {
      ownerKey_scope_type_variant: {
        ownerKey: getCloudTemplateOwnerKey(owner),
        scope,
        type,
        variant,
      },
    },
    select: { status: true },
  });
  if (!mapping)
    return new CampaignBlocked(
      "CLOUD_TEMPLATE_INACTIVE",
      "No hay una plantilla Cloud activa para esta comunicación. Revisa la versión seleccionada y activa la plantilla aprobada en Plantillas principales.",
    );
  if (mapping.status !== "APPROVED")
    return new CampaignBlocked(
      "CLOUD_TEMPLATE_NOT_APPROVED",
      "La plantilla Cloud activa no está aprobada. Revisa su estado en Plantillas principales.",
    );
  if (sample && isRichInvitation(type) && !sample.mediaHeaderUrl?.trim())
    return new CampaignBlocked(
      "CLOUD_HEADER_MISSING",
      "No se pudo preparar la portada para WhatsApp. Revisa la imagen de la rifa antes de enviar.",
    );
  if (
    sample &&
    !(await getApprovedCloudTemplate({
      owner,
      scope,
      type,
      variant,
      ...sample,
    }))
  )
    return new CampaignBlocked(
      "CLOUD_TEMPLATE_PARAMETERS",
      "Los datos de la rifa no corresponden a las variables de la plantilla Cloud activa. Revisa la plantilla antes de enviar.",
    );
  return null;
}

export async function assertRaffleCampaignReady(
  type: CloudTemplateType,
  sample?: Sample,
) {
  const [settings, channels] = await Promise.all([
    storePrisma.setting.findMany({
      where: { key: { in: channelSettingKeys } },
    }),
    storePrisma.whatsappChannel.findMany({ where: { active: true } }),
  ]);
  const {
    principalWhatsapp: principal,
    resolvedWhatsappChannels,
    kapsoEnabled,
  } = await resolveWhatsappChannels(settings, channels);
  const preferredChannel = resolvedWhatsappChannels.find(
    (c) => c.purpose.toUpperCase() === "RAFFLES",
  );
  const priority = getBusinessProviderPriority({
    preferredChannel,
    principal,
    type,
    kapsoEnabled,
  });
  let failure: CampaignBlocked | undefined;
  for (const provider of priority) {
    if (provider === "EVOLUTION") {
      if (
        principal.evolution ||
        (preferredChannel?.deliveryStrategy !== "KAPSO_PREFERRED" &&
          preferredChannel?.instanceName &&
          preferredChannel.evolutionUrl &&
          preferredChannel.evolutionKey)
      )
        return;
      continue;
    }
    if (!isKapsoDeliveryEnabled()) {
      failure = new CampaignBlocked(
        "KAPSO_DISABLED",
        "El envío por Kapso está deshabilitado en el servidor.",
      );
      continue;
    }
    const checked = new Set<string>();
    for (const channel of [preferredChannel, principal]) {
      const phoneNumberId = channel?.kapsoPhoneNumberId;
      const businessAccountId = channel?.kapsoBusinessAccountId;
      if (
        !channel ||
        !phoneNumberId ||
        !businessAccountId ||
        !getKapsoConfigForChannel({ phoneNumberId, businessAccountId })
      )
        continue;
      const owner: CloudTemplateOwner =
        "id" in channel
          ? resolveCloudTemplateOwner({
              channelOwner: {
                kind: "channel",
                channelId: channel.id,
                purpose: channel.purpose,
              },
              channelBusinessAccountId: businessAccountId,
              principalBusinessAccountId: principal.kapsoBusinessAccountId,
            })
          : { kind: "principal" };
      const key = getCloudTemplateOwnerKey(owner);
      if (checked.has(key)) continue;
      checked.add(key);
      const error = await checkCloud(owner, type, sample);
      if (!error) return;
      failure = error;
    }
  }
  throw (
    failure ??
    new CampaignBlocked(
      "WHATSAPP_ROUTE_UNAVAILABLE",
      "No hay una ruta de WhatsApp configurada para este envío. Revisa el canal de Rifas y el Canal Principal.",
    )
  );
}

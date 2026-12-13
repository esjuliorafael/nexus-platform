import { storePrisma } from "@nexus/db/store";
import { getWhatsappPolicyEntry } from "./communication-policy";
import type { ChannelConfig } from "../evolution/channel.resolver";
import type { EvolutionInstance } from "../evolution/evolution.types";
import {
  isRecoverableWhatsappConnectionError,
  sendWhatsappWithFailover,
} from "../evolution/whatsapp-delivery.service";
import {
  getKapsoConfigForChannel,
  isKapsoDeliveryEnabled,
} from "../kapso/kapso.config";
import {
  getApprovedCloudTemplate,
  getActiveCloudTemplateVariant,
  getCanonicalCloudTemplateSettingKey,
  getCloudTemplateSimplifiedDefaultContent,
  resolveCloudTemplateOwner,
  omitOptionalRaffleInvitationAdditionalInfo,
  omitOptionalRaffleParticipationInfo,
  omitOptionalOrderItemDue,
  type CloudTemplateScope,
  type CloudTemplateOwner,
  type CloudTemplateType,
  type CloudTemplateVariant,
} from "./whatsapp-cloud-template.service";
import {
  getWhatsappDeliveryPolicy,
  resolveWhatsappProviderPriority,
} from "./whatsapp-delivery-policy";
import type { WhatsappProviderKind } from "./whatsapp-provider.types";
import type { StoreReservationNotice } from "../../modules/store/orders/store-payment-instructions-policy";
import { sendWhatsappAndLog } from "./whatsapp-send.service";
import { whatsappCustomerServiceWindowService } from "./whatsapp-customer-service-window.service";
import {
  getMetaRateMxn,
  getMetaRecipientMarket,
  META_RATE_CARD_VERSION,
} from "./whatsapp-meta-pricing.service";

export type PrincipalWhatsappConfig = {
  provider: "EVOLUTION" | "KAPSO";
  evolution: EvolutionInstance | null;
  kapsoPhoneNumberId: string;
  kapsoBusinessAccountId: string;
  deliveryStrategy: import("./whatsapp-delivery-policy").WhatsappDeliveryStrategy;
};

export type SendBusinessWhatsappParams = {
  preferredChannel?: ChannelConfig | null;
  principal: PrincipalWhatsappConfig;
  scope: CloudTemplateScope;
  type: CloudTemplateType;
  sourceContent: string;
  legacySourceContent?: string;
  renderedText: string;
  principalSourceContent?: string;
  principalLegacySourceContent?: string;
  principalRenderedText?: string;
  values: Record<string, string>;
  mediaHeaderUrl?: string;
  recipientPhone: string;
  templateName: string;
  orderId?: string;
  ticketSaleId?: number;
  jobId?: string;
  attempt?: number;
  forceProvider?: WhatsappProviderKind;
  kapsoEnabled?: boolean;
  requiredCloudVariant?: CloudTemplateVariant;
  storeReservationNotice?: StoreReservationNotice;
};

const renderBusinessTemplate = (
  content: string,
  values: Record<string, string>,
) => content.replace(/\{\{([a-z][a-z0-9_]*)\}\}/g, (_, key) => values[key] ?? "");

function isSafeKapsoFallbackError(error: any) {
  const statusCode = Number(error?.statusCode || 0);
  return (
    statusCode >= 400 &&
    statusCode < 500 &&
    statusCode !== 409 &&
    statusCode !== 429
  );
}

function isStaticUrlButtonParameterError(error: any) {
  const details = String(
    error?.responseBody?.error?.error_data?.details || error?.message || "",
  ).toLowerCase();
  return details.includes("button") && details.includes("does not require parameters");
}

async function resolveActiveTemplateContent(
  delivery: SendBusinessWhatsappParams,
  provider: "EVOLUTION" | "CLOUD",
  owner?: CloudTemplateOwner,
) {
  const variant = await getActiveCloudTemplateVariant({
    scope: delivery.scope,
    type: delivery.type,
    provider,
    owner,
  });
  if (variant === "LEGACY") {
    return {
      variant: "LEGACY" as const,
      content: delivery.legacySourceContent || delivery.sourceContent,
      renderedText: delivery.renderedText,
    };
  }

  const baseKey = getCanonicalCloudTemplateSettingKey(
    delivery.scope,
    delivery.type,
  );
  if (!baseKey) {
    return {
      variant: "LEGACY" as const,
      content: delivery.legacySourceContent || delivery.sourceContent,
      renderedText: delivery.renderedText,
    };
  }
  const simplified = await storePrisma.setting.findUnique({
    where: { key: `${baseKey}_simplified` },
    select: { value: true },
  });
  const simplifiedContent =
    simplified?.value?.trim() ||
    getCloudTemplateSimplifiedDefaultContent(delivery.scope, delivery.type);
  if (!simplifiedContent) {
    return {
      variant: "LEGACY" as const,
      content: delivery.legacySourceContent || delivery.sourceContent,
      renderedText: delivery.renderedText,
    };
  }
  const contentWithoutDue =
    delivery.type === "ORDER_ITEM_CHANGED" &&
    !String(delivery.values.due || "").trim()
      ? omitOptionalOrderItemDue(simplifiedContent)
      : simplifiedContent;
  const contentWithoutRaffleExtra =
    [
      "RAFFLE_INVITATION",
      "RAFFLE_INVITATION_UPCOMING",
      "RAFFLE_INVITATION_OPEN",
      "RAFFLE_EARLY_ACCESS",
    ].includes(delivery.type) &&
    !String(delivery.values.raffle_extra || "").trim()
      ? omitOptionalRaffleInvitationAdditionalInfo(contentWithoutDue)
      : contentWithoutDue;
  const content =
    delivery.scope === "RAFFLES" &&
    !String(delivery.values.part_info || "").trim()
      ? omitOptionalRaffleParticipationInfo(contentWithoutRaffleExtra)
      : contentWithoutRaffleExtra;
  return {
    variant: variant === "SIMPLIFIED_TICKET" ? variant : ("SIMPLIFIED" as const),
    content,
    renderedText: renderBusinessTemplate(content, delivery.values),
  };
}

export function getBusinessProviderPriority(params: Pick<SendBusinessWhatsappParams,
  "preferredChannel" | "principal" | "type" | "kapsoEnabled" | "forceProvider" | "requiredCloudVariant"
>) {
  if (params.requiredCloudVariant) return ["KAPSO"] as const;
  const priority = resolveWhatsappProviderPriority({
    type: params.type,
    forceProvider: params.forceProvider,
    kapsoEnabled: params.kapsoEnabled,
    deliveryStrategy:
      params.preferredChannel?.deliveryStrategy ||
      params.principal.deliveryStrategy,
  });
  if (params.forceProvider || getWhatsappPolicyEntry(params.type).rule.category !== "PROMOTIONAL") return priority;
  // A campaign may fall back to Principal, but not to a different provider.
  const hasCloudRoute = [params.preferredChannel, params.principal].some(
    channel => channel && (channel.provider === "KAPSO" ||
      channel.deliveryStrategy === "KAPSO_PREFERRED" ||
      channel.kapsoPhoneNumberId || channel.kapsoBusinessAccountId),
  );
  return priority[0] === "KAPSO" && hasCloudRoute
    ? ["KAPSO"] as const
    : ["EVOLUTION"] as const;
}

function getPolicyRouting(params: SendBusinessWhatsappParams) {
  const policy = getWhatsappDeliveryPolicy(params.type);
  return {
    policyClass: policy.classification,
    providerPriority: getBusinessProviderPriority(params),
    storeReservationNotice: params.storeReservationNotice,
  };
}

async function sendKapso(params: {
  owner:
    | { kind: "principal" }
    | { kind: "channel"; channelId: number; purpose: string };
  phoneNumberId: string;
  businessAccountId: string;
  delivery: SendBusinessWhatsappParams;
  route: "DIRECT" | "PRINCIPAL_FALLBACK";
  fallbackReason?: string;
}) {
  if (!isKapsoDeliveryEnabled() || params.delivery.kapsoEnabled === false) {
    return false;
  }
  const config = getKapsoConfigForChannel({
    phoneNumberId: params.phoneNumberId,
    businessAccountId: params.businessAccountId,
  });
  if (!config) return false;

  const ownerConfig = {
    owner: params.owner,
    config,
    scope: params.delivery.scope,
    type: params.delivery.type,
    mediaHeaderUrl: params.delivery.mediaHeaderUrl,
  } as const;
  const activeContent = await resolveActiveTemplateContent(
    params.delivery,
    "CLOUD",
    params.owner,
  );
  if (
    params.delivery.requiredCloudVariant &&
    activeContent.variant !== params.delivery.requiredCloudVariant
  ) {
    return false;
  }
  let approvedTemplate = await getApprovedCloudTemplate({
    ...ownerConfig,
    values: params.delivery.values,
    sourceContent: activeContent.content,
    variant: activeContent.variant,
  });
  let renderedText = activeContent.renderedText;
  if (
    !approvedTemplate &&
    activeContent.variant === "SIMPLIFIED_TICKET"
  ) {
    approvedTemplate = await getApprovedCloudTemplate({
      ...ownerConfig,
      mediaHeaderUrl: undefined,
      values: params.delivery.values,
      sourceContent: activeContent.content,
      variant: "SIMPLIFIED",
    });
  }
  if (
    !approvedTemplate &&
    activeContent.variant !== "LEGACY" &&
    getWhatsappPolicyEntry(params.delivery.type).rule.category !== "PROMOTIONAL" &&
    !params.delivery.requiredCloudVariant
  ) {
    const legacyContent =
      params.delivery.legacySourceContent || params.delivery.sourceContent;
    approvedTemplate = await getApprovedCloudTemplate({
      ...ownerConfig,
      values: params.delivery.values,
      sourceContent: legacyContent,
      variant: "LEGACY",
    });
    renderedText = params.delivery.renderedText;
  }
  if (!approvedTemplate) return false;
  const isMarketing = approvedTemplate.category === "MARKETING";
  const market = getMetaRecipientMarket(params.delivery.recipientPhone);
  const rateMxn = getMetaRateMxn(market, approvedTemplate.category);
  const hasCustomerServiceWindow =
    !isMarketing &&
    (await whatsappCustomerServiceWindowService.hasActiveKapsoWindow({
      recipientPhone: params.delivery.recipientPhone,
      phoneNumberId: params.phoneNumberId,
    }));

  const routing = {
    route: params.route,
    preferredInstanceName: params.delivery.preferredChannel?.name,
    fallbackReason: params.fallbackReason,
    ...getPolicyRouting(params.delivery),
    fallbackFromProvider:
      getBusinessProviderPriority(params.delivery)[0] === "EVOLUTION"
        ? "EVOLUTION"
        : undefined,
    metaBilling: {
      category: approvedTemplate.category,
      market,
      rateMxn,
      estimatedChargeMxn: hasCustomerServiceWindow ? 0 : rateMxn,
      rateCardVersion: META_RATE_CARD_VERSION,
      status: hasCustomerServiceWindow
        ? "EXEMPT_CUSTOMER_SERVICE_WINDOW"
        : rateMxn === null
          ? "REFERENCE_RATE_UNAVAILABLE"
          : "ESTIMATED_BILLABLE",
    },
  } as const;
  const message = {
    text: renderedText,
    cloudTemplate: approvedTemplate.message,
  };
  try {
    await sendWhatsappAndLog({
      transport: { provider: "KAPSO", config },
      recipientPhone: params.delivery.recipientPhone,
      message,
      templateName: params.delivery.templateName,
      orderId: params.delivery.orderId,
      ticketSaleId: params.delivery.ticketSaleId,
      jobId: params.delivery.jobId,
      attempt: params.delivery.attempt,
      routing,
    });
  } catch (error) {
    if (
      isSafeKapsoFallbackError(error) &&
      !isStaticUrlButtonParameterError(error) &&
      activeContent.variant === "SIMPLIFIED_TICKET"
    ) {
      const fallbackTemplate = await getApprovedCloudTemplate({
        ...ownerConfig,
        mediaHeaderUrl: undefined,
        values: params.delivery.values,
        sourceContent: activeContent.content,
        variant: "SIMPLIFIED",
      });
      if (fallbackTemplate) {
        await sendWhatsappAndLog({
          transport: { provider: "KAPSO", config },
          recipientPhone: params.delivery.recipientPhone,
          message: {
            text: activeContent.renderedText,
            cloudTemplate: fallbackTemplate.message,
          },
          templateName: params.delivery.templateName,
          orderId: params.delivery.orderId,
          ticketSaleId: params.delivery.ticketSaleId,
          jobId: params.delivery.jobId,
          attempt: params.delivery.attempt,
          routing: {
            ...routing,
            fallbackReason:
              "Kapso rechazó la imagen del ticket; se reintentó con la plantilla simplificada sin imagen.",
          },
        });
        return true;
      }
    }
    if (!isStaticUrlButtonParameterError(error)) throw error;

    const components = approvedTemplate.message.components?.filter(
      (component) => component.type !== "button",
    );
    await sendWhatsappAndLog({
      transport: { provider: "KAPSO", config },
      recipientPhone: params.delivery.recipientPhone,
      message: {
        ...message,
        cloudTemplate: {
          ...approvedTemplate.message,
          ...(components?.length ? { components } : { components: undefined }),
        },
      },
      templateName: params.delivery.templateName,
      orderId: params.delivery.orderId,
      ticketSaleId: params.delivery.ticketSaleId,
      jobId: params.delivery.jobId,
      attempt: params.delivery.attempt,
      routing: {
        ...routing,
        fallbackReason: "Kapso rechazó los parámetros del botón URL; se reintentó sin parámetros de botón.",
      },
    });
  }
  return true;
}

async function logMissingDeliveryConfiguration(
  params: SendBusinessWhatsappParams,
  reason: string,
) {
  await storePrisma.whatsappMessageLog.create({
    data: {
      attempt: params.attempt || 1,
      orderId: params.orderId || null,
      ticketSaleId: params.ticketSaleId || null,
      recipientPhone: params.recipientPhone,
      instanceName: "missing",
      jobId: params.jobId || null,
      templateUsed: params.templateName,
      status: "failed",
      errorMessage: reason,
      responsePayload: {
        provider: null,
        nexusRouting: {
          route: "PRINCIPAL_FALLBACK",
          preferredInstanceName: params.preferredChannel?.name || null,
          fallbackReason: reason,
          ...getPolicyRouting(params),
        },
      },
    },
  });
}

export async function sendBusinessWhatsappNotification(
  params: SendBusinessWhatsappParams,
) {
  const deliveryParams = params;
  const preferred = deliveryParams.preferredChannel || null;
  const principalEvolution = deliveryParams.principal.evolution;
  const providerPriority = getBusinessProviderPriority(deliveryParams);
  let fallbackReason = "";
  const principalDelivery: SendBusinessWhatsappParams = {
    ...deliveryParams,
    sourceContent:
      deliveryParams.principalSourceContent || deliveryParams.sourceContent,
    legacySourceContent:
      deliveryParams.principalLegacySourceContent ||
      deliveryParams.legacySourceContent ||
      deliveryParams.sourceContent,
    renderedText:
      deliveryParams.principalRenderedText || deliveryParams.renderedText,
  };

  const appendFallbackReason = (reason: string) => {
    if (!reason) return;
    fallbackReason = fallbackReason ? `${fallbackReason} ${reason}` : reason;
  };

  const fallbackFromProvider = (provider: WhatsappProviderKind) =>
    providerPriority[0] !== provider ? providerPriority[0] : undefined;

  const tryKapso = async () => {
    if (preferred) {
      if (preferred.kapsoPhoneNumberId && preferred.kapsoBusinessAccountId) {
        try {
          const owner = resolveCloudTemplateOwner({
            channelOwner: {
              kind: "channel",
              channelId: preferred.id,
              purpose: preferred.purpose,
            },
            channelBusinessAccountId: preferred.kapsoBusinessAccountId,
            principalBusinessAccountId:
              deliveryParams.principal.kapsoBusinessAccountId,
          });
          const sent = await sendKapso({
            owner,
            phoneNumberId: preferred.kapsoPhoneNumberId,
            businessAccountId: preferred.kapsoBusinessAccountId,
            delivery: deliveryParams,
            route: "DIRECT",
            fallbackReason,
          });
          if (sent) return true;
          appendFallbackReason(
            "La plantilla Cloud del canal especializado no está aprobada o no corresponde al contenido actual.",
          );
        } catch (error) {
          if (!isSafeKapsoFallbackError(error)) throw error;
          appendFallbackReason(String((error as any)?.message || error));
        }
      } else {
        appendFallbackReason(
          "El canal especializado no tiene una configuración Cloud API completa.",
        );
      }
    }

    if (
      deliveryParams.principal.kapsoPhoneNumberId &&
      deliveryParams.principal.kapsoBusinessAccountId
    ) {
      try {
        const sent = await sendKapso({
          owner: { kind: "principal" },
          phoneNumberId: deliveryParams.principal.kapsoPhoneNumberId,
          businessAccountId: deliveryParams.principal.kapsoBusinessAccountId,
          delivery: principalDelivery,
          route: preferred ? "PRINCIPAL_FALLBACK" : "DIRECT",
          fallbackReason,
        });
        if (sent) return true;
        appendFallbackReason(
          "La plantilla Cloud principal no está aprobada o no corresponde al contenido actual.",
        );
      } catch (error) {
        if (!isSafeKapsoFallbackError(error)) throw error;
        appendFallbackReason(String((error as any)?.message || error));
      }
    } else {
      appendFallbackReason(
        "El Canal Principal no tiene una configuración Cloud API completa.",
      );
    }

    return false;
  };

  const tryEvolution = async () => {
    const policyRouting = {
      ...getPolicyRouting(deliveryParams),
      fallbackFromProvider: fallbackFromProvider("EVOLUTION"),
    };

    if (
      preferred?.deliveryStrategy !== "KAPSO_PREFERRED" &&
      preferred?.instanceName &&
      preferred.evolutionUrl &&
      preferred.evolutionKey
    ) {
      try {
        const activeContent = await resolveActiveTemplateContent(
          deliveryParams,
          "EVOLUTION",
          preferred
            ? {
                kind: "channel",
                channelId: preferred.id,
                purpose: preferred.purpose,
              }
            : { kind: "principal" },
        );
        await sendWhatsappWithFailover({
          instance: {
            instanceName: preferred.instanceName,
            baseUrl: preferred.evolutionUrl,
            apiKey: preferred.evolutionKey,
          },
          principalFallback: principalEvolution,
          recipientPhone: deliveryParams.recipientPhone,
          message: activeContent.renderedText,
          templateName: deliveryParams.templateName,
          orderId: deliveryParams.orderId,
          ticketSaleId: deliveryParams.ticketSaleId,
          jobId: deliveryParams.jobId,
          attempt: deliveryParams.attempt,
          directRouting: {
            route: "DIRECT",
            preferredInstanceName: preferred.name,
            fallbackReason: fallbackReason || undefined,
            ...policyRouting,
          },
        });
        return true;
      } catch (error) {
        if (!isRecoverableWhatsappConnectionError(error)) throw error;
        appendFallbackReason(String((error as any)?.message || error));
      }
    } else if (
      preferred &&
      preferred.deliveryStrategy !== "KAPSO_PREFERRED"
    ) {
      appendFallbackReason(
        "El canal especializado no tiene una instancia Evolution completa.",
      );
    } else if (preferred?.deliveryStrategy === "KAPSO_PREFERRED") {
      appendFallbackReason(
        "La estrategia Kapso preferente omite Evolution en el canal especializado.",
      );
    }

    if (principalEvolution) {
      try {
        const activeContent = await resolveActiveTemplateContent(
          principalDelivery,
          "EVOLUTION",
          { kind: "principal" },
        );
        await sendWhatsappWithFailover({
          instance: principalEvolution,
          recipientPhone: deliveryParams.recipientPhone,
          message: activeContent.renderedText,
          templateName: deliveryParams.templateName,
          orderId: deliveryParams.orderId,
          ticketSaleId: deliveryParams.ticketSaleId,
          jobId: deliveryParams.jobId,
          attempt: deliveryParams.attempt,
          directRouting: {
            route: preferred ? "PRINCIPAL_FALLBACK" : "DIRECT",
            preferredInstanceName: preferred?.name,
            fallbackReason:
              fallbackReason ||
              "El proveedor preferente no estaba listo; se usó Evolution Principal.",
            ...policyRouting,
          },
        });
        return true;
      } catch (error) {
        if (!isRecoverableWhatsappConnectionError(error)) throw error;
        appendFallbackReason(String((error as any)?.message || error));
      }
    }

    return false;
  };

  for (const provider of providerPriority) {
    const sent = provider === "KAPSO" ? await tryKapso() : await tryEvolution();
    if (sent) return true;
  }

  await logMissingDeliveryConfiguration(
    deliveryParams,
    fallbackReason ||
      "No existe un proveedor de WhatsApp preparado para esta notificación.",
  );
  return false;
}

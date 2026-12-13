import { getEvolutionConfigFromSettings } from "../evolution/evolution.config";
import { normalizePrincipalInstanceName } from "../evolution/whatsapp-delivery.service";
import { isKapsoTenantDeliveryEnabled } from "./whatsapp-delivery-policy";

export const channelSettingKeys = [
  "whatsapp_evolution_url",
  "whatsapp_evolution_key",
  "whatsapp_evolution_instance",
  "whatsapp_main_provider",
  "whatsapp_main_delivery_strategy",
  "whatsapp_kapso_delivery_enabled",
  "whatsapp_main_kapso_phone_number_id",
  "whatsapp_main_kapso_business_account_id",
];

export async function resolveWhatsappChannels<
  T extends { evolutionUrl: string | null; evolutionKey: string | null },
>(
  settings: { key: string; value: string | null }[],
  waChannels: T[],
  forceEvolution = false,
) {
  const getSetting = (key: string) =>
    settings.find((s) => s.key === key)?.value ?? null;
  const envEvolutionConfig = await getEvolutionConfigFromSettings();
  const globalUrl =
    getSetting("whatsapp_evolution_url") || envEvolutionConfig.baseUrl;
  const globalKey =
    getSetting("whatsapp_evolution_key") || envEvolutionConfig.apiKey;
  const principalInstanceName = normalizePrincipalInstanceName(
    getSetting("whatsapp_evolution_instance"),
  );
  const principalInstance =
    principalInstanceName && globalUrl && globalKey
      ? {
          instanceName: principalInstanceName,
          baseUrl: globalUrl,
          apiKey: globalKey,
        }
      : null;
  // Specialized channels own their instance name; tenant-wide credentials are
  // the default unless a channel explicitly provides dedicated credentials.
  const resolvedWhatsappChannels = waChannels.map((channel) => ({
    ...channel,
    evolutionUrl: channel.evolutionUrl || globalUrl,
    evolutionKey: channel.evolutionKey || globalKey,
  }));
  const principalWhatsapp = {
    provider:
      !forceEvolution && getSetting("whatsapp_main_provider") === "KAPSO"
        ? ("KAPSO" as const)
        : ("EVOLUTION" as const),
    evolution: principalInstance,
    kapsoPhoneNumberId: getSetting("whatsapp_main_kapso_phone_number_id") || "",
    kapsoBusinessAccountId:
      getSetting("whatsapp_main_kapso_business_account_id") || "",
    deliveryStrategy:
      (getSetting("whatsapp_main_delivery_strategy") as
        | "STANDARD"
        | "KAPSO_PREFERRED"
        | "EVOLUTION_ONLY"
        | null) || "STANDARD",
  };
  const kapsoEnabled = isKapsoTenantDeliveryEnabled(
    getSetting("whatsapp_kapso_delivery_enabled"),
  );
  return {
    principalWhatsapp,
    principalInstanceName,
    resolvedWhatsappChannels,
    kapsoEnabled,
  };
}

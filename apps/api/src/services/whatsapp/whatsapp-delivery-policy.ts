import type { CloudTemplateType } from "./whatsapp-cloud-template.service";
import type { WhatsappProviderKind } from "./whatsapp-provider.types";

import { getWhatsappPolicyEntry, type TransportClass } from "./communication-policy";

export type WhatsappDeliveryClass = TransportClass;
export type WhatsappDeliveryStrategy =
  | "STANDARD"
  | "KAPSO_PREFERRED"
  | "EVOLUTION_ONLY";

export type WhatsappDeliveryPolicy = {
  classification: WhatsappDeliveryClass;
  providerPriority: readonly WhatsappProviderKind[];
};

const KAPSO_FIRST = ["KAPSO", "EVOLUTION"] as const;
const EVOLUTION_FIRST = ["EVOLUTION", "KAPSO"] as const;

export function getWhatsappDeliveryPolicy(
  type: CloudTemplateType,
): WhatsappDeliveryPolicy {
  const classification = getWhatsappPolicyEntry(type).transport;
  return {
    classification,
    providerPriority: classification === "OPERATIONAL" ? EVOLUTION_FIRST : KAPSO_FIRST,
  };
}

export function resolveWhatsappProviderPriority(params: {
  type: CloudTemplateType;
  forceProvider?: WhatsappProviderKind;
  kapsoEnabled?: boolean;
  deliveryStrategy?: WhatsappDeliveryStrategy;
}) {
  const policy = getWhatsappDeliveryPolicy(params.type);
  if (
    params.kapsoEnabled === false ||
    params.deliveryStrategy === "EVOLUTION_ONLY"
  ) {
    return ["EVOLUTION"] as const;
  }
  if (params.forceProvider) return [params.forceProvider] as const;
  if (params.deliveryStrategy === "KAPSO_PREFERRED") return KAPSO_FIRST;
  return policy.providerPriority;
}

export function isKapsoTenantDeliveryEnabled(value: unknown) {
  return !["0", "false", "off", "disabled"].includes(
    String(value ?? "1")
      .trim()
      .toLowerCase(),
  );
}

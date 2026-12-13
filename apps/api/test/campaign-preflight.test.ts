import test from "node:test";
import assert from "node:assert/strict";
import { storePrisma } from "@nexus/db/store";
import {
  assertRaffleCampaignReady,
  canReceiveRafflePromotion,
} from "../src/services/whatsapp/campaign-preflight";
import { buildWhatsappAsyncFallbackPatch } from "../src/services/whatsapp/whatsapp-async-fallback";

test("raffle preflight uses only active local mappings and never sends", async (t) => {
  const initial = process.env;
  process.env = {
    ...initial,
    KAPSO_DELIVERY_ENABLED: "true",
    KAPSO_API_KEY: "test",
  };
  t.after(() => {
    process.env = initial;
  });
  t.mock.method(globalThis, "fetch", () => {
    throw new Error("Unexpected network request");
  });
  const settings = {
    whatsapp_main_provider: "KAPSO",
    whatsapp_main_kapso_business_account_id: "account",
    whatsapp_main_kapso_phone_number_id: "phone",
    whatsapp_evolution_instance: "instance",
    whatsapp_evolution_url: "https://example.invalid",
    whatsapp_evolution_key: "test",
    whatsapp_main_delivery_strategy: "STANDARD",
  };
  let variant = "LEGACY";
  let status = "APPROVED";
  const channels: unknown[] = [];
  function stub(target: any, key: string, replacement: Function) {
    const original = target[key];
    target[key] = replacement;
    t.after(() => {
      target[key] = original;
    });
  }
  stub(storePrisma.setting, "findMany", async () =>
    Object.entries(settings).map(([key, value]) => ({ key, value })),
  );
  stub(storePrisma.setting, "findUnique", async () => ({ value: variant }));
  stub(storePrisma.whatsappChannel, "findMany", async () => channels);
  stub(
    storePrisma.whatsappCloudTemplate,
    "findUnique",
    async ({ where }: any) => {
      const key = where.ownerKey_scope_type_variant;
      return key.ownerKey === "principal" && key.variant === "SIMPLIFIED"
        ? { status, parameterNames: ["customer_name"] }
        : null;
    },
  );
  stub(
    storePrisma.whatsappCloudTemplateCandidate,
    "findUnique",
    async () => null,
  );
  const prefs: { status: string }[] = [];
  stub(storePrisma.whatsappMarketingPreference, "findMany", async () => prefs);
  const phone = "+525555555555";
  assert.equal(await canReceiveRafflePromotion(phone), false);
  assert.equal(await canReceiveRafflePromotion(phone, true), true);
  prefs.push({ status: "GRANTED" });
  assert.equal(await canReceiveRafflePromotion(phone), true);
  prefs.push({ status: "OPTED_OUT" });
  assert.equal(await canReceiveRafflePromotion(phone, true), false);
  assert.equal(await canReceiveRafflePromotion(phone), false);
  const type = "RAFFLE_INVITATION_OPEN";
  await assert.rejects(assertRaffleCampaignReady(type), {
    code: "CLOUD_TEMPLATE_INACTIVE",
  });
  variant = "SIMPLIFIED";
  status = "REJECTED";
  await assert.rejects(assertRaffleCampaignReady(type), {
    code: "CLOUD_TEMPLATE_NOT_APPROVED",
  });
  status = "APPROVED";
  channels.push({
    id: 1,
    purpose: "RAFFLES",
    provider: "KAPSO",
    kapsoBusinessAccountId: "other",
    kapsoPhoneNumberId: "specialized",
  });
  await assertRaffleCampaignReady(type);
  const sample = { sourceContent: "Hola {{customer_name}}", values: {} };
  await assert.rejects(assertRaffleCampaignReady(type, sample), {
    code: "CLOUD_HEADER_MISSING",
  });
  await assert.rejects(
    assertRaffleCampaignReady(type, {
      ...sample,
      mediaHeaderUrl: "https://example.invalid/cover.jpg",
    }),
    { code: "CLOUD_TEMPLATE_PARAMETERS" },
  );
  settings.whatsapp_main_delivery_strategy = "EVOLUTION_ONLY";
  status = "REJECTED";
  await assertRaffleCampaignReady(type);
  settings.whatsapp_evolution_instance = "";
  await assert.rejects(assertRaffleCampaignReady(type), {
    code: "WHATSAPP_ROUTE_UNAVAILABLE",
  });
  assert.equal((globalThis.fetch as any).mock.callCount(), 0);
});

test("failed invitation may retry through Principal but not another provider", () => {
  const originalJob = {
    kind: "raffle-invitation" as const,
    campaignRecipientId: "test",
  };
  const params = { originalJob, failedProvider: "KAPSO" as const };
  assert.equal(buildWhatsappAsyncFallbackPatch(params), null);
  const patch = buildWhatsappAsyncFallbackPatch({
    ...params,
    routing: { preferredInstanceName: "Rifas" },
  });
  assert.equal(patch?.forcePrincipal, true);
  assert.equal(patch?.forceProvider, "KAPSO");
});

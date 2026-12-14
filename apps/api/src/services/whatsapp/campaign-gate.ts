import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { UnrecoverableError } from "bullmq";
import type Redis from "ioredis";
import type { WhatsappJobData } from "../../queues/whatsapp.queue";
import { queueName } from "../../queues/queue-name";
import { customerPhoneIdentity } from "../../utils/customer-phone";
import {
  communicationPolicy as policy,
  whatsappCatalog,
} from "./communication-policy";
import { jobCategory, nextSendAt } from "./communication-schedule";
import type { WhatsappProviderKind } from "./whatsapp-provider.types";

export const campaignContext = new AsyncLocalStorage<{
  data: WhatsappJobData;
  redis: Redis;
}>();
export class WaitForSender extends Error {
  constructor(readonly until: number) {
    super("Esperando turno de envío");
    // The API downlevels Error subclasses when compiling for production.
    Object.setPrototypeOf(this, new.target.prototype);
    this.name = "WaitForSender";
  }
}

// The actual sender is only known after channel resolution and failover.
// Reserve cadence and recipient quota together, without sleeping in a worker.
export class CampaignOmitted extends UnrecoverableError {
  constructor(message: string) {
    super(message);
    Object.setPrototypeOf(this, new.target.prototype);
    this.name = "CampaignOmitted";
  }
}

export const reserveSend = `
local now = tonumber(ARGV[1])
local interval = tonumber(ARGV[2])
local id = ARGV[3]
local promo = id ~= ''
if promo then
  local horizon = tonumber(ARGV[#ARGV-1])
  redis.call('ZREMRANGEBYSCORE', KEYS[2], '-inf', now-horizon)
  if not redis.call('ZSCORE', KEYS[2], id) then
    for i=4,#ARGV,2 do
      local count = redis.call('ZCOUNT',KEYS[2],'('..(now-tonumber(ARGV[i])),'+inf')
      if count >= tonumber(ARGV[i+1]) then return -1 end
    end
  end
end
local wait = redis.call('PTTL', KEYS[1])
if wait > 0 then return wait end
redis.call('SET',KEYS[1],id,'PX',interval)
if promo then
  redis.call('ZADD',KEYS[2],now,id)
  redis.call('PEXPIRE',KEYS[2],ARGV[#ARGV-1])
end
return 0
`;

function digest(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

export async function reserveCampaignSend(
  provider: WhatsappProviderKind,
  sender: string,
  phone: string,
  template: string,
) {
  const context = campaignContext.getStore();
  if (!context) return;
  const { data, redis } = context;
  if (!("campaignRecipientId" in data) && data.kind !== "raffle-opening")
    return;
  const category = jobCategory(data);
  const now = Date.now();
  const allowed = nextSendAt(category, now);
  if (allowed > now) throw new WaitForSender(allowed);
  const interval =
    provider === "EVOLUTION"
      ? policy.evolutionCampaignIntervalSeconds
      : category === "PROMOTIONAL"
        ? whatsappCatalog.RAFFLE_INVITATION.rule.kapsoIntervalSeconds
        : template === "raffle_result_winner"
          ? whatsappCatalog.RESULT_WINNER.rule.kapsoIntervalSeconds
          : whatsappCatalog.DRAW_REMINDER.rule.kapsoIntervalSeconds;
  const prefix = queueName("whatsapp-policy");
  const id =
    category === "PROMOTIONAL" && "campaignRecipientId" in data
      ? data.kind + ":" + data.campaignRecipientId
      : "";
  const wait = Number(
    await redis.eval(
      reserveSend,
      2,
      prefix + ":sender:" + provider + ":" + digest(sender),
      prefix + ":recipient:" + digest(customerPhoneIdentity(phone)),
      now,
      interval * 1000,
      id,
      ...policy.promotionLimits.flatMap((limit) => [
        limit.hours * 3600000,
        limit.max,
      ]),
    ),
  );
  if (wait < 0)
    throw new CampaignOmitted(
      "Límite de promociones alcanzado para este destinatario.",
    );
  if (wait > 0)
    throw new WaitForSender(
      now + wait + Math.floor(Math.random() * interval * 1000),
    );
}

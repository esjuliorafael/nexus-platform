import { whatsappQueue } from "../../../queues/whatsapp.queue";
import { paymentInstructionJobOptions } from "../../../services/whatsapp/payment-instruction-job-options";
import { storePaymentInstructionTrigger } from "./store-payment-instructions-policy";

export async function enqueueStorePaymentInstructionsAfterDelivery(
  log: Parameters<typeof storePaymentInstructionTrigger>[0],
  status: string,
) {
  const trigger = storePaymentInstructionTrigger(log, status);
  if (!trigger) return false;
  await whatsappQueue.add(
    trigger.data.kind,
    trigger.data,
    paymentInstructionJobOptions(trigger.jobId),
  );
  return true;
}

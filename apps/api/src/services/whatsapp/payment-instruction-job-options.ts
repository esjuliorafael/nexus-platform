import type { JobsOptions } from "bullmq";
import { communicationPolicy } from "./communication-policy";

export function paymentInstructionJobOptions(jobId: string): JobsOptions {
  return {
    jobId,
    delay: communicationPolicy.instructionsAfterDeliverySeconds * 1000,
    // Retain the source ID for repeated delivery and read receipts.
    removeOnComplete: { age: 30 * 86400 },
    removeOnFail: { age: 30 * 86400 },
  };
}

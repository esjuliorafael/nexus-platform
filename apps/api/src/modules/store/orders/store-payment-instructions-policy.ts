import { createHash } from "node:crypto";
import { normalizeCustomerPhone } from "../../../utils/customer-phone";
import type { OrderKind } from "../../../services/evolution/channel.resolver";
import type { StoreBankInfo } from "./store-order-access.service";

export type StoreReservationNotice = {
  sourceJobId: string;
  sourceTimestamp: number;
  sourceKind: "order" | "order-restored";
  orderKind: OrderKind;
  expiresAt: string | null;
};

type NoticeLog = {
  id: number;
  orderId: string | null;
  recipientPhone: string;
  responsePayload: unknown;
};

export function storePaymentInstructionTrigger(log: NoticeLog, status: string) {
  if (status !== "delivered" && status !== "read") return null;
  const phone = normalizeCustomerPhone(log.recipientPhone);
  if (!phone || !log.orderId || !/^\d+$/.test(log.orderId)) return null;
  const notice = (
    log.responsePayload as {
      nexusRouting?: { storeReservationNotice?: StoreReservationNotice };
    } | null
  )?.nexusRouting?.storeReservationNotice;
  if (
    !notice?.sourceJobId ||
    !Number.isFinite(notice.sourceTimestamp) ||
    !notice.orderKind ||
    (notice.sourceKind !== "order" && notice.sourceKind !== "order-restored")
  )
    return null;

  const digest = createHash("sha256")
    .update(notice.sourceJobId)
    .digest("hex")
    .slice(0, 32);
  return {
    notice,
    jobId: "store-payment-instructions-" + digest,
    data: {
      kind: "store-payment-instructions" as const,
      noticeLogId: log.id,
      orderId: log.orderId,
      recipientPhone: phone,
    },
  };
}

export function canSendStorePaymentInstructions(
  order: {
    status: string;
    paymentStatus: string;
    paymentMethod: string;
    customerPhone: string;
    expiresAt: Date | null;
    total: unknown;
    paidAmount: unknown;
  },
  phone: string,
  expiry: string | null,
  now = Date.now(),
) {
  const orderPhone = normalizeCustomerPhone(order.customerPhone);
  const due = Number(order.total) - Number(order.paidAmount ?? 0);
  return Boolean(
    orderPhone &&
    orderPhone === normalizeCustomerPhone(phone) &&
    order.status === "PENDING" &&
    order.paymentMethod === "TRANSFER" &&
    ["PENDING", "PARTIALLY_PAID"].includes(order.paymentStatus) &&
    (order.expiresAt?.toISOString() ?? null) === expiry &&
    (!order.expiresAt || order.expiresAt.getTime() > now) &&
    Number.isFinite(due) &&
    due > 0,
  );
}

export function hasStorePaymentDestination(bank: StoreBankInfo) {
  const hasValue = (value?: string | null) =>
    Boolean(value?.trim() && value.trim().toUpperCase() !== "N/A");
  return (
    hasValue(bank.bank) &&
    hasValue(bank.beneficiary) &&
    [bank.accountNumber, bank.clabe, bank.card].some(hasValue)
  );
}

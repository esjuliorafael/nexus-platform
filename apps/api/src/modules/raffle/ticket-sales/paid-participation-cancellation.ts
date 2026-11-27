export interface PaidParticipationCancellationRecord {
  paymentStatus: string;
  paymentMethod: string | null;
  mpPaymentId: string | null;
  financialStatus: string;
}

export function assertPaidTransferCancellationEligible(
  sales: PaidParticipationCancellationRecord[],
) {
  if (sales.some((sale) => sale.paymentStatus !== "PAID")) {
    throw new Error("PARTICIPATION_NOT_FULLY_PAID");
  }
  if (sales.some((sale) => sale.paymentMethod === "MERCADOPAGO" || sale.mpPaymentId)) {
    throw new Error("MERCADOPAGO_PAYMENT_CANCELLATION_REQUIRES_REFUND");
  }
  if (sales.some((sale) => sale.financialStatus !== "NOT_RECOGNIZED")) {
    throw new Error("FINANCIAL_RECONCILIATION_REQUIRED");
  }
}

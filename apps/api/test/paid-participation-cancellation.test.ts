import assert from "node:assert/strict";
import test from "node:test";
import { assertPaidTransferCancellationEligible } from "../src/modules/raffle/ticket-sales/paid-participation-cancellation";

const eligibleSale = {
  paymentStatus: "PAID",
  paymentMethod: "TRANSFER",
  mpPaymentId: null,
  financialStatus: "NOT_RECOGNIZED",
};

test("allows releasing paid transfer tickets only after financial reconciliation", () => {
  assert.doesNotThrow(() =>
    assertPaidTransferCancellationEligible([eligibleSale]),
  );
});

test("rejects a participation that is not fully paid", () => {
  assert.throws(
    () =>
      assertPaidTransferCancellationEligible([
        eligibleSale,
        { ...eligibleSale, paymentStatus: "PENDING" },
      ]),
    { message: "PARTICIPATION_NOT_FULLY_PAID" },
  );
});

test("rejects Mercado Pago payments", () => {
  assert.throws(
    () =>
      assertPaidTransferCancellationEligible([
        { ...eligibleSale, paymentMethod: "MERCADOPAGO" },
      ]),
    { message: "MERCADOPAGO_PAYMENT_CANCELLATION_REQUIRES_REFUND" },
  );
});

test("rejects payments still recognized as received", () => {
  assert.throws(
    () =>
      assertPaidTransferCancellationEligible([
        { ...eligibleSale, financialStatus: "RECOGNIZED" },
      ]),
    { message: "FINANCIAL_RECONCILIATION_REQUIRED" },
  );
});

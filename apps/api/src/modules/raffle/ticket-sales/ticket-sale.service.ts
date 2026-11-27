import {
  Prisma,
  PrismaClient,
  RaffleParticipationMode,
  RaffleStatus,
  TicketFinancialStatus,
  TicketSaleOrigin,
  TicketStatus,
} from "@prisma/client-raffle";
import { randomUUID } from "crypto";
import {
  PrismaClient as StorePrismaClient,
  WhatsappMarketingConsentSource,
} from "@prisma/client-store";
import { reservationReminderQueue } from "../../../queues/reservation-reminder.queue";
import { ticketReleaseQueue } from "../../../queues/ticket-release.queue";
import { whatsappQueue } from "../../../queues/whatsapp.queue";
import { raffleNotificationService } from "../notifications/raffle-notification.service";
import { ticketService } from "../tickets/ticket.service";
import { canParticipateInRaffle } from "../raffles/raffle-access";
import { publishTicketAvailabilityChanged } from "./ticket-availability.events";
import { raffleCouponService } from "../coupons/raffle-coupon.service";
import { resolvePaymentHoldMinutes } from "../../store/payments/payment-hold-policy";
import {
  auditActorData,
  type AuditActor,
} from "../../../utils/admin-authorization";
import { buildRaffleOperationalOverview } from "./raffle-overview";
import { whatsappMarketingConsentService } from "../../../services/whatsapp-marketing-consent.service";
import {
  calculateRaffleReservationExpiration,
  calculateRaffleReservationDeadline,
  formatRaffleTimeLimit,
} from "./raffle-reservation-expiration";
import { assertPaidTransferCancellationEligible } from "./paid-participation-cancellation";
import { createRaffleParticipationAccess } from "./raffle-participation-access.service";
import {
  assertSharedParticipationAllowed,
  getAvailableSharedShareIndex,
  getParticipationUnitPrice,
} from "./shared-participation";

export class TicketAvailabilityConflictError extends Error {
  constructor(readonly ticketNumbers: string[]) {
    super("TICKETS_UNAVAILABLE");
  }
}

const toPaymentHoldAdminStatus = (hold: any) => {
  const latestAttempt = hold.paymentAttempts?.[0];
  const holdStatus = String(hold.status || "").toUpperCase();
  const paymentStatus = String(hold.mpPaymentStatus || "").toLowerCase();
  const attemptStatus = String(latestAttempt?.status || "").toUpperCase();
  const hasDefinitiveFailure =
    ["EXPIRED", "CANCELLED"].includes(holdStatus) ||
    ["rejected", "cancelled", "refunded", "charged_back"].includes(paymentStatus);

  if (hasDefinitiveFailure) return "NOT_COMPLETED";

  const isUnderReview =
    holdStatus === "PROCESSING" ||
    ["pending", "in_process", "authorized", "processing"].includes(paymentStatus) ||
    ["PROCESSING", "UNKNOWN"].includes(attemptStatus);

  return isUnderReview ? "PAYMENT_REVIEW" : "NOT_COMPLETED";
};

export const ticketSaleService = {
  toParticipationSummary(sales: any[]) {
    if (sales.length === 0) return null;

    const sortedSales = [...sales].sort((left, right) =>
      left.ticketNumber.localeCompare(right.ticketNumber, "es-MX", { numeric: true }),
    );
    const first = sortedSales[0];
    const statuses = Array.from(new Set(sortedSales.map((sale) => sale.paymentStatus)));
    const financialStatuses = Array.from(new Set(sortedSales.map((sale) => sale.financialStatus)));
    const origins = Array.from(new Set(sortedSales.map((sale) => sale.origin)));
    const subtotal = sortedSales.reduce(
      (total, sale) => total + Number(first.raffle.ticketPrice) / (sale.participationMode === "SHARED" ? 2 : 1),
      0,
    );
    const discountTotal = Number(first.discountTotal || 0);

    return {
      id: first.reservationId || `sale-${first.id}`,
      recordType: "PARTICIPATION",
      reservationId: first.reservationId,
      raffleId: first.raffleId,
      raffleTitle: first.raffle.title,
      raffleImage: first.raffle.image,
      raffleOpportunities: first.raffle.opportunities,
      customerName: first.customerName,
      customerPhone: first.customerPhone,
      customerState: first.customerState,
      ticketNumbers: sortedSales.map((sale) => sale.ticketNumber),
      ticketCount: sortedSales.length,
      ticketPrice: Number(first.raffle.ticketPrice),
      participationMode: first.participationMode,
      shareAllocations: sortedSales.flatMap((sale) =>
        sale.shareIndex === 1 || sale.shareIndex === 2
          ? [{ ticketNumber: sale.ticketNumber, shareIndex: sale.shareIndex as 1 | 2 }]
          : [],
      ),
      subtotal: Number(subtotal.toFixed(2)),
      discountTotal,
      total: Number((subtotal - discountTotal).toFixed(2)),
      couponCode: first.couponCode,
      paymentMethod: first.paymentMethod || "TRANSFER",
      mpPaymentId: first.mpPaymentId,
      mpSellerUserId: first.mpSellerUserId,
      mpPaymentStatus: first.mpPaymentStatus,
      mpPaymentStatusDetail: first.mpPaymentStatusDetail,
      mpPaymentMethodId: first.mpPaymentMethodId,
      mpPaymentTypeId: first.mpPaymentTypeId,
      mpPaidAmount: first.mpPaidAmount == null ? null : Number(first.mpPaidAmount),
      mpRefundId: first.mpRefundId,
      mpRefundedAmount:
        first.mpRefundedAmount == null ? null : Number(first.mpRefundedAmount),
      mpRefundedAt: first.mpRefundedAt,
      status: statuses.length === 1 ? statuses[0] : "MIXED",
      financialStatus: financialStatuses.length === 1 ? financialStatuses[0] : "MIXED",
      financialStatusReason: first.financialStatusReason,
      financialStatusNote: first.financialStatusNote,
      financialStatusChangedAt: first.financialStatusChangedAt,
      financialStatusChangedBy: first.financialStatusChangedBy,
      origin: origins.length === 1 ? origins[0] : "MIXED",
      createdAt: first.createdAt,
      ticketSaleIds: sortedSales.map((sale) => sale.id),
    };
  },

  toPaymentHoldSummary(hold: any) {
    const ticketNumbers = Array.from(new Set([
      ...(Array.isArray(hold.ticketNumbers) ? hold.ticketNumbers : []),
      ...(hold.tickets || []).map((ticket: any) => ticket.ticketNumber),
    ])).sort((left: string, right: string) =>
      left.localeCompare(right, "es-MX", { numeric: true }),
    );
    const hasTicketSnapshot = ticketNumbers.length > 0;
    const subtotal = Number(hold.raffle.ticketPrice)
      * ticketNumbers.length
      / (hold.participationMode === "SHARED" ? 2 : 1);
    const discountTotal = hasTicketSnapshot ? Number(hold.discountTotal || 0) : 0;
    const latestAttempt = hold.paymentAttempts?.[0] || null;

    return {
      id: `hold-${hold.id}`,
      recordType: "PAYMENT_HOLD",
      reservationId: null,
      paymentHoldId: hold.id,
      raffleId: hold.raffleId,
      raffleTitle: hold.raffle.title,
      raffleImage: hold.raffle.image,
      raffleOpportunities: hold.raffle.opportunities,
      customerName: hold.customerName,
      customerPhone: hold.customerPhone,
      customerState: hold.customerState,
      ticketNumbers,
      ticketCount: ticketNumbers.length,
      hasTicketSnapshot,
      ticketPrice: Number(hold.raffle.ticketPrice),
      participationMode: hold.participationMode,
      subtotal: Number(subtotal.toFixed(2)),
      discountTotal,
      total: Number((subtotal - discountTotal).toFixed(2)),
      couponCode: hold.couponCode,
      paymentMethod: "MERCADOPAGO",
      mpPaymentId: hold.mpPaymentId || latestAttempt?.mpPaymentId || null,
      mpSellerUserId: hold.mpSellerUserId,
      mpPaymentStatus: hold.mpPaymentStatus || latestAttempt?.status?.toLowerCase() || null,
      mpPaymentStatusDetail: hold.mpPaymentStatusDetail || latestAttempt?.statusDetail || null,
      mpPaymentMethodId: null,
      mpPaymentTypeId: null,
      mpPaidAmount: null,
      status: toPaymentHoldAdminStatus(hold),
      financialStatus: null,
      financialStatusReason: null,
      financialStatusNote: null,
      financialStatusChangedAt: null,
      financialStatusChangedBy: null,
      origin: "PARTICIPANT",
      holdStatus: hold.status,
      expiresAt: hold.expiresAt,
      createdAt: hold.createdAt,
      updatedAt: hold.updatedAt,
      paymentRecovery: {
        scheduledAt: hold.recoveryScheduledAt,
        sentAt: hold.recoverySentAt,
        openedAt: hold.recoveryOpenedAt,
      },
      ticketSaleIds: [],
      paymentAttempts: (hold.paymentAttempts || []).map((attempt: any) => ({
        id: attempt.id,
        status: attempt.status,
        statusDetail: attempt.statusDetail,
        mpPaymentId: attempt.mpPaymentId,
        retryable: attempt.retryable,
        uncertain: attempt.uncertain,
        customerMessage: attempt.customerMessage,
        createdAt: attempt.createdAt,
        updatedAt: attempt.updatedAt,
      })),
    };
  },

  async getAllParticipationsAdmin(prisma: PrismaClient) {
    const [sales, paymentHolds] = await Promise.all([
      prisma.ticketSale.findMany({
        include: {
          raffle: {
            select: {
              id: true,
              title: true,
              image: true,
              ticketPrice: true,
              opportunities: true,
            },
          },
        },
        orderBy: { createdAt: "desc" },
      }),
      prisma.rafflePaymentHold.findMany({
        where: { promotedReservationId: null },
        include: {
          raffle: {
            select: {
              id: true,
              title: true,
              image: true,
              ticketPrice: true,
              opportunities: true,
            },
          },
          tickets: { select: { ticketNumber: true, shareIndex: true } },
          paymentAttempts: { orderBy: { createdAt: "desc" } },
        },
        orderBy: { createdAt: "desc" },
      }),
    ]);

    const groups = new Map<string, any[]>();
    for (const sale of sales) {
      const key = sale.reservationId || `sale-${sale.id}`;
      groups.set(key, [...(groups.get(key) || []), sale]);
    }

    const participations = Array.from(groups.values())
      .map((group) => this.toParticipationSummary(group))
      .filter(Boolean);
    const attempts = paymentHolds.map((hold) => this.toPaymentHoldSummary(hold));

    return [...participations, ...attempts]
      .sort((left: any, right: any) =>
        new Date(right.createdAt).getTime() - new Date(left.createdAt).getTime(),
      );
  },

  async getRaffleOverviewAdmin(prisma: PrismaClient, raffleId: number) {
    const raffle = await prisma.raffle.findUnique({
      where: { id: raffleId },
      select: {
        id: true,
        ticketQuantity: true,
      },
    });
    if (!raffle) return null;

    const [sales, paymentHolds] = await Promise.all([
      prisma.ticketSale.findMany({
        where: { raffleId },
        include: {
          raffle: {
            select: {
              id: true,
              title: true,
              image: true,
              ticketPrice: true,
              opportunities: true,
            },
          },
        },
        orderBy: { createdAt: "desc" },
      }),
      prisma.rafflePaymentHold.findMany({
        where: {
          raffleId,
          promotedReservationId: null,
        },
        include: {
          raffle: {
            select: {
              id: true,
              title: true,
              image: true,
              ticketPrice: true,
              opportunities: true,
            },
          },
          tickets: { select: { ticketNumber: true, shareIndex: true } },
          paymentAttempts: { orderBy: { createdAt: "desc" } },
        },
        orderBy: { createdAt: "desc" },
      }),
    ]);

    const saleGroups = new Map<string, any[]>();
    for (const sale of sales) {
      const key = sale.reservationId || `sale-${sale.id}`;
      saleGroups.set(key, [...(saleGroups.get(key) || []), sale]);
    }

    const participations = Array.from(saleGroups.values())
      .map((group) => this.toParticipationSummary(group))
      .filter(Boolean) as any[];
    const holds = paymentHolds.map((hold) => this.toPaymentHoldSummary(hold));
    return buildRaffleOperationalOverview({
      raffleId,
      ticketQuantity: raffle.ticketQuantity,
      participations,
      holds,
    });
  },

  async getParticipationAdmin(prisma: PrismaClient, participationKey: string) {
    const holdMatch = /^hold-([0-9a-f-]{36})$/i.exec(participationKey);
    if (holdMatch) {
      const hold = await prisma.rafflePaymentHold.findUnique({
        where: { id: holdMatch[1] },
        include: {
          raffle: { include: { extraOpportunities: true } },
          tickets: { select: { ticketNumber: true, shareIndex: true } },
          paymentAttempts: { orderBy: { createdAt: "desc" } },
        },
      });
      if (!hold || hold.promotedReservationId) return null;

      const summary = this.toPaymentHoldSummary(hold);
      const opportunityMap = new Map(
        (hold.raffle.extraOpportunities || []).map((entry: any) => [
          entry.mainTicketNumber,
          Array.isArray(entry.extraOpportunities) ? entry.extraOpportunities : [],
        ]),
      );
      return {
        ...summary,
        activityEvents: await prisma.raffleParticipationEvent.findMany({
          where: { participationId: participationKey },
          orderBy: { createdAt: "desc" },
        }),
        tickets: summary.ticketNumbers.map((number: string, index: number) => ({
          id: -(index + 1),
          number,
          opportunities: opportunityMap.get(number) || [],
          shareIndex: hold.tickets.find((ticket: any) => ticket.ticketNumber === number)?.shareIndex ?? null,
          shareCount: summary.participationMode === "SHARED" ? 2 : null,
        })),
      };
    }

    const legacyMatch = /^sale-(\d+)$/.exec(participationKey);
    const sales = await prisma.ticketSale.findMany({
      where: legacyMatch
        ? { id: Number(legacyMatch[1]) }
        : { reservationId: participationKey },
      include: {
        raffle: {
          include: { extraOpportunities: true },
        },
      },
      orderBy: { ticketNumber: "asc" },
    });

    const summary = this.toParticipationSummary(sales);
    if (!summary) return null;

    const opportunityMap = new Map(
      (sales[0].raffle.extraOpportunities || []).map((entry: any) => [
        entry.mainTicketNumber,
        Array.isArray(entry.extraOpportunities) ? entry.extraOpportunities : [],
      ]),
    );

    return {
      ...summary,
      activityEvents: await prisma.raffleParticipationEvent.findMany({
        where: { participationId: participationKey },
        orderBy: { createdAt: "desc" },
      }),
      tickets: sales.map((sale) => ({
        id: sale.id,
        number: sale.ticketNumber,
        opportunities: opportunityMap.get(sale.ticketNumber) || [],
        shareIndex: sale.shareIndex ?? null,
        shareCount: sale.participationMode === "SHARED" ? 2 : null,
      })),
    };
  },

  async updateParticipationStatus(
    prisma: PrismaClient,
    participationKey: string,
    paymentStatus: "PAID" | "CANCELLED",
    actor: AuditActor,
  ) {
    const legacyMatch = /^sale-(\d+)$/.exec(participationKey);
    const where = legacyMatch
      ? { id: Number(legacyMatch[1]), paymentStatus: TicketStatus.PENDING }
      : { reservationId: participationKey, paymentStatus: TicketStatus.PENDING };
    const sales = await prisma.ticketSale.findMany({ where });
    if (sales.length === 0) return null;

    const isParticipantOrigin = sales[0].origin !== TicketSaleOrigin.OPERATIONAL_PROTECTION;

    if (paymentStatus === "PAID") {
      const raffle = await prisma.raffle.findUnique({
        where: { id: sales[0].raffleId },
        select: { resultPublishedAt: true },
      });
      if (raffle?.resultPublishedAt) {
        throw new Error("RAFFLE_RESULT_ALREADY_PUBLISHED");
      }
    }

    if (paymentStatus === "PAID" && sales[0].paymentMethod === "MERCADOPAGO") {
      throw new Error("MERCADOPAGO_PAYMENT_REQUIRES_WEBHOOK");
    }

    await prisma.$transaction(async (tx) => {
      await tx.ticketSale.updateMany({
        where: { id: { in: sales.map((sale) => sale.id) } },
        data: { paymentStatus },
      });

      if (paymentStatus === "CANCELLED" && sales[0].couponId) {
        await tx.raffleCoupon.update({
          where: { id: sales[0].couponId },
          data: { usedCount: { decrement: 1 } },
        });
      }

      await tx.raffleParticipationEvent.create({
        data: {
          participationId: participationKey,
          raffleId: sales[0].raffleId,
          eventType:
            paymentStatus === "PAID" ? "PAYMENT_CONFIRMED" : "CANCELLED",
          message:
            paymentStatus === "PAID"
              ? "Pago confirmado desde Admin."
              : "Participación cancelada y boletos liberados.",
          ...auditActorData(actor),
          previousState: { paymentStatus: sales[0].paymentStatus },
          nextState: { paymentStatus },
          metadata: {
            ticketNumbers: sales.map((sale) => sale.ticketNumber),
          },
        },
      });
    });

    void publishTicketAvailabilityChanged(sales[0].raffleId).catch((error) => {
      console.error("[Raffle availability] Could not publish admin status change:", error);
    });

    if (paymentStatus === "PAID" && isParticipantOrigin) {
      await whatsappQueue.add("reservation-paid", {
        kind: "reservation-paid",
        ticketSaleIds: sales.map((sale) => sale.id),
        recipientPhone: sales[0].customerPhone,
      });
    } else if (paymentStatus === "CANCELLED" && isParticipantOrigin && sales[0].paymentMethod !== "MERCADOPAGO") {
      await whatsappQueue.add("reservation-cancelled", {
        kind: "reservation-cancelled",
        ticketSaleIds: sales.map((sale) => sale.id),
        recipientPhone: sales[0].customerPhone,
      });
    }

    return this.getParticipationAdmin(prisma, participationKey);
  },

  async cancelPaidTransferParticipation(
    prisma: PrismaClient,
    participationKey: string,
    params: {
      reason:
        | "OPERATIONAL_PROTECTION"
        | "PAYMENT_NOT_RECEIVED"
        | "DATA_ENTRY_ERROR"
        | "DUPLICATE"
        | "REFUND_OR_RETURN"
        | "OTHER";
      note?: string | null;
    },
    actor: AuditActor,
  ) {
    const legacyMatch = /^sale-(\d+)$/.exec(participationKey);
    const participationWhere = legacyMatch
      ? { id: Number(legacyMatch[1]) }
      : { reservationId: participationKey };
    const sales = await prisma.ticketSale.findMany({
      where: participationWhere,
      orderBy: { ticketNumber: "asc" },
    });

    if (sales.length === 0) return null;
    assertPaidTransferCancellationEligible(sales);

    const saleIds = sales.map((sale) => sale.id);
    const ticketNumbers = sales.map((sale) => sale.ticketNumber);
    const raffleId = sales[0].raffleId;
    const cancellationReasonLabels: Record<typeof params.reason, string> = {
      OPERATIONAL_PROTECTION: "Operación interna o de prueba",
      PAYMENT_NOT_RECEIVED: "Pago no recibido",
      DATA_ENTRY_ERROR: "Error de captura",
      DUPLICATE: "Registro duplicado",
      REFUND_OR_RETURN: "Devolución ya realizada",
      OTHER: "Otro",
    };
    const cancellationNote = params.note?.trim() || null;
    const raffle = await prisma.raffle.findUnique({
      where: { id: raffleId },
      select: { resultPublishedAt: true },
    });
    if (raffle?.resultPublishedAt) {
      throw new Error("RAFFLE_RESULT_ALREADY_PUBLISHED");
    }

    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw(
        Prisma.sql`SELECT pg_advisory_xact_lock(7421, ${raffleId}::integer)`,
      );

      const currentSales = await tx.ticketSale.findMany({
        where: { id: { in: saleIds } },
        orderBy: { ticketNumber: "asc" },
      });
      if (currentSales.length !== saleIds.length) {
        throw new Error("PARTICIPATION_CANCEL_CONFLICT");
      }
      assertPaidTransferCancellationEligible(currentSales);

      const currentRaffle = await tx.raffle.findUnique({
        where: { id: raffleId },
        select: { resultPublishedAt: true },
      });
      if (currentRaffle?.resultPublishedAt) {
        throw new Error("RAFFLE_RESULT_ALREADY_PUBLISHED");
      }

      const cancelled = await tx.ticketSale.updateMany({
        where: { id: { in: saleIds }, paymentStatus: TicketStatus.PAID },
        data: { paymentStatus: TicketStatus.CANCELLED },
      });
      if (cancelled.count !== saleIds.length) {
        throw new Error("PARTICIPATION_CANCEL_CONFLICT");
      }

      if (sales[0].couponId) {
        await tx.raffleCoupon.update({
          where: { id: sales[0].couponId },
          data: { usedCount: { decrement: 1 } },
        });
      }

      await tx.raffleParticipationEvent.create({
        data: {
          participationId: participationKey,
          raffleId,
          eventType: "CANCELLED",
          message: `Participación pagada cancelada desde Admin. Motivo: ${cancellationReasonLabels[params.reason]}.${cancellationNote ? ` Nota: ${cancellationNote}.` : ""} Los boletos fueron liberados.`,
          ...auditActorData(actor),
          previousState: {
            paymentStatus: TicketStatus.PAID,
            financialStatus: TicketFinancialStatus.NOT_RECOGNIZED,
            origin: sales[0].origin,
          },
          nextState: { paymentStatus: TicketStatus.CANCELLED },
          metadata: {
            cancellationSource: "PAID_TRANSFER_ADMIN",
            cancellationReason: params.reason,
            note: cancellationNote,
            ticketNumbers,
          },
        },
      });
    });

    void publishTicketAvailabilityChanged(raffleId).catch((error) => {
      console.error(
        "[Raffle availability] Could not publish cancelled paid participation:",
        error,
      );
    });

    return this.getParticipationAdmin(prisma, participationKey);
  },

  async revertPaymentConfirmation(
    prisma: PrismaClient,
    storePrisma: StorePrismaClient,
    participationKey: string,
    actor: AuditActor,
  ) {
    const settings = await storePrisma.setting.findMany({
      where: {
        key: {
          in: [
            "raffle_release_active",
            "raffle_release_hours",
            "raffle_reminder_active",
            "raffle_reminder_hours_before",
          ],
        },
      },
      select: { key: true, value: true },
    });
    const settingsMap = new Map(
      settings.map((setting) => [setting.key, setting.value || ""]),
    );
    const isReleaseActive = settingsMap.get("raffle_release_active") === "1";
    const releaseHours = Number(settingsMap.get("raffle_release_hours") || 24);
    const isReminderActive = settingsMap.get("raffle_reminder_active") === "1";
    const reminderHoursBefore = Number(
      settingsMap.get("raffle_reminder_hours_before") || 4,
    );

    const legacyMatch = /^sale-(\d+)$/.exec(participationKey);
    const participationWhere = legacyMatch
      ? { id: Number(legacyMatch[1]) }
      : { reservationId: participationKey };
    const sales = await prisma.ticketSale.findMany({
      where: participationWhere,
      orderBy: { ticketNumber: "asc" },
    });

    if (sales.length === 0) return null;
    if (sales.some((sale) => sale.paymentStatus !== TicketStatus.PAID)) {
      throw new Error("PARTICIPATION_NOT_FULLY_PAID");
    }
    if (sales.some((sale) => sale.paymentMethod === "MERCADOPAGO" || sale.mpPaymentId)) {
      throw new Error("MERCADOPAGO_PAYMENT_CONFIRMATION_CANNOT_BE_REVERTED");
    }

    const raffle = await prisma.raffle.findUnique({
      where: { id: sales[0].raffleId },
      select: { resultPublishedAt: true, drawDate: true },
    });
    if (raffle?.resultPublishedAt) {
      throw new Error("RAFFLE_RESULT_ALREADY_PUBLISHED");
    }

    const expectedReleaseAt = isReleaseActive
      ? calculateRaffleReservationDeadline(
          sales[0].createdAt,
          raffle?.drawDate,
          releaseHours,
        )
      : null;
    if (expectedReleaseAt && expectedReleaseAt <= new Date()) {
      throw new Error("PARTICIPATION_RESERVATION_DEADLINE_PASSED");
    }

    const saleIds = sales.map((sale) => sale.id);
    const ticketNumbers = sales.map((sale) => sale.ticketNumber);
    const isParticipantOrigin = sales.some(
      (sale) => sale.origin !== TicketSaleOrigin.OPERATIONAL_PROTECTION,
    );

    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw(
        Prisma.sql`SELECT pg_advisory_xact_lock(7421, ${sales[0].raffleId}::integer)`,
      );

      const currentSales = await tx.ticketSale.findMany({
        where: { id: { in: saleIds } },
        orderBy: { ticketNumber: "asc" },
      });
      if (
        currentSales.length !== saleIds.length ||
        currentSales.some(
          (sale) =>
            sale.paymentStatus !== TicketStatus.PAID ||
            sale.paymentMethod === "MERCADOPAGO" ||
            sale.mpPaymentId,
        )
      ) {
        throw new Error("PARTICIPATION_REVERT_CONFLICT");
      }

      const currentRaffle = await tx.raffle.findUnique({
        where: { id: sales[0].raffleId },
        select: { resultPublishedAt: true },
      });
      if (currentRaffle?.resultPublishedAt) {
        throw new Error("RAFFLE_RESULT_ALREADY_PUBLISHED");
      }

      const reverted = await tx.ticketSale.updateMany({
        where: { id: { in: saleIds }, paymentStatus: TicketStatus.PAID },
        data: { paymentStatus: TicketStatus.PENDING },
      });
      if (reverted.count !== saleIds.length) {
        throw new Error("PARTICIPATION_REVERT_CONFLICT");
      }

      await tx.raffleParticipationEvent.create({
        data: {
          participationId: participationKey,
          raffleId: sales[0].raffleId,
          eventType: "PAYMENT_CONFIRMATION_REVERTED",
          message:
            "Confirmación de pago revertida desde Admin. La participación volvió a apartada.",
          ...auditActorData(actor),
          previousState: { paymentStatus: TicketStatus.PAID },
          nextState: { paymentStatus: TicketStatus.PENDING },
          metadata: {
            ticketNumbers,
            originalCreatedAt: sales[0].createdAt.toISOString(),
            expectedReleaseAt: expectedReleaseAt?.toISOString() || null,
            releaseHours: expectedReleaseAt ? releaseHours : null,
          },
        },
      });
    });

    void publishTicketAvailabilityChanged(sales[0].raffleId).catch((error) => {
      console.error(
        "[Raffle availability] Could not publish reverted payment confirmation:",
        error,
      );
    });

    if (expectedReleaseAt) {
      await ticketReleaseQueue.add(
        "release",
        {
          ticketSaleIds: saleIds,
          expectedReleaseAt: expectedReleaseAt.toISOString(),
        },
        { delay: Math.max(0, expectedReleaseAt.getTime() - Date.now()) },
      );

      const reminderDelay = Math.max(
        0,
        expectedReleaseAt.getTime() - Date.now() - reminderHoursBefore * 3_600_000,
      );
      if (isReminderActive && reminderDelay > 0) {
        await reservationReminderQueue.add(
          "raffle-reminder",
          {
            kind: "raffle",
            ticketSaleIds: saleIds,
            expectedReleaseAt: expectedReleaseAt.toISOString(),
          },
          { delay: reminderDelay },
        );
      }
    }

    if (isParticipantOrigin) {
      await whatsappQueue.add("reservation-reverted-payment", {
        kind: "reservation",
        ticketSaleIds: saleIds,
        recipientPhone: sales[0].customerPhone,
        timeLimit: expectedReleaseAt
          ? formatRaffleTimeLimit(expectedReleaseAt)
          : "sin límite automático",
        ticketExpiresAt: expectedReleaseAt?.toISOString() ?? null,
      });
    }

    return this.getParticipationAdmin(prisma, participationKey);
  },

  async updateParticipationFinancialDisposition(
    prisma: PrismaClient,
    participationKey: string,
    data: {
      financialStatus: TicketFinancialStatus;
      origin: TicketSaleOrigin;
      reason?: string | null;
      note?: string | null;
    },
    actor: AuditActor,
  ) {
    const legacyMatch = /^sale-(\d+)$/.exec(participationKey);
    const sales = await prisma.ticketSale.findMany({
      where: legacyMatch
        ? { id: Number(legacyMatch[1]) }
        : { reservationId: participationKey },
      orderBy: { ticketNumber: "asc" },
    });
    if (sales.length === 0) return null;

    const reason = data.reason?.trim() || null;
    const note = data.note?.trim() || null;
    if (
      data.financialStatus === TicketFinancialStatus.RECOGNIZED &&
      data.origin === TicketSaleOrigin.OPERATIONAL_PROTECTION
    ) {
      throw new Error("OPERATIONAL_PROTECTION_MUST_BE_NOT_RECOGNIZED");
    }
    if (data.financialStatus === TicketFinancialStatus.NOT_RECOGNIZED && !reason) {
      throw new Error("FINANCIAL_STATUS_REASON_REQUIRED");
    }

    const participationId = sales[0].reservationId || participationKey;
    const publishedWinner = await prisma.rafflePrize.findFirst({
      where: {
        raffleId: sales[0].raffleId,
        resultPublishedAt: { not: null },
        OR: [
          { winningParticipationId: participationId },
          { winningTicketNumber: { in: sales.map((sale) => sale.ticketNumber) } },
        ],
      },
      select: { id: true, position: true },
    });
    if (
      data.financialStatus === TicketFinancialStatus.NOT_RECOGNIZED &&
      publishedWinner
    ) {
      throw new Error("FINANCIAL_STATUS_WINNER_REQUIRES_REVIEW");
    }

    const changedAt = new Date();
    await prisma.$transaction(async (tx) => {
      await tx.ticketSale.updateMany({
        where: { id: { in: sales.map((sale) => sale.id) } },
        data: {
          financialStatus: data.financialStatus,
          origin: data.origin,
          financialStatusReason: reason,
          financialStatusNote: note,
          financialStatusChangedAt: changedAt,
          financialStatusChangedBy: actor.userId ?? null,
        },
      });

      await tx.raffleParticipationEvent.create({
        data: {
          participationId,
          raffleId: sales[0].raffleId,
          eventType: "FINANCIAL_STATUS_CHANGED",
          message:
            data.financialStatus === TicketFinancialStatus.NOT_RECOGNIZED
              ? "Estado financiero cambiado a No reconocida desde Admin."
              : "Estado financiero restaurado a Reconocida desde Admin.",
          ...auditActorData(actor),
          previousState: {
            financialStatus: sales[0].financialStatus,
            origin: sales[0].origin,
            reason: sales[0].financialStatusReason,
            note: sales[0].financialStatusNote,
          },
          nextState: {
            financialStatus: data.financialStatus,
            origin: data.origin,
            reason,
            note,
          },
          metadata: {
            ticketNumbers: sales.map((sale) => sale.ticketNumber),
            publishedWinnerPosition: publishedWinner?.position ?? null,
          },
        },
      });
    });

    return this.getParticipationAdmin(prisma, participationKey);
  },

  async restoreParticipation(
    prisma: PrismaClient,
    storePrisma: StorePrismaClient,
    participationKey: string,
    actor: AuditActor,
    confirmPayment = false,
  ) {
    const settings = await storePrisma.setting.findMany({
      where: {
        key: {
          in: [
            "raffle_release_active",
            "raffle_release_hours",
            "raffle_reminder_active",
            "raffle_reminder_hours_before",
          ],
        },
      },
      select: { key: true, value: true },
    });
    const settingsMap = new Map(
      settings.map((setting) => [setting.key, setting.value || ""]),
    );
    const isReleaseActive = settingsMap.get("raffle_release_active") === "1";
    const releaseHours = Number(settingsMap.get("raffle_release_hours") || 24);
    const isReminderActive = settingsMap.get("raffle_reminder_active") === "1";
    const reminderHoursBefore = Number(
      settingsMap.get("raffle_reminder_hours_before") || 4,
    );
    const targetStatus = confirmPayment ? TicketStatus.PAID : TicketStatus.PENDING;

    const legacyMatch = /^sale-(\d+)$/.exec(participationKey);
    const where = legacyMatch
      ? { id: Number(legacyMatch[1]) }
      : { reservationId: participationKey };
    const sales = await prisma.ticketSale.findMany({
      where,
      orderBy: { ticketNumber: "asc" },
    });
    if (
      sales.length === 0 ||
      sales.some((sale) => sale.paymentStatus !== TicketStatus.CANCELLED)
    ) {
      return null;
    }
    if (sales[0].paymentMethod === "MERCADOPAGO") {
      throw new Error("MERCADOPAGO_PARTICIPATION_CANNOT_BE_RESTORED");
    }

    const raffleId = sales[0].raffleId;
    const saleIds = sales.map((sale) => sale.id);
    const ticketNumbers = sales.map((sale) => sale.ticketNumber);
    const raffleSnapshot = await prisma.raffle.findUnique({
      where: { id: raffleId },
      select: { resultPublishedAt: true, drawDate: true },
    });
    if (raffleSnapshot?.resultPublishedAt) {
      throw new Error("RAFFLE_RESULT_ALREADY_PUBLISHED");
    }
    const expectedReleaseAt = isReleaseActive && !confirmPayment
      ? calculateRaffleReservationExpiration(
          sales[0].createdAt,
          raffleSnapshot?.drawDate,
          releaseHours,
        )
      : null;

    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw(
        Prisma.sql`SELECT pg_advisory_xact_lock(7421, ${raffleId}::integer)`,
      );

      const raffle = await tx.raffle.findUnique({
        where: { id: raffleId },
        select: { resultPublishedAt: true, drawDate: true },
      });
      if (raffle?.resultPublishedAt) {
        throw new Error("RAFFLE_RESULT_ALREADY_PUBLISHED");
      }
      const conflictingSales = await tx.ticketSale.findMany({
        where: {
          raffleId,
          ticketNumber: { in: ticketNumbers },
          id: { notIn: saleIds },
          paymentStatus: { in: [TicketStatus.PENDING, TicketStatus.PAID] },
        },
        select: {
          ticketNumber: true,
          participationMode: true,
          shareIndex: true,
        },
      });
      const conflictingHolds = await tx.rafflePaymentHoldTicket.findMany({
        where: { raffleId, ticketNumber: { in: ticketNumbers } },
        select: {
          ticketNumber: true,
          shareIndex: true,
          hold: { select: { participationMode: true } },
        },
      });
      const unavailable = Array.from(new Set(
        ticketNumbers.filter((ticketNumber) => {
          const restoredSales = sales.filter((sale) => sale.ticketNumber === ticketNumber);
          const isShared = restoredSales[0]?.participationMode === RaffleParticipationMode.SHARED;
          const restoredShareIndexes = new Set(
            restoredSales
              .map((sale) => sale.shareIndex)
              .filter((shareIndex): shareIndex is 1 | 2 => shareIndex === 1 || shareIndex === 2),
          );
          const saleConflict = conflictingSales.some((sale) =>
            sale.ticketNumber === ticketNumber && (
              !isShared
              || sale.participationMode === RaffleParticipationMode.FULL
              || restoredShareIndexes.has(sale.shareIndex as 1 | 2)
            ),
          );
          const holdConflict = conflictingHolds.some((hold) =>
            hold.ticketNumber === ticketNumber && (
              !isShared
              || hold.hold.participationMode === RaffleParticipationMode.FULL
              || restoredShareIndexes.has(hold.shareIndex as 1 | 2)
            ),
          );
          return saleConflict || holdConflict;
        }),
      )).sort((left, right) => left.localeCompare(right, "es-MX", { numeric: true }));
      if (unavailable.length > 0) {
        throw new TicketAvailabilityConflictError(unavailable);
      }

      const restored = await tx.ticketSale.updateMany({
        where: { id: { in: saleIds }, paymentStatus: TicketStatus.CANCELLED },
        data: {
          paymentStatus: targetStatus,
          paymentMethod: "TRANSFER",
        },
      });
      if (restored.count !== saleIds.length) {
        throw new Error("PARTICIPATION_RESTORE_CONFLICT");
      }

      if (sales[0].couponId) {
        await tx.raffleCoupon.update({
          where: { id: sales[0].couponId },
          data: { usedCount: { increment: 1 } },
        });
      }

      await tx.raffleParticipationEvent.create({
        data: {
          participationId: participationKey,
          raffleId,
          eventType: confirmPayment ? "RESTORED_AND_PAID" : "RESTORED",
          message: confirmPayment
            ? "Participación restaurada y pago confirmado desde Admin."
            : isReleaseActive
              ? `Participación restaurada desde Admin con nuevo límite de ${releaseHours} horas.`
              : "Participación restaurada desde Admin sin liberación automática activa.",
          ...auditActorData(actor),
          previousState: { paymentStatus: TicketStatus.CANCELLED },
          nextState: {
            paymentStatus: targetStatus,
            paymentMethod: "TRANSFER",
          },
          metadata: {
            ticketNumbers,
            releaseHours: expectedReleaseAt ? releaseHours : null,
            expectedReleaseAt: expectedReleaseAt?.toISOString() || null,
            deadlineLimitedByDrawDate:
              Boolean(expectedReleaseAt && raffle?.drawDate && expectedReleaseAt.getTime() === raffle.drawDate.getTime()),
          },
        },
      });
    });

    void publishTicketAvailabilityChanged(raffleId).catch((error) => {
      console.error("[Raffle availability] Could not publish restored participation:", error);
    });

    if (expectedReleaseAt) {
      await ticketReleaseQueue.add(
        "release",
        { ticketSaleIds: saleIds, expectedReleaseAt: expectedReleaseAt.toISOString() },
        { delay: Math.max(0, expectedReleaseAt.getTime() - Date.now()) },
      );

      const reminderDelay = Math.max(
        0,
        expectedReleaseAt.getTime() - Date.now() - reminderHoursBefore * 3600 * 1000,
      );
      if (isReminderActive && reminderDelay) {
        await reservationReminderQueue.add(
          "raffle-reminder",
          {
            kind: "raffle",
            ticketSaleIds: saleIds,
            expectedReleaseAt: expectedReleaseAt.toISOString(),
          },
          { delay: reminderDelay },
        );
      }
    }

    if (confirmPayment) {
      await whatsappQueue.add("reservation-restored-paid", {
        kind: "reservation-paid",
        ticketSaleIds: saleIds,
        recipientPhone: sales[0].customerPhone,
      });
    } else {
      await whatsappQueue.add("reservation-restored", {
        kind: "reservation-restored",
        ticketSaleIds: saleIds,
        recipientPhone: sales[0].customerPhone,
        timeLimit: expectedReleaseAt
          ? formatRaffleTimeLimit(expectedReleaseAt)
          : "sin límite automático",
      });
    }

    return this.getParticipationAdmin(prisma, participationKey);
  },

  async updateParticipationParticipant(
    prisma: PrismaClient,
    participationKey: string,
    data: {
      customerName: string;
      customerPhone: string;
      customerState?: string | null;
    },
    actor: AuditActor,
  ) {
    const participant = {
      customerName: data.customerName.trim(),
      customerPhone: data.customerPhone.trim(),
      customerState: data.customerState?.trim() || null,
    };
    const holdMatch = /^hold-([0-9a-f-]{36})$/i.exec(participationKey);

    if (holdMatch) {
      const hold = await prisma.rafflePaymentHold.findUnique({
        where: { id: holdMatch[1] },
        select: { id: true, promotedReservationId: true },
      });
      if (!hold || hold.promotedReservationId) return null;

      const currentHold = await prisma.rafflePaymentHold.findUnique({
        where: { id: hold.id },
      });
      if (!currentHold) return null;
      await prisma.$transaction(async (tx) => {
        await tx.rafflePaymentHold.update({
          where: { id: hold.id },
          data: participant,
        });
        await tx.raffleParticipationEvent.create({
          data: {
            participationId: participationKey,
            raffleId: currentHold.raffleId,
            eventType: "PARTICIPANT_UPDATED",
            message: "Información del participante actualizada desde Admin.",
            ...auditActorData(actor),
            previousState: {
              customerName: currentHold.customerName,
              customerPhone: currentHold.customerPhone,
              customerState: currentHold.customerState,
            },
            nextState: participant,
          },
        });
      });
      return this.getParticipationAdmin(prisma, participationKey);
    }

    const legacyMatch = /^sale-(\d+)$/.exec(participationKey);
    const where = legacyMatch
      ? { id: Number(legacyMatch[1]) }
      : { reservationId: participationKey };
    const currentSales = await prisma.ticketSale.findMany({ where });
    if (currentSales.length === 0) return null;
    await prisma.$transaction(async (tx) => {
      await tx.ticketSale.updateMany({
        where,
        data: participant,
      });
      await tx.raffleParticipationEvent.create({
        data: {
          participationId: participationKey,
          raffleId: currentSales[0].raffleId,
          eventType: "PARTICIPANT_UPDATED",
          message: "Información del participante actualizada desde Admin.",
          ...auditActorData(actor),
          previousState: {
            customerName: currentSales[0].customerName,
            customerPhone: currentSales[0].customerPhone,
            customerState: currentSales[0].customerState,
          },
          nextState: participant,
        },
      });
    });

    return this.getParticipationAdmin(prisma, participationKey);
  },

  async resendParticipationNotification(
    prisma: PrismaClient,
    storePrisma: StorePrismaClient,
    participationKey: string,
    actor: AuditActor,
  ) {
    const legacyMatch = /^sale-(\d+)$/.exec(participationKey);
    const sales = await prisma.ticketSale.findMany({
      where: legacyMatch
        ? { id: Number(legacyMatch[1]) }
        : { reservationId: participationKey },
      orderBy: { ticketNumber: "asc" },
    });

    if (sales.length === 0) {
      throw Object.assign(new Error("Raffle participation not found"), { statusCode: 404 });
    }

    const statuses = new Set(sales.map((sale) => sale.paymentStatus));
    if (statuses.size !== 1) {
      throw Object.assign(
        new Error("No se puede reenviar una notificación para una participación con estados mixtos."),
        { statusCode: 409 },
      );
    }

    const status = sales[0].paymentStatus;
    const latestRestoration = status === TicketStatus.PENDING
      ? await prisma.raffleParticipationEvent.findFirst({
          where: {
            participationId: participationKey,
            eventType: "RESTORED",
          },
          orderBy: { createdAt: "desc" },
          select: { id: true },
        })
      : null;
    const setting = await storePrisma.setting.findUnique({
      where: { key: "raffle_release_hours" },
      select: { value: true },
    });
    const releaseHours = Number(setting?.value || 24);
    const raffle = await prisma.raffle.findUnique({
      where: { id: sales[0].raffleId },
      select: { drawDate: true },
    });
    const currentExpiration = status === TicketStatus.PENDING
      ? calculateRaffleReservationExpiration(
          sales[0].createdAt,
          raffle?.drawDate,
          releaseHours,
        )
      : null;
    const jobKind = sales[0].mpRefundedAt
      ? "reservation-refunded"
      : status === TicketStatus.PAID
        ? "reservation-paid"
        : status === TicketStatus.CANCELLED
          ? "reservation-cancelled"
          : latestRestoration
            ? "reservation-restored"
            : "reservation";

    const ticketSaleIds = sales.map((sale) => sale.id);
    const recipientPhone = sales[0].customerPhone;
    if (jobKind === "reservation-restored") {
      await whatsappQueue.add("reservation-notification", {
        kind: "reservation-restored",
        ticketSaleIds,
        recipientPhone,
        timeLimit: currentExpiration
          ? formatRaffleTimeLimit(currentExpiration)
          : "sin límite automático",
        ticketExpiresAt: currentExpiration?.toISOString() ?? null,
      });
    } else if (jobKind === "reservation") {
      await whatsappQueue.add("reservation-notification", {
        kind: "reservation",
        ticketSaleIds,
        recipientPhone,
        timeLimit: currentExpiration
          ? formatRaffleTimeLimit(currentExpiration)
          : "sin límite automático",
        ticketExpiresAt: currentExpiration?.toISOString() ?? null,
      });
    } else if (jobKind === "reservation-paid") {
      await whatsappQueue.add("reservation-notification", {
        kind: "reservation-paid",
        ticketSaleIds,
        recipientPhone,
      });
    } else if (jobKind === "reservation-refunded") {
      await whatsappQueue.add("reservation-notification", {
        kind: "reservation-refunded",
        ticketSaleIds,
        recipientPhone,
      });
    } else {
      await whatsappQueue.add("reservation-notification", {
        kind: "reservation-cancelled",
        ticketSaleIds,
        recipientPhone,
      });
    }

    await prisma.raffleParticipationEvent.create({
      data: {
        participationId: participationKey,
        raffleId: sales[0].raffleId,
        eventType: "WHATSAPP_RESENT",
        message: "Notificación de WhatsApp reenviada manualmente.",
        ...auditActorData(actor),
        metadata: {
          notificationType: jobKind,
          ticketNumbers: sales.map((sale) => sale.ticketNumber),
        },
      },
    });

    return { success: true };
  },

  async reserveTickets(
    prisma: PrismaClient,
    storePrisma: StorePrismaClient,
    data: {
      raffleId: number;
      tickets: string[];
      customerName: string;
      customerPhone: string;
      customerState?: string | null;
      paymentMethod?: "TRANSFER" | "MERCADOPAGO";
      couponCode?: string | null;
      earlyAccessAuthorized?: boolean;
      administrativeOverride?: boolean;
      actor?: AuditActor;
      marketingConsent?: boolean;
      participationMode?: RaffleParticipationMode;
      origin?: TicketSaleOrigin;
    }
  ) {
    const { raffleId, customerName, customerPhone, customerState } = data;
    const tickets = Array.from(new Set(data.tickets));
    const participationMode = data.participationMode ?? RaffleParticipationMode.FULL;
    const origin = data.origin ?? TicketSaleOrigin.PARTICIPANT;
    const financialStatus = origin === TicketSaleOrigin.OPERATIONAL_PROTECTION
      ? TicketFinancialStatus.NOT_RECOGNIZED
      : TicketFinancialStatus.RECOGNIZED;
    const paymentMethod = data.paymentMethod === "MERCADOPAGO" ? "MERCADOPAGO" : "TRANSFER";
    const reservationId = randomUUID();

    let result: {
      reserved: string[];
      subtotal: number;
      discountTotal: number;
      total: number;
      couponCode: string | null;
      participationMode: RaffleParticipationMode;
      shareAllocations: Array<{ ticketNumber: string; shareIndex: 1 | 2 }>;
    };
    try {
      result = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(7421, ${raffleId}::integer)`);
      const raffle = await tx.raffle.findFirst({
        where: {
          id: raffleId,
          status: RaffleStatus.ACTIVE,
          ...(data.administrativeOverride ? {} : { published: true }),
        },
        select: {
          id: true,
          ticketPrice: true,
          status: true,
          published: true,
          participationStartsAt: true,
          participationEndsAt: true,
          earlyAccessEnabled: true,
          sharedParticipationEnabled: true,
          sharedParticipationActivatedAt: true,
        },
      });
      if (
        !raffle ||
        (!data.administrativeOverride &&
          !canParticipateInRaffle(raffle, data.earlyAccessAuthorized))
      ) {
        throw new Error("RAFFLE_UNAVAILABLE");
      }
      assertSharedParticipationAllowed(raffle, participationMode, raffle.ticketPrice.toString());

      // 0. Only the published main folios are reservable. Their linked
      // opportunities participate automatically with the selected folio.
      const validNumbers = await ticketService.getPrimaryTicketNumbers(tx, raffleId);
      const invalid = tickets.filter(t => !validNumbers.has(t));
      if (invalid.length > 0) throw new Error('INVALID_TICKET_NUMBERS');

      // 1. Get current reservations for these tickets in this raffle
      const existing = await tx.ticketSale.findMany({
        where: {
          raffleId,
          ticketNumber: { in: tickets },
          paymentStatus: { in: [TicketStatus.PENDING, TicketStatus.PAID] },
        },
        select: { ticketNumber: true, participationMode: true, shareIndex: true, shareGroupId: true },
      });

      const held = await tx.rafflePaymentHoldTicket.findMany({
        where: {
          raffleId,
          ticketNumber: { in: tickets },
          hold: {
            status: { in: ["ACTIVE", "PROCESSING"] },
            expiresAt: { gt: new Date() },
          },
        },
        select: {
          ticketNumber: true,
          shareIndex: true,
          shareGroupId: true,
          hold: { select: { participationMode: true } },
        },
      });

      const claimsByTicket = new Map<string, Array<{ participationMode: string; shareIndex: number | null; shareGroupId: string | null }>>();
      existing.forEach((entry) => {
        const claims = claimsByTicket.get(entry.ticketNumber) ?? [];
        claims.push({ participationMode: entry.participationMode, shareIndex: entry.shareIndex, shareGroupId: entry.shareGroupId });
        claimsByTicket.set(entry.ticketNumber, claims);
      });
      held.forEach((entry) => {
        const claims = claimsByTicket.get(entry.ticketNumber) ?? [];
        claims.push({ participationMode: entry.hold.participationMode, shareIndex: entry.shareIndex, shareGroupId: entry.shareGroupId });
        claimsByTicket.set(entry.ticketNumber, claims);
      });

      const allocations = tickets.map((ticketNumber) => {
        const claims = claimsByTicket.get(ticketNumber) ?? [];
        if (participationMode === RaffleParticipationMode.FULL) {
          return { ticketNumber, shareIndex: claims.length ? null : undefined };
        }
        return { ticketNumber, shareIndex: getAvailableSharedShareIndex(claims) };
      });
      const unavailable = allocations
        .filter((allocation) => allocation.shareIndex === null)
        .map((allocation) => allocation.ticketNumber);
      if (unavailable.length > 0) throw new TicketAvailabilityConflictError(unavailable);
      const shareGroupByTicket = new Map(
        allocations
          .filter((allocation): allocation is { ticketNumber: string; shareIndex: 1 | 2 } => allocation.shareIndex === 1 || allocation.shareIndex === 2)
          .map((allocation) => [
            allocation.ticketNumber,
            claimsByTicket.get(allocation.ticketNumber)?.find((claim) => claim.shareGroupId)?.shareGroupId ?? randomUUID(),
          ]),
      );

      if (participationMode === RaffleParticipationMode.SHARED && data.couponCode) {
        throw new Error("SHARED_PARTICIPATION_COUPON_UNSUPPORTED");
      }
      const couponResult = data.couponCode
        ? await raffleCouponService.validate(tx, {
          code: data.couponCode,
          raffle,
          ticketCount: tickets.length,
        })
        : null;

      if (couponResult) {
        await tx.raffleCoupon.update({
          where: { id: couponResult.coupon.id },
          data: { usedCount: { increment: 1 } },
        });
      }

      // 2. Insert reserved tickets
      await tx.ticketSale.createMany({
        data: allocations.map(({ ticketNumber, shareIndex }) => ({
          raffleId,
          ticketNumber,
          customerName,
          customerPhone,
          customerState,
           reservationId,
           paymentMethod,
           paymentStatus: TicketStatus.PENDING,
           financialStatus,
           origin,
           couponId: couponResult?.coupon.id ?? null,
          couponCode: couponResult?.code ?? null,
          discountTotal: couponResult?.discountTotal ?? 0,
          participationMode,
          shareIndex: shareIndex ?? null,
          shareGroupId: shareGroupByTicket.get(ticketNumber) ?? null,
        })),
      });

      await tx.raffleParticipationEvent.create({
        data: {
          participationId: reservationId,
          raffleId,
          eventType: "PARTICIPATION_CREATED",
          message: data.actor
            ? "Apartado creado desde Admin."
            : "Apartado creado por el participante.",
          ...(data.actor
            ? auditActorData(data.actor)
            : {
                actorType: "CUSTOMER",
                actorName: "Participante",
                origin: "STOREFRONT",
              }),
          nextState: {
            paymentStatus: "PENDING",
            paymentMethod,
            participationMode,
            financialStatus,
            origin,
          },
          metadata: {
            ticketNumbers: tickets,
            participationMode,
            shareAllocations: allocations.filter((allocation) => allocation.shareIndex),
            administrativeOverride: data.administrativeOverride === true,
          },
        },
      });

      const subtotal = getParticipationUnitPrice(raffle.ticketPrice.toString(), participationMode) * tickets.length;
      const discountTotal = couponResult?.discountTotal ?? 0;
      return {
        reserved: tickets,
        subtotal: Number(subtotal.toFixed(2)),
        discountTotal,
        total: Number((subtotal - discountTotal).toFixed(2)),
        couponCode: couponResult?.code ?? null,
        participationMode,
        shareAllocations: allocations.flatMap((allocation) =>
          allocation.shareIndex === 1 || allocation.shareIndex === 2
            ? [{ ticketNumber: allocation.ticketNumber, shareIndex: allocation.shareIndex }]
            : [],
        ),
      };
      });
    } catch (error: any) {
      if (error instanceof TicketAvailabilityConflictError) throw error;

      // The partial unique index is the final authority under concurrent requests.
      if (error?.code === "P2002" || error?.code === "P2034") {
        const unavailable = await prisma.ticketSale.findMany({
          where: {
            raffleId,
            ticketNumber: { in: tickets },
            paymentStatus: { in: [TicketStatus.PENDING, TicketStatus.PAID] },
          },
          select: { ticketNumber: true },
        });
        throw new TicketAvailabilityConflictError(unavailable.map((entry) => entry.ticketNumber));
      }

      throw error;
    }

    if (data.marketingConsent === true && !data.administrativeOverride) {
      await whatsappMarketingConsentService
        .grant(storePrisma, {
          phone: customerPhone,
          displayName: customerName,
          source: WhatsappMarketingConsentSource.RAFFLE_CHECKOUT,
          metadata: { raffleId, reservationId, paymentMethod },
        })
        .catch((error) => {
          console.error("[Marketing consent] Raffle checkout consent could not be recorded:", error);
        });
    }

    let participationUrl: string | undefined;
    try {
      participationUrl = (
        await createRaffleParticipationAccess({
          rafflePrisma: prisma,
          raffleId,
          participationId: reservationId,
          phone: customerPhone,
        })
      ).url;
    } catch (error) {
      // A private-link failure must not invalidate a completed reservation.
      console.error("[Raffle participation access] Could not create access link:", error);
    }

    // 3. Post-transaction actions
    void publishTicketAvailabilityChanged(raffleId).catch((error) => {
      console.error("[Raffle availability] Could not publish reservation change:", error);
    });
    const settings = await storePrisma.setting.findMany({
      where: { 
        key: {
          in: [
            "raffle_release_active",
            "raffle_release_hours",
            "raffle_reminder_active",
            "raffle_reminder_hours_before",
          ],
        }
      }
    });
    
    const settingsMap = settings.reduce((acc, s) => ({ ...acc, [s.key]: s.value }), {} as any);
    
    const isReleaseActive = settingsMap["raffle_release_active"] === "1";
    const releaseHours = parseInt(settingsMap["raffle_release_hours"] || "24", 10);
    const isReminderActive = settingsMap["raffle_reminder_active"] === "1";
    const reminderHoursBefore = Number(settingsMap["raffle_reminder_hours_before"] || 4);

    let paymentExpiresAt: Date | null = null;

    // Send notification
    const raffle = await prisma.raffle.findUnique({ where: { id: raffleId } });
    if (raffle) {
      const totalAmount = result.total.toFixed(2);
      
      // Fetch the created sales to get IDs
      const sales = await prisma.ticketSale.findMany({
        where: {
          raffleId,
          reservationId,
          paymentStatus: TicketStatus.PENDING,
        },
      });

      if (sales.length > 0) {
        const mpHoldSetting = paymentMethod === "MERCADOPAGO"
          ? await storePrisma.setting.findUnique({ where: { key: "mp_payment_hold_minutes" }, select: { value: true } })
          : null;
        const mpHoldMinutes = resolvePaymentHoldMinutes(mpHoldSetting?.value);
        const reservationDelayMs = paymentMethod === "MERCADOPAGO"
          ? mpHoldMinutes * 60 * 1000
          : releaseHours * 3600 * 1000;
        const expectedReleaseAt = paymentMethod === "MERCADOPAGO"
          ? new Date(Date.now() + reservationDelayMs)
          : isReleaseActive
            ? calculateRaffleReservationExpiration(
                sales[0].createdAt,
                raffle.drawDate,
                releaseHours,
              )
            : null;
        paymentExpiresAt = expectedReleaseAt;

        // Card holds always expire; manual reservations follow the raffle release setting.
        if (paymentMethod === "MERCADOPAGO" || isReleaseActive) {
          if (!expectedReleaseAt) throw new Error("RAFFLE_RESERVATION_EXPIRATION_MISSING");

          await ticketReleaseQueue.add(
            "release",
            {
              ticketSaleIds: sales.map(s => s.id),
              expectedReleaseAt: expectedReleaseAt.toISOString(),
            },
            { delay: Math.max(0, expectedReleaseAt.getTime() - Date.now()) }
          );

          const reminderDelay = Math.max(
            0,
            expectedReleaseAt.getTime() - Date.now() - reminderHoursBefore * 3600 * 1000,
          );
          if (
            paymentMethod === "TRANSFER" &&
            origin === TicketSaleOrigin.PARTICIPANT &&
            isReminderActive &&
            reminderDelay
          ) {
            await reservationReminderQueue.add(
              "raffle-reminder",
              {
                kind: "raffle",
                ticketSaleIds: sales.map(s => s.id),
                expectedReleaseAt: expectedReleaseAt.toISOString(),
              },
              { delay: reminderDelay },
            );
          }
        }

        if (paymentMethod === "TRANSFER" && origin === TicketSaleOrigin.PARTICIPANT) {
          await whatsappQueue.add("reservation-notification", {
            kind: "reservation",
            ticketSaleIds: sales.map(s => s.id),
            recipientPhone: sales[0].customerPhone,
            timeLimit: expectedReleaseAt
              ? formatRaffleTimeLimit(expectedReleaseAt)
              : "sin límite automático",
            participationUrl,
            ticketExpiresAt: expectedReleaseAt?.toISOString() ?? null,
          });
        }
      }

      // Fire and forget email notification
      if (origin === TicketSaleOrigin.PARTICIPANT) {
        raffleNotificationService.sendTicketReservationEmail(storePrisma, prisma, {
          raffleTitle: raffle.title,
          customerName,
          customerPhone,
          tickets: result.reserved,
          totalAmount,
        }).catch(console.error);
      }
    }

    return {
      ...result,
      reservationId,
      paymentMethod,
      paymentExpiresAt: paymentExpiresAt?.toISOString() ?? null,
      participationUrl: participationUrl ?? null,
      rejected: [],
      partial: false,
    };
  },

  async getAllAdmin(
    prisma: PrismaClient,
    filters: {
      raffleId?: number;
      status?: TicketStatus;
      search?: string;
    }
  ) {
    const where: any = {};
    if (filters.raffleId) where.raffleId = filters.raffleId;
    if (filters.status) where.paymentStatus = filters.status;
    if (filters.search) {
      where.OR = [
        { customerName: { contains: filters.search } },
        { customerPhone: { contains: filters.search } },
        { ticketNumber: { contains: filters.search } },
      ];
    }

    return prisma.ticketSale.findMany({
      where,
      include: { raffle: true },
      orderBy: { createdAt: "desc" },
    });
  },

  async reschedulePendingForRaffle(
    prisma: PrismaClient,
    storePrisma: StorePrismaClient,
    raffleId: number,
    previousDrawDate: Date | null,
  ) {
    const [raffle, settings] = await Promise.all([
      prisma.raffle.findUnique({
        where: { id: raffleId },
        select: { drawDate: true },
      }),
      storePrisma.setting.findMany({
        where: {
          key: {
            in: [
              "raffle_release_active",
              "raffle_release_hours",
              "raffle_reminder_active",
              "raffle_reminder_hours_before",
            ],
          },
        },
        select: { key: true, value: true },
      }),
    ]);
    if (!raffle?.drawDate || !previousDrawDate || previousDrawDate <= new Date()) {
      return { updated: 0 };
    }

    const settingsMap = new Map(settings.map((setting) => [setting.key, setting.value || ""]));
    const releaseActive = settingsMap.get("raffle_release_active") === "1";
    if (!releaseActive) return { updated: 0 };
    const releaseHours = Number(settingsMap.get("raffle_release_hours") || 24);
    const reminderActive = settingsMap.get("raffle_reminder_active") === "1";
    const reminderHoursBefore = Number(settingsMap.get("raffle_reminder_hours_before") || 4);
    const pendingSales = await prisma.ticketSale.findMany({
      where: { raffleId, paymentStatus: TicketStatus.PENDING },
      orderBy: { createdAt: "asc" },
    });
    const groups = new Map<string, typeof pendingSales>();
    for (const sale of pendingSales) {
      const key = sale.reservationId || `sale-${sale.id}`;
      groups.set(key, [...(groups.get(key) || []), sale]);
    }

    let updated = 0;
    for (const sales of Array.from(groups.values())) {
      const participationId = sales[0].reservationId || `sale-${sales[0].id}`;
      const previousReleaseAt = calculateRaffleReservationExpiration(
        sales[0].createdAt,
        previousDrawDate,
        releaseHours,
      );
      const expectedReleaseAt = calculateRaffleReservationExpiration(
        sales[0].createdAt,
        raffle.drawDate,
        releaseHours,
      );
      if (expectedReleaseAt.getTime() === previousReleaseAt.getTime()) continue;
      const saleIds = sales.map((sale: (typeof pendingSales)[number]) => sale.id);

      await prisma.raffleParticipationEvent.create({
        data: {
          participationId,
          raffleId,
          eventType: "RESERVATION_DEADLINE_UPDATED",
          message: "El plazo de pago se actualizó debido al cambio de fecha de la rifa.",
          actorType: "SYSTEM",
          actorName: "Sistema",
          origin: "ADMIN",
          previousState: { expiresAt: previousReleaseAt.toISOString() },
          nextState: { expiresAt: expectedReleaseAt.toISOString() },
          metadata: {
            previousExpiresAt: previousReleaseAt.toISOString(),
            expectedReleaseAt: expectedReleaseAt.toISOString(),
            deadlineExtended: expectedReleaseAt > previousReleaseAt,
          },
        },
      });

      await ticketReleaseQueue.add(
        "release",
        {
          ticketSaleIds: saleIds,
          expectedReleaseAt: expectedReleaseAt.toISOString(),
        },
        { delay: Math.max(0, expectedReleaseAt.getTime() - Date.now()) },
      );
      const reminderDelay = Math.max(
        0,
        expectedReleaseAt.getTime() - Date.now() - reminderHoursBefore * 3_600_000,
      );
      if (reminderActive && reminderDelay > 0) {
        await reservationReminderQueue.add(
          "raffle-reminder",
          {
            kind: "raffle",
            ticketSaleIds: saleIds,
            expectedReleaseAt: expectedReleaseAt.toISOString(),
          },
          { delay: reminderDelay },
        );
      }
      updated += sales.length;
    }
    return { updated };
  },

  async getById(prisma: PrismaClient, id: number) {
    return prisma.ticketSale.findUnique({
      where: { id },
      include: { raffle: true },
    });
  },

  async delete(prisma: PrismaClient, id: number, actor: AuditActor) {
    const current = await prisma.ticketSale.findUnique({ where: { id } });
    if (!current) return null;
    const sale = await prisma.$transaction(async (tx) => {
      await tx.raffleParticipationEvent.create({
        data: {
          participationId: current.reservationId || `sale-${current.id}`,
          raffleId: current.raffleId,
          eventType: "TICKET_SALE_DELETED",
          message: "Registro de boleto eliminado desde Admin.",
          ...auditActorData(actor),
          previousState: {
            ticketNumber: current.ticketNumber,
            paymentStatus: current.paymentStatus,
          },
        },
      });
      return tx.ticketSale.delete({ where: { id } });
    });
    void publishTicketAvailabilityChanged(sale.raffleId).catch((error) => {
      console.error("[Raffle availability] Could not publish deletion change:", error);
    });
    return sale;
  },
};

import { FastifyInstance } from "fastify";
import {
  TicketAvailabilityConflictError,
  ticketSaleService,
} from "./ticket-sale.service";
import {
  TicketFinancialStatus,
  TicketSaleOrigin,
  TicketStatus,
} from "@prisma/client-raffle";
import { z } from "zod";
import { mpService } from "../../store/payments/mercadopago.service";
import { customerPhoneSchema } from "../../../utils/customer-phone";
import { requireAdminActor } from "../../../utils/admin-authorization";
import { RaffleCouponError } from "../coupons/raffle-coupon.service";
import { getRaffleMetaMessagingCostOverview } from "./raffle-meta-messaging-cost.service";
import {
  generateParticipationPrivateLink,
  sendParticipationPrivateLink,
} from "./raffle-participation-private-link.service";
import {
  formatParticipationTicketDateTime,
  renderParticipationTicketJpeg,
} from "./raffle-participation-ticket.service";
import { getParticipationUnitPrice } from "./shared-participation";

export async function ticketSaleRoutes(server: FastifyInstance) {
  const rafflePrisma = server.rafflePrisma;
  const storePrisma = server.storePrisma;

  const attachWhatsappLogs = async (
    participation: NonNullable<Awaited<ReturnType<typeof ticketSaleService.getParticipationAdmin>>>,
  ) => {
    const whatsappLogs = await storePrisma.whatsappMessageLog.findMany({
      where: { ticketSaleId: { in: participation.ticketSaleIds } },
      orderBy: { sentAt: "desc" },
    });

    return { ...participation, whatsappLogs };
  };

  // Admin Routes
  server.get("/admin/participations", { preHandler: [server.authenticate] }, async () => {
    return ticketSaleService.getAllParticipationsAdmin(rafflePrisma);
  });

  server.get("/admin/participations/:participationId", { preHandler: [server.authenticate] }, async (request, reply) => {
    const { participationId } = request.params as { participationId: string };
    const participation = await ticketSaleService.getParticipationAdmin(rafflePrisma, participationId);
    if (!participation) return reply.status(404).send({ message: "Raffle participation not found" });

    return attachWhatsappLogs(participation);
  });

  server.get("/admin/participations/:participationId/ticket", { preHandler: [server.authenticate] }, async (request, reply) => {
    const paramsSchema = z.object({
      participationId: z.string().trim().min(1).max(100),
    });
    let participationId: string;
    try {
      ({ participationId } = paramsSchema.parse(request.params));
    } catch (error: any) {
      if (error?.issues) {
        return reply.status(400).send({ message: "Validation error", errors: error.issues });
      }
      throw error;
    }

    const participation = await ticketSaleService.getParticipationAdmin(rafflePrisma, participationId);
    if (!participation) return reply.status(404).send({ message: "Raffle participation not found" });
    if (
      participation.recordType === "PAYMENT_HOLD" ||
      participation.status !== "PAID" ||
      participation.ticketCount < 1 ||
      !participation.tickets?.length
    ) {
      return reply.status(409).send({
        message: "Solo se puede descargar el ticket de una participación pagada con boletos confirmados.",
      });
    }

    const [raffle, brandLogo] = await Promise.all([
      rafflePrisma.raffle.findUnique({
        where: { id: participation.raffleId },
        select: { drawDate: true, editionNumber: true },
      }),
      storePrisma.setting.findUnique({
        where: { key: "branding_logo_url" },
        select: { value: true },
      }),
    ]);
    if (!raffle) return reply.status(404).send({ message: "Raffle not found" });

    const tickets = participation.tickets as Array<{
      number: string;
      opportunities?: unknown;
      shareCount?: number | null;
    }>;
    const ticketNumbers = tickets.map((ticket) => String(ticket.number));
    const confirmationEvent = participation.activityEvents?.find((event: any) =>
      ["PAYMENT_CONFIRMED", "RESTORED_AND_PAID"].includes(event.eventType),
    );
    const eventAt = confirmationEvent?.createdAt
      ? new Date(confirmationEvent.createdAt)
      : new Date(participation.createdAt);
    const opportunities = tickets.map((ticket) => ({
      ticketNumber: String(ticket.number),
      numbers: (Array.isArray(ticket.opportunities) ? ticket.opportunities : [])
        .filter((value): value is string | number =>
          typeof value === "string" || typeof value === "number",
        )
        .map(String)
        .sort((left, right) => Number(left) - Number(right) || left.localeCompare(right)),
    }));
    const amount = Math.max(
      0,
      tickets.reduce(
        (sum, ticket) => sum + getParticipationUnitPrice(
          participation.ticketPrice,
          ticket.shareCount === 2 ? "SHARED" : "FULL",
        ),
        0,
      ) - Number(participation.discountTotal || 0),
    );
    const rendered = await renderParticipationTicketJpeg(
      {
        status: "CONFIRMED",
        raffleName: participation.raffleTitle,
        editionNumber: raffle.editionNumber,
        drawDate: raffle.drawDate
          ? formatParticipationTicketDateTime(raffle.drawDate, true)
          : "Fecha por confirmar",
        participantName: participation.customerName,
        eventDate: formatParticipationTicketDateTime(eventAt),
        ticketNumbers,
        opportunities,
        amount: amount.toLocaleString("en-US", {
          minimumFractionDigits: 2,
          maximumFractionDigits: 2,
        }),
        expiresAt: null,
        reservedDuration: null,
      },
      brandLogo?.value,
    );
    const ticketLabel = ticketNumbers
      .slice(0, 4)
      .map((number) => number.replace(/\D/g, ""))
      .filter(Boolean)
      .join("-");
    const extraCount = Math.max(0, ticketNumbers.length - 4);
    const raffleLabel = raffle.editionNumber ?? "sin-numero";
    const fileName = `ticket-participacion-rifa-${raffleLabel}-${ticketLabel}${extraCount ? `-mas-${extraCount}` : ""}.jpg`;

    return reply
      .header("Content-Type", "image/jpeg")
      .header("Content-Disposition", `attachment; filename="${fileName}"`)
      .header("Cache-Control", "private, no-store")
      .send(rendered.buffer);
  });

  server.get("/admin/raffles/:raffleId/overview", { preHandler: [server.authenticate] }, async (request, reply) => {
    const paramsSchema = z.object({
      raffleId: z.coerce.number().int().positive(),
    });
    try {
      const { raffleId } = paramsSchema.parse(request.params);
      const [overview, messagingCost] = await Promise.all([
        ticketSaleService.getRaffleOverviewAdmin(rafflePrisma, raffleId),
        getRaffleMetaMessagingCostOverview({
          rafflePrisma,
          storePrisma,
          raffleId,
        }),
      ]);
      if (!overview) {
        return reply.status(404).send({ message: "Raffle not found" });
      }
      return { ...overview, messagingCost };
    } catch (error: any) {
      if (error?.issues) {
        return reply.status(400).send({
          message: "Validation error",
          errors: error.issues,
        });
      }
      throw error;
    }
  });

  server.post("/admin/raffles/:raffleId/participations", { preHandler: [server.authenticate] }, async (request, reply) => {
    const paramsSchema = z.object({
      raffleId: z.coerce.number().int().positive(),
    });
    const bodySchema = z.object({
      tickets: z
        .array(z.string().regex(/^\d+$/, "Ticket numbers must be numeric"))
        .min(1, "At least one ticket is required"),
      customerName: z.string().trim().min(2).max(120),
      customerPhone: customerPhoneSchema,
      customerState: z.string().trim().max(80).nullable().optional(),
      couponCode: z.string().trim().min(1).max(40).nullable().optional(),
      origin: z.nativeEnum(TicketSaleOrigin).optional(),
    });

    try {
      const actor = await requireAdminActor(server, request, reply);
      if (!actor) return;
      const { raffleId } = paramsSchema.parse(request.params);
      const body = bodySchema.parse(request.body);
      const reservation = await ticketSaleService.reserveTickets(
        rafflePrisma,
        storePrisma,
        {
          ...body,
          raffleId,
          paymentMethod: "TRANSFER",
          administrativeOverride: true,
          actor,
        },
      );
      const participation = await ticketSaleService.getParticipationAdmin(
        rafflePrisma,
        reservation.reservationId,
      );
      return reply.status(201).send({
        ...participation,
        participationUrl: reservation.participationUrl ?? null,
      });
    } catch (error: any) {
      if (error?.issues) {
        return reply.status(400).send({
          message: "Validation error",
          errors: error.issues,
        });
      }
      if (error instanceof TicketAvailabilityConflictError) {
        return reply.status(409).send({
          message: "Uno o más boletos ya no están disponibles.",
          code: "TICKETS_UNAVAILABLE",
          ticketNumbers: error.ticketNumbers,
        });
      }
      if (error instanceof RaffleCouponError) {
        return reply.status(400).send({
          message: error.message,
          code: "RAFFLE_COUPON_INVALID",
        });
      }
      if (error?.message === "INVALID_TICKET_NUMBERS") {
        return reply.status(400).send({
          message: "Uno o más números no pertenecen a esta rifa.",
        });
      }
      if (error?.message === "RAFFLE_UNAVAILABLE") {
        return reply.status(409).send({
          message: "La rifa ya no admite participaciones.",
        });
      }
      throw error;
    }
  });

  server.patch("/admin/participations/:participationId/status", { preHandler: [server.authenticate] }, async (request, reply) => {
    const schema = z.object({ paymentStatus: z.enum(["PAID", "CANCELLED"]) });
    try {
      const actor = await requireAdminActor(server, request, reply);
      if (!actor) return;
      const { participationId } = request.params as { participationId: string };
      const { paymentStatus } = schema.parse(request.body);
      const participation = await ticketSaleService.updateParticipationStatus(
        rafflePrisma,
        participationId,
        paymentStatus,
        actor,
      );
      if (!participation) return reply.status(409).send({ message: "La participación ya no está pendiente." });
      return attachWhatsappLogs(participation);
    } catch (error: any) {
      if (error?.issues) {
        return reply.status(400).send({ message: "Validation error", errors: error.issues });
      }
      if (error?.message === "MERCADOPAGO_PAYMENT_REQUIRES_WEBHOOK") {
        return reply.status(409).send({
          message: "Los pagos con tarjeta solo pueden confirmarse mediante Mercado Pago.",
        });
      }
      if (error?.message === "RAFFLE_RESULT_ALREADY_PUBLISHED") {
        return reply.status(409).send({
          message: "El resultado ya fue publicado; no es posible confirmar pagos posteriores a la rifa.",
        });
      }
      throw error;
    }
  });

  server.patch("/admin/participations/:participationId/financial-disposition", { preHandler: [server.authenticate] }, async (request, reply) => {
    const schema = z.object({
      financialStatus: z.nativeEnum(TicketFinancialStatus),
      origin: z.nativeEnum(TicketSaleOrigin),
      reason: z.enum([
        "OPERATIONAL_PROTECTION",
        "PAYMENT_NOT_RECEIVED",
        "DATA_ENTRY_ERROR",
        "DUPLICATE",
        "REFUND_OR_RETURN",
        "OTHER",
      ]).nullable().optional(),
      note: z.string().trim().max(500).nullable().optional(),
    });
    try {
      const actor = await requireAdminActor(server, request, reply);
      if (!actor) return;
      const { participationId } = request.params as { participationId: string };
      const body = schema.parse(request.body);
      const participation = await ticketSaleService.updateParticipationFinancialDisposition(
        rafflePrisma,
        participationId,
        body,
        actor,
      );
      if (!participation) {
        return reply.status(404).send({ message: "Raffle participation not found" });
      }
      return attachWhatsappLogs(participation);
    } catch (error: any) {
      if (error?.issues) {
        return reply.status(400).send({ message: "Validation error", errors: error.issues });
      }
      if (error?.message === "FINANCIAL_STATUS_REASON_REQUIRED") {
        return reply.status(400).send({
          message: "Debes seleccionar un motivo para marcar la participación como no reconocida.",
        });
      }
      if (error?.message === "OPERATIONAL_PROTECTION_MUST_BE_NOT_RECOGNIZED") {
        return reply.status(400).send({
          message: "Una protección operativa solo puede tener un estado financiero no reconocido.",
        });
      }
      if (error?.message === "FINANCIAL_STATUS_WINNER_REQUIRES_REVIEW") {
        return reply.status(409).send({
          message: "La participación está vinculada a un premio publicado; requiere una revisión explícita del resultado.",
        });
      }
      throw error;
    }
  });

  server.post("/admin/participations/:participationId/revert-payment-confirmation", { preHandler: [server.authenticate] }, async (request, reply) => {
    try {
      const actor = await requireAdminActor(server, request, reply);
      if (!actor) return;
      const { participationId } = request.params as { participationId: string };
      const participation = await ticketSaleService.revertPaymentConfirmation(
        rafflePrisma,
        storePrisma,
        participationId,
        actor,
      );
      if (!participation) {
        return reply.status(409).send({
          message: "La participación ya no está pagada o no puede revertirse.",
        });
      }
      return attachWhatsappLogs(participation);
    } catch (error: any) {
      if (error?.message === "PARTICIPATION_NOT_FULLY_PAID") {
        return reply.status(409).send({
          message: "La participación no está completamente pagada; no se puede revertir como un solo apartado.",
        });
      }
      if (error?.message === "MERCADOPAGO_PAYMENT_CONFIRMATION_CANNOT_BE_REVERTED") {
        return reply.status(409).send({
          message: "La confirmación de Mercado Pago no puede revertirse desde Admin; debe gestionarse como devolución.",
        });
      }
      if (error?.message === "PARTICIPATION_RESERVATION_DEADLINE_PASSED") {
        return reply.status(409).send({
          message: "El plazo original del apartado ya venció; no se puede restaurar automáticamente.",
        });
      }
      if (error?.message === "RAFFLE_RESULT_ALREADY_PUBLISHED") {
        return reply.status(409).send({
          message: "Los resultados ya fueron publicados; no es posible revertir esta confirmación.",
        });
      }
      if (error?.message === "PARTICIPATION_REVERT_CONFLICT") {
        return reply.status(409).send({
          message: "La participación cambió mientras se revertía. Actualiza la pantalla e inténtalo nuevamente.",
        });
      }
      throw error;
    }
  });

  server.post("/admin/participations/:participationId/cancel-paid", { preHandler: [server.authenticate] }, async (request, reply) => {
    const schema = z.object({
      reason: z.enum([
        "OPERATIONAL_PROTECTION",
        "PAYMENT_NOT_RECEIVED",
        "DATA_ENTRY_ERROR",
        "DUPLICATE",
        "REFUND_OR_RETURN",
        "OTHER",
      ]),
      note: z.string().trim().max(500).nullable().optional(),
    }).superRefine((body, context) => {
      if (["OTHER", "REFUND_OR_RETURN"].includes(body.reason) && !body.note?.trim()) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["note"],
          message: "Escribe una nota para documentar este motivo.",
        });
      }
    });

    try {
      const actor = await requireAdminActor(server, request, reply);
      if (!actor) return;
      let body: z.infer<typeof schema>;
      try {
        body = schema.parse(request.body);
      } catch (error: any) {
        if (error?.issues) {
          return reply.status(400).send({
            message: "Validation error",
            errors: error.issues,
          });
        }
        throw error;
      }

      const { participationId } = request.params as { participationId: string };
      const participation = await ticketSaleService.cancelPaidTransferParticipation(
        rafflePrisma,
        participationId,
        body,
        actor,
      );
      if (!participation) {
        return reply.status(409).send({
          message: "La participación ya no está disponible para cancelarse.",
        });
      }
      return attachWhatsappLogs(participation);
    } catch (error: any) {
      if (error?.message === "PARTICIPATION_NOT_FULLY_PAID") {
        return reply.status(409).send({
          message: "Solo se pueden cancelar participaciones completamente pagadas desde esta acción.",
        });
      }
      if (error?.message === "MERCADOPAGO_PAYMENT_CANCELLATION_REQUIRES_REFUND") {
        return reply.status(409).send({
          message: "Los pagos de Mercado Pago deben cancelarse mediante una devolución.",
        });
      }
      if (error?.message === "FINANCIAL_RECONCILIATION_REQUIRED") {
        return reply.status(409).send({
          message: "Antes de liberar los boletos, marca la operación como No reconocida y registra el motivo financiero.",
        });
      }
      if (error?.message === "RAFFLE_RESULT_ALREADY_PUBLISHED") {
        return reply.status(409).send({
          message: "Los resultados ya fueron publicados; no se puede cancelar esta participación.",
        });
      }
      if (error?.message === "PARTICIPATION_CANCEL_CONFLICT") {
        return reply.status(409).send({
          message: "La participación cambió mientras se cancelaba. Actualiza la pantalla e inténtalo nuevamente.",
        });
      }
      throw error;
    }
  });

  server.post("/admin/participations/:participationId/restore", { preHandler: [server.authenticate] }, async (request, reply) => {
    try {
      const actor = await requireAdminActor(server, request, reply);
      if (!actor) return;
      const { participationId } = request.params as { participationId: string };
      const participation = await ticketSaleService.restoreParticipation(
        rafflePrisma,
        storePrisma,
        participationId,
        actor,
      );
      if (!participation) {
        return reply.status(409).send({
          message: "La participación ya no está cancelada o no puede restaurarse.",
        });
      }
      return attachWhatsappLogs(participation);
    } catch (error: any) {
      if (error instanceof TicketAvailabilityConflictError) {
        return reply.status(409).send({
          message: `No se puede restaurar: ${error.ticketNumbers.length === 1 ? "el boleto" : "los boletos"} ${error.ticketNumbers.join(", ")} ${error.ticketNumbers.length === 1 ? "ya no está disponible" : "ya no están disponibles"}.`,
          code: "TICKETS_UNAVAILABLE",
          ticketNumbers: error.ticketNumbers,
        });
      }
      if (error?.message === "RAFFLE_RESULT_ALREADY_PUBLISHED") {
        return reply.status(409).send({
          message: "Los resultados ya fueron publicados; no es posible restaurar esta participación.",
        });
      }
      if (error?.message === "MERCADOPAGO_PARTICIPATION_CANNOT_BE_RESTORED") {
        return reply.status(409).send({
          message: "Una participación de Mercado Pago no puede restaurarse como pagada sin una transacción aprobada.",
        });
      }
      if (error?.message === "PARTICIPATION_RESTORE_CONFLICT") {
        return reply.status(409).send({
          message: "La participación cambió mientras se restauraba. Actualiza la pantalla e inténtalo nuevamente.",
        });
      }
      throw error;
    }
  });

  server.post("/admin/participations/:participationId/restore-paid", { preHandler: [server.authenticate] }, async (request, reply) => {
    try {
      const actor = await requireAdminActor(server, request, reply);
      if (!actor) return;
      const { participationId } = request.params as { participationId: string };
      const participation = await ticketSaleService.restoreParticipation(
        rafflePrisma,
        storePrisma,
        participationId,
        actor,
        true,
      );
      if (!participation) {
        return reply.status(409).send({
          message: "La participación ya no está cancelada o no puede restaurarse.",
        });
      }
      return attachWhatsappLogs(participation);
    } catch (error: any) {
      if (error instanceof TicketAvailabilityConflictError) {
        return reply.status(409).send({
          message: `No se puede restaurar: ${error.ticketNumbers.length === 1 ? "el boleto" : "los boletos"} ${error.ticketNumbers.join(", ")} ${error.ticketNumbers.length === 1 ? "ya no está disponible" : "ya no están disponibles"}.`,
          code: "TICKETS_UNAVAILABLE",
          ticketNumbers: error.ticketNumbers,
        });
      }
      if (error?.message === "RAFFLE_RESULT_ALREADY_PUBLISHED") {
        return reply.status(409).send({
          message: "Los resultados ya fueron publicados; no es posible restaurar esta participación.",
        });
      }
      if (error?.message === "MERCADOPAGO_PARTICIPATION_CANNOT_BE_RESTORED") {
        return reply.status(409).send({
          message: "Una participación de Mercado Pago no puede restaurarse como pagada sin una transacción aprobada.",
        });
      }
      if (error?.message === "PARTICIPATION_RESTORE_CONFLICT") {
        return reply.status(409).send({
          message: "La participación cambió mientras se restauraba. Actualiza la pantalla e inténtalo nuevamente.",
        });
      }
      throw error;
    }
  });

  server.patch("/admin/participations/:participationId/participant", { preHandler: [server.authenticate] }, async (request, reply) => {
    const schema = z.object({
      customerName: z.string().trim().min(2).max(120),
      customerPhone: customerPhoneSchema,
      customerState: z.string().trim().max(80).nullable().optional(),
    });

    try {
      const actor = await requireAdminActor(server, request, reply);
      if (!actor) return;
      const { participationId } = request.params as { participationId: string };
      const data = schema.parse(request.body);
      const participation = await ticketSaleService.updateParticipationParticipant(
        rafflePrisma,
        participationId,
        data,
        actor,
      );
      if (!participation) {
        return reply.status(404).send({ message: "Raffle participation not found" });
      }
      return attachWhatsappLogs(participation);
    } catch (error: any) {
      if (error?.issues) {
        return reply.status(400).send({ message: "Validation error", errors: error.issues });
      }
      throw error;
    }
  });

  server.post("/admin/participations/:participationId/resend-whatsapp", { preHandler: [server.authenticate] }, async (request, reply) => {
    try {
      const actor = await requireAdminActor(server, request, reply);
      if (!actor) return;
      const { participationId } = request.params as { participationId: string };
      return await ticketSaleService.resendParticipationNotification(
        rafflePrisma,
        storePrisma,
        participationId,
        actor,
      );
    } catch (error: any) {
      if (error?.statusCode) {
        return reply.status(error.statusCode).send({ message: error.message });
      }
      throw error;
    }
  });

  server.post("/admin/participations/:participationId/private-link", { preHandler: [server.authenticate] }, async (request, reply) => {
    try {
      const actor = await requireAdminActor(server, request, reply);
      if (!actor) return;
      const { participationId } = request.params as { participationId: string };
      let body: { scope?: "PARTICIPATION" | "CONSOLIDATED" };
      try {
        body = z.object({
          scope: z.enum(["PARTICIPATION", "CONSOLIDATED"]).optional(),
        }).parse(request.body ?? {});
      } catch (error: any) {
        if (error?.issues) {
          return reply.status(400).send({
            message: "Validation error",
            errors: error.issues,
          });
        }
        throw error;
      }
      return await generateParticipationPrivateLink({
        rafflePrisma,
        participationId,
        scope: body.scope,
        actor,
      });
    } catch (error: any) {
      if (error?.statusCode) {
        return reply.status(error.statusCode).send({ message: error.message });
      }
      throw error;
    }
  });

  server.post("/admin/participations/:participationId/private-link/send", { preHandler: [server.authenticate] }, async (request, reply) => {
    try {
      const actor = await requireAdminActor(server, request, reply);
      if (!actor) return;
      const { participationId } = request.params as { participationId: string };
      let body: { scope?: "PARTICIPATION" | "CONSOLIDATED" };
      try {
        body = z.object({
          scope: z.enum(["PARTICIPATION", "CONSOLIDATED"]).optional(),
        }).parse(request.body ?? {});
      } catch (error: any) {
        if (error?.issues) {
          return reply.status(400).send({
            message: "Validation error",
            errors: error.issues,
          });
        }
        throw error;
      }
      const result = await sendParticipationPrivateLink({
        rafflePrisma,
        participationId,
        scope: body.scope,
        actor,
      });
      return reply.status(202).send(result);
    } catch (error: any) {
      if (error?.statusCode) {
        return reply.status(error.statusCode).send({ message: error.message });
      }
      throw error;
    }
  });

  server.post("/admin/participations/:participationId/refund", { preHandler: [server.authenticate] }, async (request, reply) => {
    const { participationId } = request.params as { participationId: string };
    try {
      const actor = await requireAdminActor(server, request, reply);
      if (!actor) return;
      return await mpService.refundRaffleParticipation(participationId, actor);
    } catch (error: any) {
      return reply.status(error?.statusCode || 500).send({
        message: error?.message || "No se pudo devolver el pago de la participación.",
      });
    }
  });

  server.get("/admin", { preHandler: [server.authenticate] }, async (request) => {
    const { raffleId, status, search } = request.query as any;
    return ticketSaleService.getAllAdmin(rafflePrisma, {
      raffleId: raffleId ? parseInt(raffleId) : undefined,
      status: status as TicketStatus,
      search,
    });
  });

  server.get("/admin/:id", { preHandler: [server.authenticate] }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const sale = await ticketSaleService.getById(rafflePrisma, parseInt(id));
    if (!sale) return reply.status(404).send({ message: "Ticket sale not found" });
    return sale;
  });

  server.delete("/admin/:id", { preHandler: [server.authenticate] }, async (request, reply) => {
    const actor = await requireAdminActor(server, request, reply);
    if (!actor) return;
    const { id } = request.params as { id: string };
    await ticketSaleService.delete(rafflePrisma, parseInt(id), actor);
    return { success: true };
  });
}

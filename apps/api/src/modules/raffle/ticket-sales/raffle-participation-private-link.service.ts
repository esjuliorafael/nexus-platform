import { createHash } from "node:crypto";
import {
  TicketSaleOrigin,
  TicketStatus,
  type PrismaClient as RafflePrismaClient,
} from "@prisma/client-raffle";
import {
  auditActorData,
  type AuditActor,
} from "../../../utils/admin-authorization";
import {
  customerPhoneCandidates,
  normalizeCustomerPhone,
} from "../../../utils/customer-phone";
import { whatsappQueue } from "../../../queues/whatsapp.queue";
import {
  createRaffleParticipationAccess,
  revokeRaffleParticipationAccess,
} from "./raffle-participation-access.service";
import {
  finalizeManualParticipationLinkDelivery,
  getManualParticipationLinkJobId,
} from "./raffle-participation-private-link-delivery";

const hash = (value: string) =>
  createHash("sha256").update(value, "utf8").digest("hex");

type PrivateLinkScope = "PARTICIPATION" | "CONSOLIDATED" | "STATUS_ONLY";
type RequestedPrivateLinkScope = "PARTICIPATION" | "CONSOLIDATED";

async function findActiveParticipantSales(
  rafflePrisma: RafflePrismaClient,
  raffleId: number,
  phone: string,
) {
  const candidates = customerPhoneCandidates(phone);
  const sales = await rafflePrisma.ticketSale.findMany({
    where: {
      raffleId,
      origin: TicketSaleOrigin.PARTICIPANT,
      paymentStatus: { in: [TicketStatus.PAID, TicketStatus.PENDING] },
      customerPhone: { in: candidates },
    },
    orderBy: [{ reservationId: "asc" }, { ticketNumber: "asc" }],
  });
  return sales.filter(
    (sale) => normalizeCustomerPhone(sale.customerPhone) === phone,
  );
}

async function resolveParticipation(
  rafflePrisma: RafflePrismaClient,
  participationId: string,
  requestedScope?: RequestedPrivateLinkScope,
) {
  const holdMatch = /^hold-([0-9a-f-]{36})$/i.exec(participationId);
  if (holdMatch) {
    const hold = await rafflePrisma.rafflePaymentHold.findUnique({
      where: { id: holdMatch[1] },
    });
    if (!hold || hold.promotedReservationId) {
      throw Object.assign(new Error("No se encontró el intento de pago."), {
        statusCode: 404,
      });
    }
    const phone = normalizeCustomerPhone(hold.customerPhone);
    if (!phone) {
      throw Object.assign(
        new Error("Actualiza el teléfono del participante antes de compartir el enlace."),
        { statusCode: 400 },
      );
    }
    const raffle = await rafflePrisma.raffle.findUnique({
      where: { id: hold.raffleId },
      select: { title: true },
    });
    if (!raffle) {
      throw Object.assign(new Error("No se encontró la rifa."), {
        statusCode: 404,
      });
    }
    const activeSales = requestedScope === "CONSOLIDATED"
      ? await findActiveParticipantSales(rafflePrisma, hold.raffleId, phone)
      : [];
    if (requestedScope === "CONSOLIDATED" && !activeSales.length) {
      throw Object.assign(
        new Error("No hay participaciones vigentes para consolidar."),
        { statusCode: 409 },
      );
    }
    const scope = requestedScope === "CONSOLIDATED"
      ? "CONSOLIDATED" as const
      : "STATUS_ONLY" as const;
    return {
      sales: [],
      activeSales,
      phone,
      customerName: activeSales[0]?.customerName || hold.customerName || "participante",
      raffleId: hold.raffleId,
      raffleName: raffle.title,
      scope,
      accessParticipationId:
        scope === "CONSOLIDATED"
          ? `lookup-${hash(phone)}`
          : `status-hold:${hold.id}`,
    };
  }

  const legacyMatch = /^sale-(\d+)$/.exec(participationId);
  const sales = await rafflePrisma.ticketSale.findMany({
    where: legacyMatch
      ? { id: Number(legacyMatch[1]) }
      : { reservationId: participationId },
    orderBy: { ticketNumber: "asc" },
  });

  if (!sales.length) {
    throw Object.assign(new Error("No se encontró la participación."), {
      statusCode: 404,
    });
  }
  if (sales.some((sale) => sale.origin !== TicketSaleOrigin.PARTICIPANT)) {
    throw Object.assign(
      new Error("No se puede compartir un enlace para una protección operativa."),
      { statusCode: 409 },
    );
  }

  const phone = normalizeCustomerPhone(sales[0].customerPhone);
  if (!phone) {
    throw Object.assign(
      new Error("Actualiza el teléfono del participante antes de compartir el enlace."),
      { statusCode: 400 },
    );
  }

  const raffle = await rafflePrisma.raffle.findUnique({
    where: { id: sales[0].raffleId },
    select: { title: true },
  });
  if (!raffle) {
    throw Object.assign(new Error("No se encontró la rifa."), {
      statusCode: 404,
    });
  }

  const participationSales = sales.filter(
    (sale) =>
      sale.paymentStatus === TicketStatus.PAID ||
      sale.paymentStatus === TicketStatus.PENDING,
  );
  const activeSales = requestedScope === "CONSOLIDATED"
    ? await findActiveParticipantSales(rafflePrisma, sales[0].raffleId, phone)
    : participationSales;
  if (requestedScope === "CONSOLIDATED" && !activeSales.length) {
    throw Object.assign(
      new Error("No hay participaciones vigentes para consolidar."),
      { statusCode: 409 },
    );
  }
  const scope: PrivateLinkScope = requestedScope === "CONSOLIDATED"
    ? "CONSOLIDATED"
    : requestedScope === "PARTICIPATION" && participationSales.length
      ? "PARTICIPATION"
      : requestedScope === "PARTICIPATION" || !participationSales.length
        ? "STATUS_ONLY"
        : "CONSOLIDATED";
  return {
    sales,
    activeSales,
    phone,
    customerName: sales[0].customerName || "participante",
    raffleId: sales[0].raffleId,
    raffleName: raffle.title,
    scope,
    accessParticipationId:
      scope === "CONSOLIDATED"
        ? `lookup-${hash(phone)}`
        : scope === "PARTICIPATION"
          ? `participation:${participationId}`
          : `status-sale:${participationId}`,
  };
}

async function recordPrivateLinkEvent(params: {
  rafflePrisma: RafflePrismaClient;
  participationId: string;
  raffleId: number;
  eventType: string;
  message: string;
  actor: AuditActor;
  expiresAt: Date;
  ticketNumbers: string[];
  scope: PrivateLinkScope;
}) {
  return params.rafflePrisma.raffleParticipationEvent.create({
    data: {
      participationId: params.participationId,
      raffleId: params.raffleId,
      eventType: params.eventType,
      message: params.message,
      ...auditActorData(params.actor),
      metadata: {
        expiresAt: params.expiresAt.toISOString(),
        ticketNumbers: params.ticketNumbers,
        linkScope: params.scope,
      },
    },
  });
}

export async function generateParticipationPrivateLink(params: {
  rafflePrisma: RafflePrismaClient;
  participationId: string;
  scope?: RequestedPrivateLinkScope;
  actor: AuditActor;
}) {
  const target = await resolveParticipation(
    params.rafflePrisma,
    params.participationId,
    params.scope,
  );
  const access = await createRaffleParticipationAccess({
    rafflePrisma: params.rafflePrisma,
    raffleId: target.raffleId,
    participationId: target.accessParticipationId,
    phone: target.phone,
  });

  try {
    await recordPrivateLinkEvent({
      rafflePrisma: params.rafflePrisma,
      participationId: params.participationId,
      raffleId: target.raffleId,
      eventType: "PRIVATE_LINK_GENERATED",
      message:
        target.scope === "CONSOLIDATED"
          ? "Se generó un enlace consolidado a las participaciones vigentes."
          : target.scope === "PARTICIPATION"
            ? "Se generó un enlace privado para esta participación."
            : "Se generó un enlace de estado sin números de boleto.",
      actor: params.actor,
      expiresAt: access.expiresAt,
      ticketNumbers: target.activeSales.map((sale) => sale.ticketNumber),
      scope: target.scope,
    });
  } catch (error) {
    await revokeRaffleParticipationAccess(params.rafflePrisma, access.token);
    throw error;
  }

  return {
    url: access.url,
    expiresAt: access.expiresAt.toISOString(),
    scope: target.scope,
  };
}

export async function sendParticipationPrivateLink(params: {
  rafflePrisma: RafflePrismaClient;
  participationId: string;
  scope?: RequestedPrivateLinkScope;
  actor: AuditActor;
}) {
  const target = await resolveParticipation(
    params.rafflePrisma,
    params.participationId,
    params.scope,
  );
  if (target.scope === "STATUS_ONLY") {
    throw Object.assign(
      new Error("Las operaciones no concretadas solo permiten compartir un enlace de estado."),
      { statusCode: 409 },
    );
  }
  if (!target.activeSales.length) {
    throw Object.assign(
      new Error("No hay boletos vigentes para enviar en este enlace."),
      { statusCode: 409 },
    );
  }
  const access = await createRaffleParticipationAccess({
    rafflePrisma: params.rafflePrisma,
    raffleId: target.raffleId,
    participationId: target.accessParticipationId,
    phone: target.phone,
  });

  let requestEvent: { id: number } | null = null;
  try {
    requestEvent = await recordPrivateLinkEvent({
      rafflePrisma: params.rafflePrisma,
      participationId: params.participationId,
      raffleId: target.raffleId,
      eventType: "PRIVATE_LINK_SEND_REQUESTED",
      message:
        target.scope === "CONSOLIDATED"
          ? "Se solicitó el envío del enlace consolidado por WhatsApp."
          : "Se solicitó el envío del enlace privado de esta participación por WhatsApp.",
      actor: params.actor,
      expiresAt: access.expiresAt,
      ticketNumbers: target.activeSales.map((sale) => sale.ticketNumber),
      scope: target.scope,
    });
    const jobData = {
      kind: "raffle-participation-link-manual" as const,
      requestEventId: requestEvent.id,
      ticketSaleId: target.activeSales[0].id,
      recipientPhone: target.phone,
      participationUrl: access.url,
      accessToken: access.token,
      customerName: target.customerName,
      raffleName: target.raffleName,
    };
    await whatsappQueue.add("raffle-participation-link-manual", jobData, {
      jobId: getManualParticipationLinkJobId(requestEvent.id),
    });
  } catch (error) {
    if (requestEvent) {
      await finalizeManualParticipationLinkDelivery({
        rafflePrisma: params.rafflePrisma,
        jobData: {
          kind: "raffle-participation-link-manual",
          requestEventId: requestEvent.id,
          ticketSaleId: target.activeSales[0].id,
          recipientPhone: target.phone,
          participationUrl: access.url,
          accessToken: access.token,
          customerName: target.customerName,
          raffleName: target.raffleName,
        },
        outcome: "FAILED",
      }).catch((finalizeError) => {
        console.error(
          "[Raffle participation link] Could not record queue failure:",
          finalizeError,
        );
      });
    } else {
      await revokeRaffleParticipationAccess(
        params.rafflePrisma,
        access.token,
      ).catch((revokeError) => {
        console.error(
          "[Raffle participation link] Could not revoke an unscheduled link:",
          revokeError,
        );
      });
    }
    throw Object.assign(
      new Error("No se pudo programar el envío del enlace privado por WhatsApp."),
      { statusCode: 503 },
    );
  }

  return {
    success: true,
    status: "queued" as const,
    expiresAt: access.expiresAt.toISOString(),
    scope: target.scope,
  };
}

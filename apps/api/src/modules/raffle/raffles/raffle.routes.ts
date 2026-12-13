import { CampaignBlocked } from "../../../services/whatsapp/campaign-preflight";
import { FastifyInstance } from "fastify";
import { z } from "zod";
import bcrypt from "bcrypt";
import { raffleService } from "./raffle.service";
import {
  TicketAvailabilityConflictError,
  ticketSaleService,
} from "../ticket-sales/ticket-sale.service";
import { RaffleCouponError } from "../coupons/raffle-coupon.service";
import {
  subscribeToAllTicketAvailability,
  subscribeToTicketAvailability,
} from "../ticket-sales/ticket-availability.events";
import {
  createRaffleSchema,
  isClosedRaffleUniverse,
  updateRaffleSchema,
  updateRafflePublicationSchema,
  updateRaffleFeaturedSchema,
  reorderFeaturedRafflesSchema,
  updateRaffleStatusSchema,
  validateParticipationWindow,
} from "./raffle.schema";
import {
  canParticipateInRaffle,
  getRaffleParticipationState,
  toPublicRaffle,
} from "./raffle-access";
import { rafflePaymentHoldService } from "../ticket-sales/raffle-payment-hold.service";
import {
  reconcileRaffleOpeningNotifications,
  scheduleRaffleOpeningSubscription,
} from "../../../services/raffle-opening-notification.service";
import {
  customerPhoneCandidates,
  customerPhoneSchema,
  normalizeCustomerPhone,
} from "../../../utils/customer-phone";
import {
  auditActorData,
  requireAdminActor,
  type AuditActor,
} from "../../../utils/admin-authorization";
import { raffleResultService } from "./raffle-result.service";
import { raffleResultCommunicationService } from "./raffle-result-communication.service";
import { raffleDrawReminderService } from "./raffle-draw-reminder.service";
import { raffleInvitationCampaignService } from "./raffle-invitation-campaign.service";
import { raffleParticipantCouponService } from "./raffle-participant-coupon.service";
import {
  raffleCommunicationTestService,
  type RaffleCommunicationTestKind,
} from "./raffle-communication-test.service";
import { getRaffleParticipationAccess } from "../ticket-sales/raffle-participation-access.service";
import {
  createParticipationLookupAccess,
  requestParticipationLookup,
  verifyParticipationLookup,
} from "../ticket-sales/raffle-participation-lookup.service";
import { isSharedParticipationPriceSupported } from "../ticket-sales/shared-participation";

const recordRaffleActivity = async (
  prisma: any,
  raffleId: number,
  eventType: string,
  message: string,
  actor: AuditActor,
  metadata?: Record<string, unknown>,
  previousState?: Record<string, unknown>,
  nextState?: Record<string, unknown>,
) =>
  prisma.raffleResultEvent.create({
    data: {
      raffleId,
      eventType,
      message,
      ...auditActorData(actor),
      metadata: metadata as any,
      previousState: previousState as any,
      nextState: nextState as any,
    },
  });

const reserveTicketsBodySchema = z.object({
  tickets: z
    .array(z.string().regex(/^\d+$/, "Ticket numbers must be numeric"))
    .min(1, "At least one ticket is required"),
  customerName: z.string().min(1),
  customerPhone: customerPhoneSchema,
  customerState: z.string().optional(),
  paymentMethod: z
    .enum(["TRANSFER", "MERCADOPAGO"])
    .optional()
    .default("TRANSFER"),
  couponCode: z.string().trim().min(1).max(40).optional(),
  earlyAccessToken: z.string().min(1).optional(),
  marketingConsent: z.boolean().optional().default(false),
  participationMode: z.enum(["FULL", "SHARED"]).optional().default("FULL"),
});

const earlyAccessBodySchema = z.object({
  code: z.string().trim().min(4).max(64),
});

const openingReminderBodySchema = z.object({
  phone: customerPhoneSchema,
});

const participationLookupRequestSchema = z.object({
  phone: customerPhoneSchema,
});

const participationLookupVerifySchema = z.object({
  phone: customerPhoneSchema,
  code: z
    .string()
    .trim()
    .regex(/^\d{6}$/),
});

const convertPaymentHoldSchema = z.object({
  customerPhone: customerPhoneSchema,
});

const raffleResultParamsSchema = z.object({
  id: z.coerce.number().int().positive(),
});

const rafflePrizeResultDraftParamsSchema = raffleResultParamsSchema.extend({
  prizeId: z.coerce.number().int().positive(),
});

const rafflePrizeResultDraftBodySchema = z.object({
  referenceNumber: z
    .string()
    .trim()
    .regex(/^\d{1,20}$/),
});

const raffleResultBodySchema = z
  .object({
    results: z
      .array(
        z.object({
          prizeId: z.coerce.number().int().positive(),
          referenceNumber: z
            .string()
            .trim()
            .regex(/^\d{3,20}$/),
        }),
      )
      .min(1)
      .max(10),
  })
  .superRefine(({ results }, context) => {
    const prizeIds = results.map((result) => result.prizeId);
    if (new Set(prizeIds).size !== prizeIds.length) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["results"],
        message: "Cada premio debe aparecer una sola vez.",
      });
    }
  });

const raffleResultCampaignBodySchema = z.object({
  audience: z.enum(["WINNERS", "PARTICIPANTS"]),
});

const raffleDrawReminderScheduleBodySchema = z.object({
  scheduledFor: z.string().datetime(),
});

const raffleResultCampaignParamsSchema = z.object({
  id: z.coerce.number().int().positive(),
  campaignId: z.string().uuid(),
});

const raffleInvitationQuerySchema = z.object({
  audienceId: z.string().uuid().optional(),
  audiencePreset: z
    .enum(["PAID_PARTICIPANTS", "AUTHORIZED_PARTICIPANTS"])
    .optional(),
  frequencyWindowDays: z.coerce.number().int().min(0).max(365).default(0),
});

const raffleInvitationCampaignBodySchema = z.object({
  audienceId: z.string().uuid().nullable().optional(),
  audiencePreset: z
    .enum(["PAID_PARTICIPANTS", "AUTHORIZED_PARTICIPANTS"])
    .optional(),
  frequencyWindowDays: z.number().int().min(0).max(365).default(0),
});

const raffleParticipantCouponCampaignBodySchema = z.object({
  couponId: z.coerce.number().int().positive(),
  purpose: z.enum(["DATE_CHANGE", "SEASONAL_PROMOTION", "OTHER"]),
  message: z.string().trim().min(1).max(280),
  instructions: z.string().trim().max(240).optional(),
});

const raffleCommunicationTestParamsSchema = raffleResultParamsSchema.extend({
  kind: z.enum([
    "DRAW_REMINDER",
    "DATE_CHANGE",
    "RAFFLE_INVITATION",
    "PARTICIPANT_COUPON",
  ]),
});

const rafflePrizeFulfillmentParamsSchema = z.object({
  id: z.coerce.number().int().positive(),
  prizeId: z.coerce.number().int().positive(),
});

const rafflePrizeFulfillmentBodySchema = z.object({
  status: z.enum([
    "PENDING_CONTACT",
    "CONTACTED",
    "DELIVERY_COORDINATED",
    "DELIVERED",
    "NOT_CLAIMED",
    "NOT_APPLICABLE",
  ]),
  notes: z.string().trim().max(1000).optional().nullable(),
});

const getSseHeaders = (origin?: string) => ({
  "Content-Type": "text/event-stream",
  "Cache-Control": "no-cache, no-transform",
  Connection: "keep-alive",
  "X-Accel-Buffering": "no",
  ...(origin
    ? {
        "Access-Control-Allow-Origin": origin,
        "Access-Control-Allow-Credentials": "true",
        Vary: "Origin",
      }
    : {}),
});

export async function raffleRoutes(server: FastifyInstance) {
  // Safe access to prisma
  const getPrisma = () => {
    if (!server.rafflePrisma) {
      throw new Error(
        "Raffle Prisma client is not initialized. Is RAFFLE_ENABLED=true?",
      );
    }
    return server.rafflePrisma;
  };

  // Public Routes
  server.get("/", async () => {
    return raffleService.getAllActive(getPrisma());
  });

  server.get("/catalog", async () => {
    return raffleService.getAllActive(getPrisma(), { catalogOnly: true });
  });

  server.get("/results/recent", async () => {
    return raffleService.getRecentResults(getPrisma());
  });

  server.get(
    "/admin/:id/communication-test-target",
    { preHandler: [server.authenticate] },
    async (request, reply) => {
      try {
        const actor = await requireAdminActor(server, request, reply);
        if (!actor) return;
        const { id } = raffleResultParamsSchema.parse(request.params);
        const exists = await getPrisma().raffle.findUnique({
          where: { id },
          select: { id: true },
        });
        if (!exists)
          return reply.status(404).send({ message: "La rifa no existe." });
        return await raffleCommunicationTestService.getTarget(
          server.storePrisma,
        );
      } catch (error: any) {
        if (error?.issues) {
          return reply.status(400).send({
            message: "Validation error",
            errors: error.issues,
          });
        }
        throw error;
      }
    },
  );

  server.post(
    "/admin/:id/communication-test/:kind",
    { preHandler: [server.authenticate] },
    async (request, reply) => {
      try {
        const actor = await requireAdminActor(server, request, reply);
        if (!actor) return;
        const { id, kind } = raffleCommunicationTestParamsSchema.parse(
          request.params,
        );
        const input =
          kind === "PARTICIPANT_COUPON"
            ? raffleParticipantCouponCampaignBodySchema.parse(request.body)
            : {};
        return await raffleCommunicationTestService.enqueue(
          getPrisma(),
          server.storePrisma,
          id,
          kind as RaffleCommunicationTestKind,
          input,
        );
      } catch (error: any) {
        if (error instanceof CampaignBlocked) {
          return reply.status(409).send({ code: error.code, message: error.message });
        }
        if (error?.issues) {
          return reply.status(400).send({
            message: "Validation error",
            errors: error.issues,
          });
        }
        const errors: Record<string, { status: number; message: string }> = {
          RAFFLE_NOT_FOUND: { status: 404, message: "La rifa no existe." },
          NO_ACTIVE_SUPERADMIN: {
            status: 409,
            message: "No hay un superadmin activo para recibir la prueba.",
          },
          MULTIPLE_ACTIVE_SUPERADMINS: {
            status: 409,
            message:
              "Hay más de un superadmin activo; no se enviará la prueba a un destino ambiguo.",
          },
          SUPERADMIN_PHONE_MISSING: {
            status: 409,
            message: "Agrega un teléfono al perfil del superadmin.",
          },
          SUPERADMIN_PHONE_INVALID: {
            status: 409,
            message: "El teléfono del superadmin no tiene un formato válido.",
          },
          RAFFLE_TEST_MARKETING_CONSENT_REQUIRED: {
            status: 409,
            message:
              "El teléfono del superadmin no tiene consentimiento para recibir promociones por WhatsApp.",
          },
          RAFFLE_DRAW_DATE_MISSING: {
            status: 409,
            message:
              "Configura la fecha de la rifa antes de probar este aviso.",
          },
          RAFFLE_DRAW_REMINDER_TEMPLATE_MISSING: {
            status: 409,
            message:
              "Configura la plantilla de recordatorio antes de probarla.",
          },
          RAFFLE_INVITATION_TEMPLATE_MISSING: {
            status: 409,
            message: "Configura la plantilla de invitación antes de probarla.",
          },
          RAFFLE_INVITATION_DESCRIPTION_MISSING: {
            status: 409,
            message:
              "Completa la descripción breve de la rifa antes de probarla.",
          },
          RAFFLE_INVITATION_UNAVAILABLE: {
            status: 409,
            message:
              "La invitación solo está disponible antes de que cierre la participación.",
          },
          RAFFLE_EARLY_ACCESS_NOT_CONFIGURED: {
            status: 409,
            message:
              "Configura el acceso anticipado antes de probar esta invitación.",
          },
          RAFFLE_EARLY_ACCESS_CODE_REENTRY_REQUIRED: {
            status: 409,
            message:
              "El código anterior no se puede recuperar. Asigna uno nuevo para incluirlo en la invitación de acceso anticipado.",
          },
          RAFFLE_EARLY_ACCESS_TEMPLATE_CODE_VARIABLE_MISSING: {
            status: 409,
            message:
              "La plantilla de acceso anticipado debe incluir {{access_code}}.",
          },
          RAFFLE_ACCESS_CODE_KEY_UNAVAILABLE: {
            status: 503,
            message:
              "Configura una clave de cifrado estable para preparar el código de acceso anticipado.",
          },
          RAFFLE_ACCESS_CODE_DECRYPTION_FAILED: {
            status: 503,
            message:
              "No se pudo descifrar el código de acceso anticipado. Verifica que la clave de cifrado no haya cambiado.",
          },
          RAFFLE_PARTICIPANT_COUPON_TEMPLATE_MISSING: {
            status: 409,
            message: "Configura la plantilla de cupón antes de probarla.",
          },
          RAFFLE_PARTICIPANT_COUPON_NOT_AVAILABLE: {
            status: 409,
            message: "El cupón ya no está activo o vigente para esta rifa.",
          },
          RAFFLE_PARTICIPANT_COUPON_EXHAUSTED: {
            status: 409,
            message: "El cupón ya alcanzó su límite de uso.",
          },
          RAFFLE_PARTICIPANT_COUPON_MESSAGE_INVALID: {
            status: 400,
            message: "Escribe un mensaje válido de hasta 280 caracteres.",
          },
          RAFFLE_PARTICIPANT_COUPON_INSTRUCTIONS_INVALID: {
            status: 400,
            message: "Las instrucciones pueden tener hasta 240 caracteres.",
          },
        };
        const mapped = errors[error?.message];
        if (mapped) {
          return reply.status(mapped.status).send({
            message: mapped.message,
            code: error.message,
          });
        }
        throw error;
      }
    },
  );

  server.get("/ticket-availability/events", async (request, reply) => {
    reply.hijack();
    reply.raw.writeHead(200, getSseHeaders(request.headers.origin));
    reply.raw.write("event: ready\ndata: {}\n\n");

    const unsubscribe = subscribeToAllTicketAvailability((event) => {
      reply.raw.write(
        `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
      );
    });
    const heartbeat = setInterval(
      () => reply.raw.write(": keepalive\n\n"),
      25_000,
    );

    request.raw.on("close", () => {
      clearInterval(heartbeat);
      unsubscribe();
    });
  });

  server.post(
    "/:id/early-access",
    {
      config: {
        rateLimit: {
          max: 5,
          timeWindow: "10 minutes",
        },
      },
    },
    async (request, reply) => {
      const raffleId = Number((request.params as { id: string }).id);
      let body;
      try {
        body = earlyAccessBodySchema.parse(request.body);
      } catch (error: any) {
        if (error?.issues)
          return reply
            .status(400)
            .send({ message: "Validation error", errors: error.issues });
        throw error;
      }

      const raffle = await getPrisma().raffle.findFirst({
        where: { id: raffleId, status: "ACTIVE", published: true },
        select: {
          id: true,
          status: true,
          published: true,
          participationStartsAt: true,
          participationEndsAt: true,
          earlyAccessEnabled: true,
          earlyAccessCodeHash: true,
        },
      });
      if (!raffle)
        return reply.status(404).send({ message: "Raffle not found" });
      if (
        getRaffleParticipationState(raffle) !== "EARLY_ACCESS" ||
        !raffle.earlyAccessCodeHash
      ) {
        return reply.status(409).send({
          message: "El acceso anticipado no está disponible",
          code: "EARLY_ACCESS_UNAVAILABLE",
        });
      }

      const isValid = await bcrypt.compare(
        body.code,
        raffle.earlyAccessCodeHash,
      );
      if (!isValid) {
        return reply.status(401).send({
          message: "El código de acceso no es válido",
          code: "INVALID_EARLY_ACCESS_CODE",
        });
      }

      const secondsUntilPublicOpening = Math.max(
        60,
        Math.ceil(
          ((raffle.participationStartsAt?.getTime() ?? Date.now()) -
            Date.now()) /
            1000,
        ) + 300,
      );
      const accessToken = server.jwt.sign(
        { scope: "raffle-early-access", raffleId },
        { expiresIn: secondsUntilPublicOpening },
      );
      return {
        accessToken,
        expiresAt: raffle.participationStartsAt?.toISOString() ?? null,
      };
    },
  );

  server.post(
    "/:id/opening-reminders",
    {
      config: {
        rateLimit: {
          max: 5,
          timeWindow: "10 minutes",
        },
      },
    },
    async (request, reply) => {
      const raffleId = Number((request.params as { id: string }).id);
      if (!Number.isInteger(raffleId)) {
        return reply
          .status(400)
          .send({ message: "Identificador de rifa inválido" });
      }

      let body;
      try {
        body = openingReminderBodySchema.parse(request.body);
      } catch (error: any) {
        if (error?.issues)
          return reply
            .status(400)
            .send({ message: "Validation error", errors: error.issues });
        throw error;
      }

      const phone = body.phone;

      const raffle = await getPrisma().raffle.findFirst({
        where: { id: raffleId, status: "ACTIVE", published: true },
        select: {
          id: true,
          status: true,
          published: true,
          participationStartsAt: true,
          participationEndsAt: true,
          earlyAccessEnabled: true,
        },
      });
      if (!raffle)
        return reply.status(404).send({ message: "Raffle not found" });

      const participationState = getRaffleParticipationState(raffle);
      if (
        !raffle.participationStartsAt ||
        !["UPCOMING", "EARLY_ACCESS"].includes(participationState)
      ) {
        return reply.status(409).send({
          message:
            participationState === "CLOSED"
              ? "La participación en esta rifa ya cerró"
              : "La rifa ya está disponible",
          code: "OPENING_REMINDER_UNAVAILABLE",
        });
      }

      const existing = await getPrisma().raffleOpeningSubscription.findFirst({
        where: { raffleId, phone: { in: customerPhoneCandidates(phone) } },
      });
      const alreadyRegistered = Boolean(
        existing && ["PENDING", "PROCESSING", "SENT"].includes(existing.status),
      );

      const subscription = existing
        ? await getPrisma().raffleOpeningSubscription.update({
            where: { id: existing.id },
            data: alreadyRegistered
              ? { consentAt: new Date() }
              : { status: "PENDING", consentAt: new Date(), lastError: null },
          })
        : await getPrisma().raffleOpeningSubscription.create({
            data: {
              raffleId,
              phone,
              status: "PENDING",
            },
          });

      await scheduleRaffleOpeningSubscription(subscription.id);

      return {
        success: true,
        alreadyRegistered,
        message: alreadyRegistered
          ? "Ya registramos este número para avisarte"
          : "Te avisaremos por WhatsApp cuando la rifa esté disponible",
      };
    },
  );

  server.get(
    "/participations/:token",
    {
      config: {
        rateLimit: { max: 20, timeWindow: "10 minutes" },
      },
    },
    async (request, reply) => {
      const tokenSchema = z.object({ token: z.string().min(32).max(180) });
      try {
        const { token } = tokenSchema.parse(request.params);
        reply.header(
          "Cache-Control",
          "no-store, no-cache, must-revalidate, proxy-revalidate",
        );
        reply.header("Pragma", "no-cache");
        reply.header("Vary", "Origin");
        const access = await getRaffleParticipationAccess(getPrisma(), token);
        if (!access) {
          return reply.status(404).send({
            message:
              "La consulta privada no est\u00e1 disponible o ha vencido.",
          });
        }
        return access;
      } catch (error: any) {
        if (error?.issues) {
          return reply
            .status(400)
            .send({ message: "Validation error", errors: error.issues });
        }
        throw error;
      }
    },
  );

  server.post(
    "/:id/participation-lookup/request",
    { config: { rateLimit: { max: 5, timeWindow: "10 minutes" } } },
    async (request, reply) => {
      const raffleId = Number((request.params as { id: string }).id);
      try {
        const body = participationLookupRequestSchema.parse(request.body);
        const raffle = await getPrisma().raffle.findUnique({
          where: { id: raffleId },
          select: { id: true },
        });
        if (!raffle)
          return reply.status(404).send({ message: "Raffle not found" });
        await requestParticipationLookup({
          rafflePrisma: getPrisma(),
          storePrisma: server.storePrisma,
          raffleId,
          phone: body.phone,
        });
        return {
          accepted: true,
          message:
            "Si encontramos una participación, recibirás un enlace por WhatsApp.",
        };
      } catch (error: any) {
        if (error?.issues)
          return reply
            .status(400)
            .send({ message: "Validation error", errors: error.issues });
        return reply.status(error?.statusCode || 400).send({
          message: error?.message || "No se pudo solicitar la consulta.",
          code: error?.code,
        });
      }
    },
  );

  server.post(
    "/:id/participation-lookup/verify",
    { config: { rateLimit: { max: 10, timeWindow: "10 minutes" } } },
    async (request, reply) => {
      const raffleId = Number((request.params as { id: string }).id);
      try {
        const body = participationLookupVerifySchema.parse(request.body);
        const verified = await verifyParticipationLookup({
          rafflePrisma: getPrisma(),
          raffleId,
          phone: body.phone,
          code: body.code,
        });
        if (!verified)
          return reply.status(401).send({
            message: "El código no es válido o ya venció.",
            code: "INVALID_LOOKUP_CODE",
          });
        const access = await createParticipationLookupAccess({
          rafflePrisma: getPrisma(),
          raffleId,
          phone: verified.phone,
        });
        if (!access)
          return reply
            .status(404)
            .send({ message: "La consulta no está disponible." });
        reply.header("Cache-Control", "no-store");
        return { url: access.url, expiresAt: access.expiresAt };
      } catch (error: any) {
        if (error?.issues)
          return reply
            .status(400)
            .send({ message: "Validation error", errors: error.issues });
        throw error;
      }
    },
  );

  server.get("/:id/ticket-availability/events", async (request, reply) => {
    const { id } = request.params as { id: string };
    const raffleId = parseInt(id);
    const raffle = await raffleService.getPublicById(getPrisma(), raffleId);
    if (!raffle) return reply.status(404).send({ message: "Raffle not found" });

    reply.hijack();
    reply.raw.writeHead(200, getSseHeaders(request.headers.origin));
    reply.raw.write("event: ready\ndata: {}\n\n");

    const unsubscribe = subscribeToTicketAvailability(raffleId, (event) => {
      reply.raw.write(
        `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
      );
    });
    const heartbeat = setInterval(
      () => reply.raw.write(": keepalive\n\n"),
      25_000,
    );

    request.raw.on("close", () => {
      clearInterval(heartbeat);
      unsubscribe();
    });
  });

  server.get("/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const raffle = await raffleService.getPublicById(getPrisma(), parseInt(id));
    if (!raffle) return reply.status(404).send({ message: "Raffle not found" });
    return raffle;
  });

  server.get("/:id/occupied-tickets", async (request, reply) => {
    const { id } = request.params as { id: string };
    const raffleId = parseInt(id);
    const raffle = await raffleService.getPublicById(getPrisma(), raffleId);
    if (!raffle) return reply.status(404).send({ message: "Raffle not found" });

    const [occupied, held] = await Promise.all([
      getPrisma().ticketSale.findMany({
        where: { raffleId, paymentStatus: { in: ["PAID", "PENDING"] } },
        select: { ticketNumber: true },
      }),
      getPrisma().rafflePaymentHoldTicket.findMany({
        where: {
          raffleId,
          hold: {
            status: { in: ["ACTIVE", "PROCESSING"] },
            expiresAt: { gt: new Date() },
          },
        },
        select: { ticketNumber: true },
      }),
    ]);

    return Array.from(
      new Set([...occupied, ...held].map((entry) => entry.ticketNumber)),
    );
  });

  server.get("/:id/ticket-availability", async (request, reply) => {
    const { id } = request.params as { id: string };
    const raffleId = parseInt(id);
    const raffle = await raffleService.getPublicById(getPrisma(), raffleId);
    if (!raffle) return reply.status(404).send({ message: "Raffle not found" });

    const [occupied, held] = await Promise.all([
      getPrisma().ticketSale.findMany({
        where: { raffleId, paymentStatus: { in: ["PAID", "PENDING"] } },
        select: {
          ticketNumber: true,
          paymentStatus: true,
          participationMode: true,
          shareIndex: true,
        },
      }),
      getPrisma().rafflePaymentHoldTicket.findMany({
        where: {
          raffleId,
          hold: {
            status: { in: ["ACTIVE", "PROCESSING"] },
            expiresAt: { gt: new Date() },
          },
        },
        select: {
          ticketNumber: true,
          shareIndex: true,
          hold: { select: { participationMode: true } },
        },
      }),
    ]);
    const claimsByTicket = new Map<
      string,
      Array<{
        participationMode: "FULL" | "SHARED";
        shareIndex: 1 | 2 | null;
        status: "PAID" | "RESERVED";
      }>
    >();
    held.forEach(
      (entry: {
        ticketNumber: string;
        shareIndex: number | null;
        hold: { participationMode: "FULL" | "SHARED" };
      }) => {
        const claims = claimsByTicket.get(entry.ticketNumber) ?? [];
        claims.push({
          participationMode: entry.hold.participationMode,
          shareIndex:
            entry.shareIndex === 1 || entry.shareIndex === 2
              ? entry.shareIndex
              : null,
          status: "RESERVED",
        });
        claimsByTicket.set(entry.ticketNumber, claims);
      },
    );
    occupied.forEach(
      (sale: {
        ticketNumber: string;
        paymentStatus: "PAID" | "PENDING";
        participationMode: "FULL" | "SHARED";
        shareIndex: number | null;
      }) => {
        const claims = claimsByTicket.get(sale.ticketNumber) ?? [];
        claims.push({
          participationMode: sale.participationMode,
          shareIndex:
            sale.shareIndex === 1 || sale.shareIndex === 2
              ? sale.shareIndex
              : null,
          status: sale.paymentStatus === "PAID" ? "PAID" : "RESERVED",
        });
        claimsByTicket.set(sale.ticketNumber, claims);
      },
    );

    return Array.from(claimsByTicket, ([ticketNumber, claims]) => {
      const fullClaim = claims.find(
        (claim) => claim.participationMode === "FULL",
      );
      if (fullClaim)
        return {
          ticketNumber,
          status: fullClaim.status,
          participationMode: "FULL",
          shared: null,
        };

      const shares = claims
        .filter((claim) => claim.shareIndex === 1 || claim.shareIndex === 2)
        .map((claim) => ({
          shareIndex: claim.shareIndex as 1 | 2,
          status: claim.status,
        }))
        .sort((left, right) => left.shareIndex - right.shareIndex);
      return {
        ticketNumber,
        status: "SHARED" as const,
        participationMode: "SHARED" as const,
        shared: {
          total: 2 as const,
          occupied: shares.length,
          available: Math.max(0, 2 - shares.length),
          shares,
        },
      };
    });
  });

  server.post(
    "/:id/tickets",
    {
      config: {
        rateLimit: {
          max: 5,
          timeWindow: "1 minute",
        },
      },
    },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const raffleId = parseInt(id);
      const raffle = await raffleService.getById(getPrisma(), raffleId);
      if (!raffle)
        return reply.status(404).send({ message: "Raffle not found" });

      try {
        const body = reserveTicketsBodySchema.parse(request.body);
        let earlyAccessAuthorized = false;
        if (body.earlyAccessToken) {
          try {
            const payload = server.jwt.verify<{
              scope?: string;
              raffleId?: number;
              phone?: string;
            }>(body.earlyAccessToken);
            earlyAccessAuthorized =
              payload.scope === "raffle-early-access" &&
              payload.raffleId === raffleId &&
              (!payload.phone ||
                normalizeCustomerPhone(payload.phone) ===
                  normalizeCustomerPhone(body.customerPhone));
          } catch {
            earlyAccessAuthorized = false;
          }
        }
        if (!canParticipateInRaffle(raffle, earlyAccessAuthorized)) {
          const participationState = getRaffleParticipationState(raffle);
          return reply.status(409).send({
            message:
              participationState === "CLOSED"
                ? "La participación en esta rifa ya cerró"
                : "La participación en esta rifa todavía no está disponible",
            code:
              participationState === "CLOSED"
                ? "RAFFLE_PARTICIPATION_CLOSED"
                : "RAFFLE_PARTICIPATION_NOT_STARTED",
          });
        }
        return await ticketSaleService.reserveTickets(
          getPrisma(),
          server.storePrisma,
          {
            ...body,
            raffleId,
            earlyAccessAuthorized,
          },
        );
      } catch (error: any) {
        if (error?.issues) {
          return reply
            .status(400)
            .send({ message: "Validation error", errors: error.issues });
        }
        if (error instanceof TicketAvailabilityConflictError) {
          return reply.status(409).send({
            message: "One or more selected tickets are no longer available",
            code: "TICKETS_UNAVAILABLE",
            ticketNumbers: error.ticketNumbers,
          });
        }
        if (error instanceof RaffleCouponError) {
          return reply
            .status(400)
            .send({ message: error.message, code: "RAFFLE_COUPON_INVALID" });
        }
        if (error.message === "INVALID_TICKET_NUMBERS") {
          return reply.status(400).send({
            message: "One or more ticket numbers are invalid for this raffle",
          });
        }
        if (error.message === "RAFFLE_UNAVAILABLE") {
          return reply
            .status(409)
            .send({ message: "This raffle is not available" });
        }
        if (
          error.message === "SHARED_PARTICIPATION_DISABLED" ||
          error.message === "SHARED_PARTICIPATION_NOT_ACTIVE"
        ) {
          return reply.status(409).send({
            message:
              "La participación compartida no está disponible en esta rifa.",
            code: error.message,
          });
        }
        if (error.message === "SHARED_PARTICIPATION_PRICE_NOT_DIVISIBLE") {
          return reply.status(400).send({
            message:
              "El precio del boleto debe poder dividirse exactamente entre dos.",
            code: error.message,
          });
        }
        if (error.message === "SHARED_PARTICIPATION_COUPON_UNSUPPORTED") {
          return reply.status(400).send({
            message:
              "Los cupones todavía no aplican a participaciones compartidas.",
            code: error.message,
          });
        }
        throw error;
      }
    },
  );

  server.post(
    "/:id/payment-holds",
    {
      config: { rateLimit: { max: 8, timeWindow: "1 minute" } },
    },
    async (request, reply) => {
      const raffleId = Number((request.params as { id: string }).id);
      try {
        const body = reserveTicketsBodySchema.parse(request.body);
        if (body.paymentMethod !== "MERCADOPAGO") {
          return reply
            .status(400)
            .send({ message: "Una retención de pago requiere Mercado Pago." });
        }
        const raffle = await raffleService.getById(getPrisma(), raffleId);
        if (!raffle)
          return reply.status(404).send({ message: "Raffle not found" });
        let earlyAccessAuthorized = false;
        if (body.earlyAccessToken) {
          try {
            const payload = server.jwt.verify<{
              scope?: string;
              raffleId?: number;
              phone?: string;
            }>(body.earlyAccessToken);
            earlyAccessAuthorized =
              payload.scope === "raffle-early-access" &&
              payload.raffleId === raffleId &&
              (!payload.phone ||
                normalizeCustomerPhone(payload.phone) ===
                  normalizeCustomerPhone(body.customerPhone));
          } catch {
            earlyAccessAuthorized = false;
          }
        }
        return await rafflePaymentHoldService.create(
          getPrisma(),
          server.storePrisma,
          {
            ...body,
            raffleId,
            earlyAccessAuthorized,
          },
        );
      } catch (error: any) {
        if (error?.issues)
          return reply
            .status(400)
            .send({ message: "Validation error", errors: error.issues });
        if (error instanceof TicketAvailabilityConflictError) {
          return reply.status(409).send({
            message: "One or more selected tickets are no longer available",
            code: "TICKETS_UNAVAILABLE",
            ticketNumbers: error.ticketNumbers,
          });
        }
        if (error instanceof RaffleCouponError)
          return reply
            .status(400)
            .send({ message: error.message, code: "RAFFLE_COUPON_INVALID" });
        if (error?.message === "INVALID_TICKET_NUMBERS")
          return reply.status(400).send({
            message: "One or more ticket numbers are invalid for this raffle",
          });
        if (error?.message === "RAFFLE_UNAVAILABLE")
          return reply
            .status(409)
            .send({ message: "This raffle is not available" });
        if (
          error?.message === "SHARED_PARTICIPATION_DISABLED" ||
          error?.message === "SHARED_PARTICIPATION_NOT_ACTIVE"
        ) {
          return reply.status(409).send({
            message:
              "La participación compartida no está disponible en esta rifa.",
            code: error.message,
          });
        }
        if (error?.message === "SHARED_PARTICIPATION_PRICE_NOT_DIVISIBLE")
          return reply.status(400).send({
            message:
              "El precio del boleto debe poder dividirse exactamente entre dos.",
            code: error.message,
          });
        if (error?.message === "SHARED_PARTICIPATION_COUPON_UNSUPPORTED")
          return reply.status(400).send({
            message:
              "Los cupones todavía no aplican a participaciones compartidas.",
            code: error.message,
          });
        throw error;
      }
    },
  );

  server.post("/:id/payment-holds/:holdId/transfer", async (request, reply) => {
    const raffleId = Number((request.params as { id: string }).id);
    const { holdId } = request.params as { holdId: string };
    try {
      const body = convertPaymentHoldSchema.parse(request.body);
      return await rafflePaymentHoldService.convertToTransfer(
        getPrisma(),
        server.storePrisma,
        raffleId,
        holdId,
        body.customerPhone,
      );
    } catch (error: any) {
      if (error?.issues) {
        return reply
          .status(400)
          .send({ message: "Validation error", errors: error.issues });
      }
      return reply.status(error?.statusCode || 400).send({
        message: error?.message || "No se pudo cambiar el método de pago.",
        code: error?.code,
      });
    }
  });

  // Admin Routes
  server.get("/admin", { preHandler: [server.authenticate] }, async () => {
    return raffleService.getAllAdmin(getPrisma());
  });

  server.get(
    "/admin/:id/ticket-assignments",
    { preHandler: [server.authenticate] },
    async (request, reply) => {
      try {
        const { id } = raffleResultParamsSchema.parse(request.params);
        const raffle = await getPrisma().raffle.findUnique({
          where: { id },
          select: { id: true },
        });
        if (!raffle) {
          return reply.status(404).send({ message: "La rifa no existe." });
        }

        const assignments = await getPrisma().raffleOpportunity.findMany({
          where: { raffleId: id },
          select: {
            mainTicketNumber: true,
            extraOpportunities: true,
          },
          orderBy: { mainTicketNumber: "asc" },
        });

        return assignments.map(
          (assignment: {
            mainTicketNumber: string;
            extraOpportunities: unknown;
          }) => ({
            mainTicketNumber: assignment.mainTicketNumber,
            extraOpportunities: Array.isArray(assignment.extraOpportunities)
              ? assignment.extraOpportunities.map(String)
              : [],
          }),
        );
      } catch (error: any) {
        if (error?.issues) {
          return reply.status(400).send({
            message: "Validation error",
            errors: error.issues,
          });
        }
        throw error;
      }
    },
  );

  server.get(
    "/admin/:id/result",
    { preHandler: [server.authenticate] },
    async (request, reply) => {
      try {
        const { id } = raffleResultParamsSchema.parse(request.params);
        const result = await raffleResultService.getAdmin(getPrisma(), id);
        if (!result)
          return reply.status(404).send({ message: "Raffle not found" });
        return result;
      } catch (error: any) {
        if (error?.issues) {
          return reply.status(400).send({
            message: "Validation error",
            errors: error.issues,
          });
        }
        throw error;
      }
    },
  );

  server.post(
    "/admin/:id/result/preview",
    { preHandler: [server.authenticate] },
    async (request, reply) => {
      try {
        const actor = await requireAdminActor(server, request, reply);
        if (!actor) return;
        const { id } = raffleResultParamsSchema.parse(request.params);
        const { results } = raffleResultBodySchema.parse(request.body);
        const preview = await raffleResultService.preview(
          getPrisma(),
          id,
          results,
        );
        if (!preview)
          return reply.status(404).send({ message: "Raffle not found" });
        return preview;
      } catch (error: any) {
        if (error?.issues) {
          return reply.status(400).send({
            message: "Validation error",
            errors: error.issues,
          });
        }
        const errors: Record<string, string> = {
          INVALID_RESULT_REFERENCE:
            "Uno de los resultados oficiales no contiene las cifras necesarias.",
          RAFFLE_HAS_NO_PRIZES:
            "La rifa no tiene premios configurados para resolver.",
          INCOMPLETE_PRIZE_RESULTS:
            "Debes capturar un resultado oficial para cada lugar configurado.",
        };
        if (errors[error?.message]) {
          return reply.status(400).send({
            message: errors[error.message],
            code: error.message,
          });
        }
        throw error;
      }
    },
  );

  server.patch(
    "/admin/:id/result/drafts/:prizeId",
    { preHandler: [server.authenticate] },
    async (request, reply) => {
      try {
        const actor = await requireAdminActor(server, request, reply);
        if (!actor) return;
        const { id, prizeId } = rafflePrizeResultDraftParamsSchema.parse(
          request.params,
        );
        const { referenceNumber } = rafflePrizeResultDraftBodySchema.parse(
          request.body,
        );
        return await raffleResultService.saveDraft(
          getPrisma(),
          id,
          prizeId,
          referenceNumber,
        );
      } catch (error: any) {
        if (error?.issues) {
          return reply.status(400).send({
            message: "Validation error",
            errors: error.issues,
          });
        }
        const errors: Record<string, { status: number; message: string }> = {
          RAFFLE_PRIZE_NOT_FOUND: {
            status: 404,
            message: "El premio no pertenece a esta rifa.",
          },
          INVALID_RESULT_REFERENCE: {
            status: 400,
            message: "El resultado oficial no contiene las cifras necesarias.",
          },
          RAFFLE_RESULT_ALREADY_PUBLISHED: {
            status: 409,
            message: "Los resultados de esta rifa ya fueron publicados.",
          },
          CANCELLED_RAFFLE_RESULT: {
            status: 409,
            message: "Una rifa cancelada no puede resolverse.",
          },
        };
        const known = errors[error?.message];
        if (known) {
          return reply
            .status(known.status)
            .send({ message: known.message, code: error.message });
        }
        throw error;
      }
    },
  );

  server.post(
    "/admin/:id/result",
    { preHandler: [server.authenticate] },
    async (request, reply) => {
      try {
        const actor = await requireAdminActor(server, request, reply);
        if (!actor) return;
        const { id } = raffleResultParamsSchema.parse(request.params);
        const { results } = raffleResultBodySchema.parse(request.body);
        const result = await raffleResultService.publish(
          getPrisma(),
          id,
          results,
          actor,
        );
        return {
          raffle: toPublicRaffle(result.raffle),
          preview: result.preview,
          resultPublishedAt: result.publishedAt,
        };
      } catch (error: any) {
        if (error?.issues) {
          return reply.status(400).send({
            message: "Validation error",
            errors: error.issues,
          });
        }
        const errors: Record<string, { status: number; message: string }> = {
          INVALID_RESULT_REFERENCE: {
            status: 400,
            message:
              "Uno de los resultados oficiales no contiene las cifras necesarias.",
          },
          RAFFLE_HAS_NO_PRIZES: {
            status: 400,
            message: "La rifa no tiene premios configurados para resolver.",
          },
          INCOMPLETE_PRIZE_RESULTS: {
            status: 400,
            message:
              "Debes capturar un resultado oficial para cada lugar configurado.",
          },
          RAFFLE_NOT_FOUND: {
            status: 404,
            message: "La rifa no existe.",
          },
          RAFFLE_RESULT_ALREADY_PUBLISHED: {
            status: 409,
            message: "El resultado de esta rifa ya fue publicado.",
          },
          CANCELLED_RAFFLE_RESULT: {
            status: 409,
            message:
              "No es posible publicar el resultado de una rifa cancelada.",
          },
          RAFFLE_RESULT_PAYMENT_REVIEW: {
            status: 409,
            message:
              "El número ganador pertenece a un pago en revisión. Espera la resolución de Mercado Pago.",
          },
          SHARED_PARTICIPATION_RESULT_REVIEW: {
            status: 409,
            message:
              "Esta rifa tiene participaciones compartidas. Antes de publicar el resultado debes definir y validar el reparto de premios.",
          },
        };
        const mapped = errors[error?.message];
        if (mapped) {
          return reply.status(mapped.status).send({
            message: mapped.message,
            code: error.message,
          });
        }
        request.log.error(
          { err: error, raffleId: (request.params as { id?: string })?.id },
          "Failed to publish raffle result",
        );
        return reply.status(500).send({
          message:
            "No se pudieron publicar los resultados. Intenta nuevamente.",
          code: "RAFFLE_RESULT_PUBLISH_FAILED",
        });
      }
    },
  );

  server.get(
    "/admin/:id/result/communication",
    { preHandler: [server.authenticate] },
    async (request, reply) => {
      try {
        const { id } = raffleResultParamsSchema.parse(request.params);
        const overview = await raffleResultCommunicationService.getOverview(
          getPrisma(),
          server.storePrisma,
          id,
        );
        if (!overview) {
          return reply.status(404).send({ message: "La rifa no existe." });
        }
        return overview;
      } catch (error: any) {
        if (error?.issues) {
          return reply.status(400).send({
            message: "Validation error",
            errors: error.issues,
          });
        }
        throw error;
      }
    },
  );

  server.post(
    "/admin/:id/draw-reminder/campaign",
    { preHandler: [server.authenticate] },
    async (request, reply) => {
      try {
        const actor = await requireAdminActor(server, request, reply);
        if (!actor) return;
        const { id } = raffleResultParamsSchema.parse(request.params);
        return await raffleDrawReminderService.createCampaign(
          getPrisma(),
          server.storePrisma,
          id,
          actor,
        );
      } catch (error: any) {
        if (error instanceof CampaignBlocked) {
          return reply.status(409).send({ code: error.code, message: error.message });
        }
        if (error?.issues) {
          return reply
            .status(400)
            .send({ message: "Validation error", errors: error.issues });
        }
        const errors: Record<string, { status: number; message: string }> = {
          RAFFLE_NOT_FOUND: { status: 404, message: "La rifa no existe." },
          RAFFLE_DRAW_DATE_MISSING: {
            status: 409,
            message:
              "Configura la fecha de la rifa antes de enviar este aviso.",
          },
          RAFFLE_DRAW_REMINDER_TEMPLATE_MISSING: {
            status: 409,
            message:
              "Configura la plantilla recordatorio de la rifa antes de enviar.",
          },
        };
        const mapped = errors[error?.message];
        if (mapped)
          return reply
            .status(mapped.status)
            .send({ message: mapped.message, code: error.message });
        throw error;
      }
    },
  );

  server.post(
    "/admin/:id/date-change/campaign",
    { preHandler: [server.authenticate] },
    async (request, reply) => {
      try {
        const actor = await requireAdminActor(server, request, reply);
        if (!actor) return;
        const { id } = raffleResultParamsSchema.parse(request.params);
        return await raffleDrawReminderService.createDateChangeCampaign(
          getPrisma(),
          server.storePrisma,
          id,
          actor,
        );
      } catch (error: any) {
        if (error instanceof CampaignBlocked) {
          return reply.status(409).send({ code: error.code, message: error.message });
        }
        if (error?.issues)
          return reply
            .status(400)
            .send({ message: "Validation error", errors: error.issues });
        const messages: Record<string, string> = {
          RAFFLE_NOT_FOUND: "La rifa no existe.",
          RAFFLE_DRAW_DATE_MISSING:
            "Configura la nueva fecha de la rifa antes de enviar este aviso.",
          RAFFLE_DRAW_REMINDER_TEMPLATE_MISSING:
            "Configura la plantilla de cambio de fecha antes de enviar.",
        };
        if (messages[error?.message])
          return reply
            .status(409)
            .send({ message: messages[error.message], code: error.message });
        throw error;
      }
    },
  );

  server.post(
    "/admin/:id/date-change/schedule",
    { preHandler: [server.authenticate] },
    async (request, reply) => {
      try {
        const actor = await requireAdminActor(server, request, reply);
        if (!actor) return;
        const { id } = raffleResultParamsSchema.parse(request.params);
        const { scheduledFor } = raffleDrawReminderScheduleBodySchema.parse(
          request.body,
        );
        return await raffleDrawReminderService.scheduleDateChangeCampaign(
          getPrisma(),
          server.storePrisma,
          id,
          new Date(scheduledFor),
          actor,
        );
      } catch (error: any) {
        if (error?.issues)
          return reply
            .status(400)
            .send({ message: "Validation error", errors: error.issues });
        const messages: Record<string, string> = {
          RAFFLE_NOT_FOUND: "La rifa no existe.",
          RAFFLE_DRAW_DATE_MISSING:
            "Configura la nueva fecha de la rifa antes de programar.",
          RAFFLE_DRAW_REMINDER_TEMPLATE_MISSING:
            "Configura la plantilla de cambio de fecha antes de programar.",
          RAFFLE_DRAW_REMINDER_SCHEDULE_IN_PAST:
            "Elige una hora futura para programar el aviso.",
          RAFFLE_DRAW_REMINDER_SCHEDULE_AFTER_DRAW:
            "El aviso debe programarse antes de la nueva fecha de la rifa.",
        };
        if (messages[error?.message])
          return reply
            .status(409)
            .send({ message: messages[error.message], code: error.message });
        throw error;
      }
    },
  );

  server.post(
    "/admin/:id/date-change/close",
    { preHandler: [server.authenticate] },
    async (request, reply) => {
      try {
        const actor = await requireAdminActor(server, request, reply);
        if (!actor) return;
        const { id } = raffleResultParamsSchema.parse(request.params);
        return await raffleDrawReminderService.closeDateChangeCampaign(
          getPrisma(),
          id,
          actor,
        );
      } catch (error: any) {
        if (error?.issues)
          return reply
            .status(400)
            .send({ message: "Validation error", errors: error.issues });
        const messages: Record<string, string> = {
          RAFFLE_NOT_FOUND: "La rifa no existe.",
          RAFFLE_DATE_CHANGE_CAMPAIGN_NOT_FOUND:
            "No existe una campaña de cambio de fecha para cerrar.",
        };
        if (messages[error?.message])
          return reply
            .status(409)
            .send({ message: messages[error.message], code: error.message });
        throw error;
      }
    },
  );

  server.get(
    "/admin/:id/date-change",
    { preHandler: [server.authenticate] },
    async (request, reply) => {
      try {
        const { id } = raffleResultParamsSchema.parse(request.params);
        const overview = await raffleDrawReminderService.getDateChangeOverview(
          getPrisma(),
          server.storePrisma,
          id,
        );
        if (!overview)
          return reply.status(404).send({ message: "La rifa no existe." });
        return overview;
      } catch (error: any) {
        if (error?.issues)
          return reply
            .status(400)
            .send({ message: "Validation error", errors: error.issues });
        throw error;
      }
    },
  );

  server.get(
    "/admin/:id/participant-coupon",
    { preHandler: [server.authenticate] },
    async (request, reply) => {
      try {
        const { id } = raffleResultParamsSchema.parse(request.params);
        const overview = await raffleParticipantCouponService.getOverview(
          getPrisma(),
          server.storePrisma,
          id,
        );
        if (!overview)
          return reply.status(404).send({ message: "La rifa no existe." });
        return overview;
      } catch (error: any) {
        if (error?.issues) {
          return reply
            .status(400)
            .send({ message: "Validation error", errors: error.issues });
        }
        throw error;
      }
    },
  );

  server.post(
    "/admin/:id/participant-coupon/campaign",
    { preHandler: [server.authenticate] },
    async (request, reply) => {
      try {
        const actor = await requireAdminActor(server, request, reply);
        if (!actor) return;
        const { id } = raffleResultParamsSchema.parse(request.params);
        const input = raffleParticipantCouponCampaignBodySchema.parse(
          request.body,
        );
        return await raffleParticipantCouponService.createCampaign(
          getPrisma(),
          server.storePrisma,
          id,
          input,
          actor,
        );
      } catch (error: any) {
        if (error instanceof CampaignBlocked) {
          return reply.status(409).send({ code: error.code, message: error.message });
        }
        if (error?.issues) {
          return reply
            .status(400)
            .send({ message: "Validation error", errors: error.issues });
        }
        const errors: Record<string, { status: number; message: string }> = {
          RAFFLE_NOT_FOUND: { status: 404, message: "La rifa no existe." },
          RAFFLE_PARTICIPANT_COUPON_TEMPLATE_MISSING: {
            status: 409,
            message:
              "Configura la plantilla de cupón para participantes antes de iniciar la campaña.",
          },
          RAFFLE_PARTICIPANT_COUPON_NOT_AVAILABLE: {
            status: 409,
            message:
              "El cupón no está activo, vigente o disponible para esta rifa.",
          },
          RAFFLE_PARTICIPANT_COUPON_EXHAUSTED: {
            status: 409,
            message: "El cupón ya alcanzó su límite de uso.",
          },
          RAFFLE_PARTICIPANT_COUPON_MESSAGE_INVALID: {
            status: 400,
            message: "Escribe un mensaje válido de hasta 280 caracteres.",
          },
          RAFFLE_PARTICIPANT_COUPON_INSTRUCTIONS_INVALID: {
            status: 400,
            message: "Las instrucciones pueden tener hasta 240 caracteres.",
          },
          RAFFLE_PARTICIPANT_COUPON_USAGE_LIMIT_LOW: {
            status: 409,
            message:
              "El cupón no tiene usos suficientes para toda la audiencia elegible.",
          },
        };
        const mapped = errors[error?.message];
        if (mapped)
          return reply
            .status(mapped.status)
            .send({ message: mapped.message, code: error.message });
        throw error;
      }
    },
  );

  server.post(
    "/admin/:id/participant-coupon/campaigns/:campaignId/retry",
    { preHandler: [server.authenticate] },
    async (request, reply) => {
      try {
        const actor = await requireAdminActor(server, request, reply);
        if (!actor) return;
        const { id, campaignId } = raffleResultCampaignParamsSchema.parse(
          request.params,
        );
        return await raffleParticipantCouponService.retryFailed(
          getPrisma(),
          id,
          campaignId,
        );
      } catch (error: any) {
        if (error instanceof CampaignBlocked) {
          return reply.status(409).send({ code: error.code, message: error.message });
        }
        if (error?.issues) {
          return reply
            .status(400)
            .send({ message: "Validation error", errors: error.issues });
        }
        const errors: Record<string, { status: number; message: string }> = {
          RAFFLE_PARTICIPANT_COUPON_CAMPAIGN_NOT_FOUND: {
            status: 404,
            message: "La campaña de cupón no existe.",
          },
          NO_RETRYABLE_RECIPIENTS: {
            status: 409,
            message: "No hay envíos fallidos para reintentar.",
          },
        };
        const mapped = errors[error?.message];
        if (mapped)
          return reply
            .status(mapped.status)
            .send({ message: mapped.message, code: error.message });
        throw error;
      }
    },
  );

  server.post(
    "/admin/:id/draw-reminder/schedule",
    { preHandler: [server.authenticate] },
    async (request, reply) => {
      try {
        const actor = await requireAdminActor(server, request, reply);
        if (!actor) return;
        const { id } = raffleResultParamsSchema.parse(request.params);
        const { scheduledFor } = raffleDrawReminderScheduleBodySchema.parse(
          request.body,
        );
        return await raffleDrawReminderService.scheduleCampaign(
          getPrisma(),
          server.storePrisma,
          id,
          new Date(scheduledFor),
          actor,
        );
      } catch (error: any) {
        if (error instanceof CampaignBlocked) {
          return reply.status(409).send({ code: error.code, message: error.message });
        }
        if (error?.issues) {
          return reply
            .status(400)
            .send({ message: "Validation error", errors: error.issues });
        }
        const errors: Record<string, { status: number; message: string }> = {
          RAFFLE_NOT_FOUND: { status: 404, message: "La rifa no existe." },
          RAFFLE_DRAW_DATE_MISSING: {
            status: 409,
            message:
              "Configura la fecha y hora de la rifa antes de programar el aviso.",
          },
          RAFFLE_DRAW_REMINDER_TEMPLATE_MISSING: {
            status: 409,
            message:
              "Configura la plantilla recordatorio de la rifa antes de programar.",
          },
          RAFFLE_DRAW_REMINDER_SCHEDULE_IN_PAST: {
            status: 409,
            message: "Elige una hora futura para programar el aviso.",
          },
          RAFFLE_DRAW_REMINDER_SCHEDULE_AFTER_DRAW: {
            status: 409,
            message:
              "El aviso debe programarse antes de la fecha y hora de la rifa.",
          },
          RAFFLE_DRAW_REMINDER_ALREADY_DISPATCHED: {
            status: 409,
            message: "El aviso ya comenzó a enviarse y no puede reprogramarse.",
          },
        };
        const mapped = errors[error?.message];
        if (mapped)
          return reply
            .status(mapped.status)
            .send({ message: mapped.message, code: error.message });
        throw error;
      }
    },
  );

  server.delete(
    "/admin/:id/draw-reminder/schedule",
    { preHandler: [server.authenticate] },
    async (request, reply) => {
      try {
        const actor = await requireAdminActor(server, request, reply);
        if (!actor) return;
        const { id } = raffleResultParamsSchema.parse(request.params);
        await raffleDrawReminderService.cancelScheduledCampaign(
          getPrisma(),
          id,
          actor,
        );
        return { cancelled: true };
      } catch (error: any) {
        if (error?.issues) {
          return reply
            .status(400)
            .send({ message: "Validation error", errors: error.issues });
        }
        const errors: Record<string, { status: number; message: string }> = {
          RAFFLE_NOT_FOUND: { status: 404, message: "La rifa no existe." },
          RAFFLE_DRAW_REMINDER_NOT_SCHEDULED: {
            status: 409,
            message: "No existe una programación activa para este aviso.",
          },
        };
        const mapped = errors[error?.message];
        if (mapped)
          return reply
            .status(mapped.status)
            .send({ message: mapped.message, code: error.message });
        throw error;
      }
    },
  );

  server.get(
    "/admin/:id/draw-reminder",
    { preHandler: [server.authenticate] },
    async (request, reply) => {
      try {
        const { id } = raffleResultParamsSchema.parse(request.params);
        const overview = await raffleDrawReminderService.getOverview(
          getPrisma(),
          server.storePrisma,
          id,
        );
        if (!overview)
          return reply.status(404).send({ message: "La rifa no existe." });
        return overview;
      } catch (error: any) {
        if (error?.issues)
          return reply
            .status(400)
            .send({ message: "Validation error", errors: error.issues });
        throw error;
      }
    },
  );

  server.post(
    "/admin/:id/result/campaigns",
    { preHandler: [server.authenticate] },
    async (request, reply) => {
      try {
        const actor = await requireAdminActor(server, request, reply);
        if (!actor) return;
        const { id } = raffleResultParamsSchema.parse(request.params);
        const { audience } = raffleResultCampaignBodySchema.parse(request.body);
        return await raffleResultCommunicationService.createCampaign(
          getPrisma(),
          server.storePrisma,
          id,
          audience,
          actor,
        );
      } catch (error: any) {
        if (error instanceof CampaignBlocked) {
          return reply.status(409).send({ code: error.code, message: error.message });
        }
        if (error?.issues) {
          return reply.status(400).send({
            message: "Validation error",
            errors: error.issues,
          });
        }
        const errors: Record<string, { status: number; message: string }> = {
          RAFFLE_NOT_FOUND: { status: 404, message: "La rifa no existe." },
          RAFFLE_RESULT_NOT_PUBLISHED: {
            status: 409,
            message: "Primero debes publicar los resultados de la rifa.",
          },
          RAFFLE_RESULT_TEMPLATE_MISSING: {
            status: 409,
            message:
              "Configura la plantilla de WhatsApp correspondiente antes de iniciar la comunicación.",
          },
        };
        const mapped = errors[error?.message];
        if (mapped) {
          return reply.status(mapped.status).send({
            message: mapped.message,
            code: error.message,
          });
        }
        throw error;
      }
    },
  );

  server.post(
    "/admin/:id/result/campaigns/:campaignId/retry",
    { preHandler: [server.authenticate] },
    async (request, reply) => {
      try {
        const actor = await requireAdminActor(server, request, reply);
        if (!actor) return;
        const { id, campaignId } = raffleResultCampaignParamsSchema.parse(
          request.params,
        );
        return await raffleResultCommunicationService.retryFailed(
          getPrisma(),
          server.storePrisma,
          id,
          campaignId,
          actor,
        );
      } catch (error: any) {
        if (error instanceof CampaignBlocked) {
          return reply.status(409).send({ code: error.code, message: error.message });
        }
        if (error?.issues) {
          return reply.status(400).send({
            message: "Validation error",
            errors: error.issues,
          });
        }
        const errors: Record<string, { status: number; message: string }> = {
          RAFFLE_RESULT_CAMPAIGN_NOT_FOUND: {
            status: 404,
            message: "La campaña de comunicación no existe.",
          },
          NO_RETRYABLE_RECIPIENTS: {
            status: 409,
            message:
              "No hay mensajes fallidos con un número válido para reintentar.",
          },
        };
        const mapped = errors[error?.message];
        if (mapped) {
          return reply.status(mapped.status).send({
            message: mapped.message,
            code: error.message,
          });
        }
        throw error;
      }
    },
  );

  server.get(
    "/admin/:id/invitations",
    { preHandler: [server.authenticate] },
    async (request, reply) => {
      try {
        const { id } = raffleResultParamsSchema.parse(request.params);
        const query = raffleInvitationQuerySchema.parse(request.query);
        const overview = await raffleInvitationCampaignService.getOverview(
          getPrisma(),
          server.storePrisma,
          id,
          query.audienceId,
          query.frequencyWindowDays,
          query.audiencePreset,
        );
        if (!overview) {
          return reply.status(404).send({ message: "La rifa no existe." });
        }
        return overview;
      } catch (error: any) {
        if (error?.issues) {
          return reply.status(400).send({
            message: "Validation error",
            errors: error.issues,
          });
        }
        if (error?.message === "RAFFLE_AUDIENCE_NOT_FOUND") {
          return reply.status(404).send({
            message: "La audiencia no existe o está pausada.",
            code: error.message,
          });
        }
        throw error;
      }
    },
  );

  server.post(
    "/admin/:id/invitations",
    { preHandler: [server.authenticate] },
    async (request, reply) => {
      try {
        const actor = await requireAdminActor(server, request, reply);
        if (!actor) return;
        const { id } = raffleResultParamsSchema.parse(request.params);
        const input = raffleInvitationCampaignBodySchema.parse(request.body);
        return await raffleInvitationCampaignService.createCampaign(
          getPrisma(),
          server.storePrisma,
          id,
          input,
          actor,
        );
      } catch (error: any) {
        if (error instanceof CampaignBlocked) {
          return reply.status(409).send({ code: error.code, message: error.message });
        }
        if (error?.issues) {
          return reply.status(400).send({
            message: "Validation error",
            errors: error.issues,
          });
        }
        const errors: Record<string, { status: number; message: string }> = {
          RAFFLE_NOT_FOUND: { status: 404, message: "La rifa no existe." },
          RAFFLE_AUDIENCE_NOT_FOUND: {
            status: 404,
            message: "La audiencia no existe o está pausada.",
          },
          RAFFLE_INVITATION_TEMPLATE_MISSING: {
            status: 409,
            message:
              "Configura la plantilla invitación a una nueva rifa antes de iniciar la campaña.",
          },
          RAFFLE_INVITATION_DESCRIPTION_MISSING: {
            status: 409,
            message:
              "Completa la descripción breve de la rifa antes de iniciar la campaña.",
          },
          RAFFLE_INVITATION_UNAVAILABLE: {
            status: 409,
            message:
              "La rifa debe estar publicada y con participación abierta, próxima o en acceso anticipado.",
          },
          RAFFLE_EARLY_ACCESS_NOT_CONFIGURED: {
            status: 409,
            message:
              "Configura el acceso anticipado antes de iniciar esta invitación.",
          },
          RAFFLE_EARLY_ACCESS_CODE_REENTRY_REQUIRED: {
            status: 409,
            message:
              "El código anterior no se puede recuperar. Asigna uno nuevo para incluirlo en la invitación de acceso anticipado.",
          },
          RAFFLE_EARLY_ACCESS_TEMPLATE_CODE_VARIABLE_MISSING: {
            status: 409,
            message:
              "La plantilla de acceso anticipado debe incluir {{access_code}}.",
          },
          RAFFLE_ACCESS_CODE_KEY_UNAVAILABLE: {
            status: 503,
            message:
              "Configura una clave de cifrado estable para preparar el código de acceso anticipado.",
          },
          RAFFLE_ACCESS_CODE_DECRYPTION_FAILED: {
            status: 503,
            message:
              "No se pudo descifrar el código de acceso anticipado. Verifica que la clave de cifrado no haya cambiado.",
          },
        };
        const mapped = errors[error?.message];
        if (mapped) {
          return reply.status(mapped.status).send({
            message: mapped.message,
            code: error.message,
          });
        }
        throw error;
      }
    },
  );

  server.post(
    "/admin/:id/invitations/:campaignId/retry",
    { preHandler: [server.authenticate] },
    async (request, reply) => {
      try {
        const actor = await requireAdminActor(server, request, reply);
        if (!actor) return;
        const { id, campaignId } = raffleResultCampaignParamsSchema.parse(
          request.params,
        );
        return await raffleInvitationCampaignService.retryFailed(
          getPrisma(),
          server.storePrisma,
          id,
          campaignId,
        );
      } catch (error: any) {
        if (error instanceof CampaignBlocked) {
          return reply.status(409).send({ code: error.code, message: error.message });
        }
        if (error?.issues) {
          return reply.status(400).send({
            message: "Validation error",
            errors: error.issues,
          });
        }
        const errors: Record<string, { status: number; message: string }> = {
          RAFFLE_INVITATION_CAMPAIGN_NOT_FOUND: {
            status: 404,
            message: "La campaña de invitación no existe.",
          },
          NO_RETRYABLE_RECIPIENTS: {
            status: 409,
            message: "No hay invitaciones fallidas para reintentar.",
          },
        };
        const mapped = errors[error?.message];
        if (mapped) {
          return reply.status(mapped.status).send({
            message: mapped.message,
            code: error.message,
          });
        }
        throw error;
      }
    },
  );

  server.patch(
    "/admin/:id/result/prizes/:prizeId/fulfillment",
    { preHandler: [server.authenticate] },
    async (request, reply) => {
      try {
        const actor = await requireAdminActor(server, request, reply);
        if (!actor) return;
        const { id, prizeId } = rafflePrizeFulfillmentParamsSchema.parse(
          request.params,
        );
        const { status, notes } = rafflePrizeFulfillmentBodySchema.parse(
          request.body,
        );
        return await raffleResultCommunicationService.updatePrizeFulfillment(
          getPrisma(),
          id,
          prizeId,
          status,
          notes || null,
          actor,
        );
      } catch (error: any) {
        if (error?.issues) {
          return reply.status(400).send({
            message: "Validation error",
            errors: error.issues,
          });
        }
        const errors: Record<string, { status: number; message: string }> = {
          RAFFLE_PRIZE_NOT_FOUND: {
            status: 404,
            message: "El premio no pertenece a esta rifa.",
          },
          RAFFLE_RESULT_NOT_PUBLISHED: {
            status: 409,
            message: "Primero debes publicar los resultados de la rifa.",
          },
          PRIZE_HAS_NO_ELIGIBLE_WINNER: {
            status: 409,
            message: "Este premio no tiene un ganador elegible.",
          },
        };
        const mapped = errors[error?.message];
        if (mapped) {
          return reply.status(mapped.status).send({
            message: mapped.message,
            code: error.message,
          });
        }
        throw error;
      }
    },
  );

  server.post(
    "/",
    { preHandler: [server.authenticate] },
    async (request, reply) => {
      let validated;
      try {
        validated = createRaffleSchema.parse(request.body);
      } catch (error: any) {
        if (error?.issues)
          return reply
            .status(400)
            .send({ message: "Validation error", errors: error.issues });
        throw error;
      }
      if (validated.winningNumber || validated.status === "FINISHED") {
        return reply.status(400).send({
          message: "El resultado debe publicarse desde el resumen de rifa.",
          code: "RAFFLE_RESULT_MANAGED_OPERATIONALLY",
        });
      }
      if (
        validated.sharedParticipationEnabled &&
        !isSharedParticipationPriceSupported(validated.ticketPrice)
      ) {
        return reply.status(400).send({
          message:
            "El precio del boleto debe poder dividirse exactamente entre dos para activar la participación compartida.",
          code: "SHARED_PARTICIPATION_PRICE_NOT_DIVISIBLE",
        });
      }
      if (
        validated.sharedParticipationEnabled &&
        !validated.sharedParticipationPrizePolicy
      ) {
        return reply.status(400).send({
          message:
            "Define la regla de entrega para premios indivisibles antes de activar la participación compartida.",
          code: "SHARED_PARTICIPATION_PRIZE_POLICY_REQUIRED",
        });
      }
      const actor = await requireAdminActor(server, request, reply);
      if (!actor) return;
      let created;
      try {
        created = await raffleService.create(getPrisma(), validated);
      } catch (error: any) {
        if (error?.message === "RAFFLE_ACCESS_CODE_KEY_UNAVAILABLE") {
          return reply.status(503).send({
            message:
              "Configura una clave de cifrado estable para guardar códigos de acceso anticipado.",
            code: error.message,
          });
        }
        throw error;
      }
      await recordRaffleActivity(
        getPrisma(),
        created.id,
        "RAFFLE_CREATED",
        "Se creó la rifa.",
        actor,
        { title: created.title, ticketQuantity: created.ticketQuantity },
      );
      return created;
    },
  );

  server.put(
    "/:id",
    { preHandler: [server.authenticate] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const raffleId = parseInt(id);
      let validated;
      try {
        validated = updateRaffleSchema.parse(request.body);
      } catch (error: any) {
        if (error?.issues)
          return reply
            .status(400)
            .send({ message: "Validation error", errors: error.issues });
        throw error;
      }

      const current = await getPrisma().raffle.findUnique({
        where: { id: raffleId },
      });
      if (!current)
        return reply.status(404).send({ message: "Raffle not found" });
      if (validated.winningNumber !== undefined) {
        return reply.status(400).send({
          message: "El resultado debe publicarse desde el resumen de rifa.",
          code: "RAFFLE_RESULT_MANAGED_OPERATIONALLY",
        });
      }
      if (validated.status === "FINISHED" && current.status !== "FINISHED") {
        return reply.status(400).send({
          message: "Finaliza la rifa publicando el resultado desde su resumen.",
          code: "RAFFLE_RESULT_MANAGED_OPERATIONALLY",
        });
      }
      if (current.resultPublishedAt && validated.prizes !== undefined) {
        return reply.status(409).send({
          message:
            "Los premios no pueden modificarse después de publicar el resultado.",
          code: "RAFFLE_PRIZES_LOCKED_BY_RESULT",
        });
      }

      const combinedWindow = {
        drawDate:
          validated.drawDate !== undefined
            ? validated.drawDate
            : (current.drawDate?.toISOString() ?? null),
        participationStartsAt:
          validated.participationStartsAt !== undefined
            ? validated.participationStartsAt
            : (current.participationStartsAt?.toISOString() ?? null),
        participationEndsAt:
          validated.participationEndsAt !== undefined
            ? validated.participationEndsAt
            : (current.participationEndsAt?.toISOString() ?? null),
        earlyAccessEnabled:
          validated.earlyAccessEnabled ?? current.earlyAccessEnabled,
        earlyAccessCode: validated.earlyAccessCode,
      };
      const windowValidation = z
        .object({})
        .superRefine((_data, context) => {
          validateParticipationWindow(
            combinedWindow,
            context,
            combinedWindow.earlyAccessEnabled && !current.earlyAccessCodeHash,
          );
        })
        .safeParse({});
      if (!windowValidation.success) {
        return reply.status(400).send({
          message: "Validation error",
          errors: windowValidation.error.issues,
        });
      }

      const nextTicketQuantity =
        validated.ticketQuantity ?? current.ticketQuantity;
      const nextOpportunities =
        validated.opportunities ?? current.opportunities;
      const nextSharedParticipationEnabled =
        validated.sharedParticipationEnabled ??
        current.sharedParticipationEnabled;
      const nextSharedParticipationPrizePolicy =
        validated.sharedParticipationPrizePolicy ??
        current.sharedParticipationPrizePolicy;
      if (
        validated.sharedParticipationEnabled &&
        !isSharedParticipationPriceSupported(
          validated.ticketPrice ?? current.ticketPrice.toString(),
        )
      ) {
        return reply.status(400).send({
          message:
            "El precio del boleto debe poder dividirse exactamente entre dos para activar la participación compartida.",
          code: "SHARED_PARTICIPATION_PRICE_NOT_DIVISIBLE",
        });
      }
      if (
        nextSharedParticipationEnabled &&
        !nextSharedParticipationPrizePolicy
      ) {
        return reply.status(400).send({
          message:
            "Define la regla de entrega para premios indivisibles antes de activar la participación compartida.",
          code: "SHARED_PARTICIPATION_PRIZE_POLICY_REQUIRED",
        });
      }
      if (!isClosedRaffleUniverse(nextTicketQuantity, nextOpportunities)) {
        return reply.status(400).send({
          message:
            "Las rifas simples requieren 100, 1000 o una potencia exacta de 10. Las rifas de oportunidades también admiten 99, 999 y potencias de 10 menos uno",
          code: "INVALID_RAFFLE_UNIVERSE",
        });
      }

      const universeFieldsChanged =
        nextTicketQuantity !== current.ticketQuantity ||
        nextOpportunities !== current.opportunities ||
        (validated.distribution !== undefined &&
          validated.distribution !== current.distribution);

      if (universeFieldsChanged) {
        const activeSalesCount = await getPrisma().ticketSale.count({
          where: {
            raffleId,
            paymentStatus: { in: ["PAID", "PENDING"] },
          },
        });
        if (activeSalesCount > 0) {
          return reply.status(409).send({
            message:
              "Cannot modify universe fields while active ticket sales exist",
            code: "UNIVERSE_LOCKED",
          });
        }
      }

      let updated;
      try {
        updated = await raffleService.update(getPrisma(), raffleId, validated);
      } catch (error: any) {
        if (error?.message === "RAFFLE_ACCESS_CODE_KEY_UNAVAILABLE") {
          return reply.status(503).send({
            message:
              "Configura una clave de cifrado estable para guardar códigos de acceso anticipado.",
            code: error.message,
          });
        }
        throw error;
      }
      const actor = await requireAdminActor(server, request, reply);
      if (!actor) return;
      const changedFields = Object.keys(validated).filter(
        (field) =>
          field !== "earlyAccessCode" && field !== "clearEarlyAccessCode",
      );
      if (changedFields.length > 0) {
        await recordRaffleActivity(
          getPrisma(),
          raffleId,
          validated.drawDate !== undefined &&
            current.drawDate?.getTime() !==
              (updated.drawDate
                ? new Date(updated.drawDate).getTime()
                : undefined)
            ? "RAFFLE_DATE_CHANGED"
            : "RAFFLE_UPDATED",
          validated.drawDate !== undefined &&
            current.drawDate?.getTime() !==
              (updated.drawDate
                ? new Date(updated.drawDate).getTime()
                : undefined)
            ? "Se cambió la fecha programada de la rifa."
            : "Se actualizó la configuración de la rifa.",
          actor,
          { changedFields },
          Object.fromEntries(
            changedFields.map((field) => [field, (current as any)[field]]),
          ),
          Object.fromEntries(
            changedFields.map((field) => [field, (updated as any)[field]]),
          ),
        );
      }
      const nextDrawDate = updated.drawDate ? new Date(updated.drawDate) : null;
      if (
        current.drawDate &&
        nextDrawDate &&
        current.drawDate.getTime() !== nextDrawDate.getTime()
      ) {
        await ticketSaleService.reschedulePendingForRaffle(
          getPrisma(),
          server.storePrisma,
          raffleId,
          current.drawDate,
        );
      }
      await reconcileRaffleOpeningNotifications(raffleId);
      return updated;
    },
  );

  server.patch(
    "/:id/status",
    { preHandler: [server.authenticate] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      let validated;
      try {
        validated = updateRaffleStatusSchema.parse(request.body);
      } catch (error: any) {
        if (error?.issues)
          return reply
            .status(400)
            .send({ message: "Validation error", errors: error.issues });
        throw error;
      }
      const raffleId = parseInt(id);
      if (validated.status === "FINISHED") {
        return reply.status(400).send({
          message: "Finaliza la rifa publicando el resultado desde su resumen.",
          code: "RAFFLE_RESULT_MANAGED_OPERATIONALLY",
        });
      }
      const currentStatusForActivity = (
        await getPrisma().raffle.findUnique({
          where: { id: raffleId },
          select: { status: true },
        })
      )?.status;
      const updated = await raffleService.update(
        getPrisma(),
        raffleId,
        validated.status === "ACTIVE"
          ? validated
          : { ...validated, featured: false, featuredOrder: null },
      );
      const actor = await requireAdminActor(server, request, reply);
      if (!actor) return;
      await recordRaffleActivity(
        getPrisma(),
        raffleId,
        "RAFFLE_STATUS_CHANGED",
        `La rifa cambió al estado ${updated.status}.`,
        actor,
        {
          previousStatus: currentStatusForActivity,
          nextStatus: updated.status,
        },
      );
      await reconcileRaffleOpeningNotifications(raffleId);
      return updated;
    },
  );

  server.patch(
    "/:id/publication",
    { preHandler: [server.authenticate] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      let validated;
      try {
        validated = updateRafflePublicationSchema.parse(request.body);
      } catch (error: any) {
        if (error?.issues)
          return reply
            .status(400)
            .send({ message: "Validation error", errors: error.issues });
        throw error;
      }
      const raffleId = parseInt(id);
      const actor = await requireAdminActor(server, request, reply);
      if (!actor) return;
      const updated = await raffleService.update(
        getPrisma(),
        raffleId,
        validated.published
          ? validated
          : { ...validated, featured: false, featuredOrder: null },
      );
      await recordRaffleActivity(
        getPrisma(),
        raffleId,
        "RAFFLE_PUBLICATION_CHANGED",
        validated.published
          ? "La rifa fue publicada."
          : "La publicación de la rifa fue retirada.",
        actor,
        { published: updated.published },
      );
      await reconcileRaffleOpeningNotifications(raffleId);
      return updated;
    },
  );

  server.patch(
    "/:id/featured",
    { preHandler: [server.authenticate] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      let validated;
      try {
        validated = updateRaffleFeaturedSchema.parse(request.body);
      } catch (error: any) {
        if (error?.issues)
          return reply
            .status(400)
            .send({ message: "Validation error", errors: error.issues });
        throw error;
      }

      try {
        const actor = await requireAdminActor(server, request, reply);
        if (!actor) return;
        const raffleId = parseInt(id);
        const current = await getPrisma().raffle.findUnique({
          where: { id: raffleId },
          select: { featured: true, featuredOrder: true },
        });
        const updated = await raffleService.updateFeatured(
          getPrisma(),
          raffleId,
          validated.featured,
          validated.featuredOrder,
        );
        if (!updated)
          return reply.status(404).send({ message: "Raffle not found" });
        await recordRaffleActivity(
          getPrisma(),
          raffleId,
          "RAFFLE_FEATURED_CHANGED",
          updated.featured
            ? "La rifa fue destacada."
            : "La rifa dejó de estar destacada.",
          actor,
          {
            previousFeatured: current?.featured ?? null,
            nextFeatured: updated.featured,
            previousOrder: current?.featuredOrder ?? null,
            nextOrder: updated.featuredOrder ?? null,
          },
        );
        return updated;
      } catch (error: any) {
        if (error?.message === "FEATURED_RAFFLE_LIMIT") {
          return reply.status(409).send({
            message: "Solo puedes destacar hasta tres rifas",
            code: "FEATURED_RAFFLE_LIMIT",
          });
        }
        if (error?.message === "RAFFLE_NOT_ELIGIBLE_FOR_FEATURED") {
          return reply.status(409).send({
            message: "Solo puedes destacar rifas activas y publicadas",
            code: "RAFFLE_NOT_ELIGIBLE_FOR_FEATURED",
          });
        }
        throw error;
      }
    },
  );

  server.put(
    "/featured/reorder",
    { preHandler: [server.authenticate] },
    async (request, reply) => {
      let validated;
      try {
        validated = reorderFeaturedRafflesSchema.parse(request.body);
      } catch (error: any) {
        if (error?.issues)
          return reply
            .status(400)
            .send({ message: "Validation error", errors: error.issues });
        throw error;
      }

      try {
        return await raffleService.reorderFeatured(getPrisma(), validated.ids);
      } catch (error: any) {
        if (error?.message === "INVALID_FEATURED_RAFFLE_ORDER") {
          return reply.status(409).send({
            message:
              "El orden solo puede incluir rifas destacadas, activas y publicadas",
            code: "INVALID_FEATURED_RAFFLE_ORDER",
          });
        }
        throw error;
      }
    },
  );

  server.delete(
    "/:id",
    { preHandler: [server.authenticate] },
    async (request) => {
      const { id } = request.params as { id: string };
      await raffleService.delete(getPrisma(), parseInt(id));
      return { success: true };
    },
  );
}

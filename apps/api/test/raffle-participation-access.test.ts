import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  getRaffleParticipationAccess,
  getRaffleWinnerPrizes,
} from "../src/modules/raffle/ticket-sales/raffle-participation-access.service";

const phone = "+14053328825";
const phoneHash = createHash("sha256").update(phone, "utf8").digest("hex");

const publishedWinner = {
  position: 1,
  title: "8 pollos para show",
  description: "Premio principal",
  winningNumber: "123",
  winningTicketNumber: "045",
  winningParticipationId: "participation-1",
  resultResolutionStatus: "ELIGIBLE_WINNER",
  resultPublishedAt: new Date("2026-09-29T20:00:00.000Z"),
};

test("returns the published prize linked to the private participation", () => {
  assert.deepEqual(
    getRaffleWinnerPrizes(
      [publishedWinner],
      [{ reservationId: "participation-1", ticketNumber: "045" }],
    ),
    [
      {
        position: 1,
        title: "8 pollos para show",
        description: "Premio principal",
        winningNumber: "123",
        winningTicketNumber: "045",
      },
    ],
  );
});

test("does not expose unpublished or ineligible prize records", () => {
  assert.deepEqual(
    getRaffleWinnerPrizes(
      [
        publishedWinner,
        {
          ...publishedWinner,
          position: 2,
          resultPublishedAt: null,
          winningParticipationId: "participation-1",
        },
        {
          ...publishedWinner,
          position: 3,
          resultResolutionStatus: "UNPAID_TICKET",
          winningParticipationId: "participation-1",
        },
      ],
      [{ reservationId: "participation-1", ticketNumber: "045" }],
    ).map((prize) => prize.position),
    [1],
  );
});

function makeAccessPrisma(params: {
  participationId: string;
  sales?: any[];
  hold?: any;
}) {
  const raffle = {
    id: 7,
    title: "Rifa de prueba",
    image: null,
    imagePoster: null,
    drawDate: null,
    resultPublishedAt: null,
    opportunities: 1,
    ticketPrice: 320,
    prizes: [],
    extraOpportunities: [],
  };
  return {
    raffleParticipationAccessToken: {
      findUnique: async () => ({
        raffleId: raffle.id,
        participationId: params.participationId,
        phoneHash,
        expiresAt: new Date(Date.now() + 60_000),
        revokedAt: null,
      }),
    },
    raffle: { findUnique: async () => raffle },
    ticketSale: { findMany: async () => params.sales || [] },
    rafflePaymentHold: { findUnique: async () => params.hold || null },
  } as any;
}

const sale = (overrides: Record<string, unknown> = {}) => ({
  raffleId: 7,
  reservationId: "reservation-1",
  ticketNumber: "124",
  customerName: "Osvaldo Valadez",
  customerPhone: phone,
  origin: "PARTICIPANT",
  paymentStatus: "PAID",
  paymentMethod: "MERCADOPAGO",
  participationMode: "FULL",
  discountTotal: 0,
  shareIndex: null,
  ...overrides,
});

test("consolidated links include separate paid and pending reservations only", async () => {
  const prisma = makeAccessPrisma({
    participationId: `lookup-${phoneHash}`,
    sales: [
      sale(),
      sale({ reservationId: "reservation-2", ticketNumber: "121", paymentStatus: "PENDING" }),
      sale({ reservationId: "cancelled", ticketNumber: "055", paymentStatus: "CANCELLED" }),
      sale({ reservationId: "other-phone", ticketNumber: "888", customerPhone: "+14155550123" }),
      sale({ reservationId: "operational", ticketNumber: "777", origin: "OPERATIONAL_PROTECTION" }),
    ],
  });

  const access = await getRaffleParticipationAccess(prisma, "token");
  assert.equal(access?.accessType, "CONSOLIDATED");
  assert.deepEqual(
    access?.participations.map((item: any) => [item.reference, item.tickets.map((ticket: any) => ticket.number)]),
    [
      ["reservation-1", ["124"]],
      ["reservation-2", ["121"]],
    ],
  );
});

test("individual private links include only the selected participation", async () => {
  const prisma = makeAccessPrisma({
    participationId: "participation:reservation-1",
    sales: [
      sale(),
      sale({ reservationId: "reservation-2", ticketNumber: "121" }),
    ],
  });

  const access = await getRaffleParticipationAccess(prisma, "token");
  assert.equal(access?.accessType, "PARTICIPATION");
  assert.deepEqual(
    access?.participations.map((item: any) => [
      item.reference,
      item.tickets.map((ticket: any) => ticket.number),
    ]),
    [["reservation-1", ["124"]]],
  );
});

test("an individual link for a cancelled participation never falls back to other active tickets", async () => {
  const prisma = makeAccessPrisma({
    participationId: "participation:reservation-cancelled",
    sales: [
      sale({ reservationId: "reservation-cancelled", ticketNumber: "055", paymentStatus: "CANCELLED" }),
      sale({ reservationId: "reservation-active", ticketNumber: "124" }),
    ],
  });

  const access = await getRaffleParticipationAccess(prisma, "token");
  assert.equal(access?.accessType, "STATUS_ONLY");
  assert.equal(access?.status, "CANCELLED");
  assert.equal(JSON.stringify(access).includes("055"), false);
  assert.equal(JSON.stringify(access).includes("124"), false);
});

test("consolidated link shows an empty active state when only cancelled sales remain", async () => {
  const prisma = makeAccessPrisma({
    participationId: `lookup-${phoneHash}`,
    sales: [sale({ paymentStatus: "CANCELLED", ticketNumber: "055" })],
  });

  const access = await getRaffleParticipationAccess(prisma, "token");
  assert.equal(access?.accessType, "CONSOLIDATED");
  assert.deepEqual(access?.participations, []);
  assert.equal(JSON.stringify(access).includes("055"), false);
});

test("status-only links explain cancelled sales without returning ticket numbers", async () => {
  const prisma = makeAccessPrisma({
    participationId: "status-sale:reservation-1",
    sales: [sale({ paymentStatus: "CANCELLED", ticketNumber: "055" })],
  });

  const access = await getRaffleParticipationAccess(prisma, "token");
  assert.equal(access?.accessType, "STATUS_ONLY");
  assert.equal(access?.status, "CANCELLED");
  assert.equal(access?.statusTitle, "Participación cancelada");
  assert.equal(JSON.stringify(access).includes("055"), false);
  assert.equal("participations" in (access || {}), false);
});

test("status-only payment-hold links do not expose tickets or claim the hold is paid", async () => {
  const prisma = makeAccessPrisma({
    participationId: "status-hold:11111111-1111-4111-8111-111111111111",
    hold: {
      id: "11111111-1111-4111-8111-111111111111",
      raffleId: 7,
      customerName: "Osvaldo Valadez",
      customerPhone: phone,
      status: "ACTIVE",
      expiresAt: new Date(Date.now() + 60_000),
      promotedReservationId: null,
      mpPaymentStatus: null,
      paymentAttempts: [],
      ticketNumbers: ["055"],
    },
  });

  const access = await getRaffleParticipationAccess(prisma, "token");
  assert.equal(access?.accessType, "STATUS_ONLY");
  assert.equal(access?.status, "PAYMENT_PENDING");
  assert.equal(JSON.stringify(access).includes("055"), false);
  assert.match(access?.statusMessage || "", /no es una participación confirmada/i);
});

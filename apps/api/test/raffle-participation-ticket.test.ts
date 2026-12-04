import assert from "node:assert/strict";
import test from "node:test";
import {
  resolveStorefrontInsetToken,
  resolveStorefrontSpaceToken,
} from "@nexus/design-tokens";
import sharp from "sharp";
import {
  formatParticipationTicketDateTime,
  formatParticipationTicketRaffleLabel,
  getParticipationTicketCutoutCenterY,
  getParticipationTicketTypography,
  getParticipationTicketReprogrammingNoteLayout,
  getParticipationTicketStatusBadgeLayout,
  getParticipationTicketCleanupJobId,
  getParticipationTicketStatusForTemplate,
  getParticipationTicketStorageKey,
  renderParticipationTicketJpeg,
} from "../src/modules/raffle/ticket-sales/raffle-participation-ticket.service";

test("formats ticket dates in the tenant's Mexico City timezone", () => {
  assert.equal(
    formatParticipationTicketDateTime(
      new Date("2026-11-28T02:00:00.000Z"),
      true,
    ),
    "27 de noviembre de 2026 a las 8:00 p.m.",
  );
  assert.equal(
    formatParticipationTicketDateTime(new Date("2026-11-16T14:44:27.406Z")),
    "16 nov 8:44 a.m.",
  );
});

test("formats the public raffle edition on participation tickets", () => {
  assert.equal(formatParticipationTicketRaffleLabel(5), "RIFA N.º 5");
  assert.equal(formatParticipationTicketRaffleLabel(null), "RIFA");
  assert.equal(formatParticipationTicketRaffleLabel(0), "RIFA");
});

test("resolves ticket spacing from the Storefront scale at its layout width", () => {
  const spacingTokens = [
    "xs",
    "sm",
    "base",
    "md",
    "lg",
    "fieldGroup",
    "xl",
    "2xl",
    "3xl",
  ] as const;

  assert.deepEqual(
    spacingTokens.map((token) => resolveStorefrontSpaceToken(token, 402)),
    [4, 8, 12, 16, 24, 20, 48, 72, 96],
  );
  assert.equal(resolveStorefrontInsetToken("pageMobile"), 24);
});

test("builds ticket status badges from Storefront spacing and label tokens", () => {
  const expectedWidths = new Map([
    ["APARTADA", 98],
    ["CONFIRMADA", 112],
    ["LIBERADA", 93],
  ]);

  for (const [label, expectedWidth] of expectedWidths) {
    const badge = getParticipationTicketStatusBadgeLayout(label);

    assert.equal(badge.width, expectedWidth);
    assert.equal(badge.height, 24);
    assert.equal(badge.radius, 12);
    assert.equal(badge.padding, 12);
    assert.equal(badge.iconSize, 12);
    assert.equal(badge.gap, 4);
    assert.equal(badge.fontSize, 9.6);
    assert.equal(badge.fontWeight, 700);
    assert.ok(Math.abs(badge.letterSpacing - 0.768) < 0.001);
    assert.equal(badge.iconX - badge.x, badge.padding);
    assert.equal(badge.x + badge.width - badge.textX, badge.padding);
    const iconToLabelGap = badge.labelStartX - (badge.iconX + badge.iconSize);
    assert.ok(iconToLabelGap >= badge.gap);
    assert.ok(iconToLabelGap < badge.gap + 1);
  }
});

test("resolves ticket typography from the complete Storefront scale", () => {
  const expected = {
    hero: [30, 900, 27],
    campaignOffer: [64, 900, 64],
    display: [24, 800, 24],
    h1: [19.2, 700, 23],
    h2: [16.8, 600, 22],
    subtitle: [14, 700, 19],
    body: [15, 400, 24],
    secondary: [12.8, 500, 20],
    note: [11.2, 400, 16],
    label: [9.6, 700, 14],
    caption: [8.8, 800, 9],
  } as const;

  for (const [role, [fontSize, fontWeight, lineHeight]] of Object.entries(expected)) {
    const style = getParticipationTicketTypography(
      role as keyof typeof expected,
    );
    assert.equal(style.fontSize, fontSize);
    assert.equal(style.fontWeight, fontWeight);
    assert.equal(style.lineHeight, lineHeight);
    assert.equal(
      style.fontFamily,
      ["hero", "campaignOffer", "display"].includes(role)
        ? "'Cabinet Grotesk Variable', Arial, sans-serif"
        : "'Satoshi Variable', Arial, sans-serif",
    );
  }
});

test("wraps the raffle note to the rendered width and keeps it clear of the cutouts", async () => {
  const note = await getParticipationTicketReprogrammingNoteLayout();
  const narrowNote = await getParticipationTicketReprogrammingNoteLayout(300);

  assert.equal(note.sideInset, 22);
  assert.equal(note.safeWidth, 358);
  assert.equal(note.centerX, 201);
  assert.equal(note.lines.join(" "), note.text);
  assert.ok(note.lines.length > 1);
  assert.ok(narrowNote.lines.length > note.lines.length);

  for (const [index, renderedWidth] of note.lineWidths.entries()) {
    assert.ok(renderedWidth <= note.safeWidth);
    assert.ok(note.centerX - renderedWidth / 2 >= note.sideInset);
    assert.ok(note.centerX + renderedWidth / 2 <= note.width - note.sideInset);
    assert.ok(note.lines[index].length > 0);
  }
});

test("anchors ticket side cutouts to the vertical center of the raffle note", () => {
  assert.equal(getParticipationTicketCutoutCenterY(274, 1, 16), 274);
  assert.equal(getParticipationTicketCutoutCenterY(274, 2, 16), 282);
  assert.equal(getParticipationTicketCutoutCenterY(274, 3, 16), 290);
  assert.equal(getParticipationTicketCutoutCenterY(274, 0, 16), 274);
});

const baseTicket = {
  status: "RESERVED" as const,
  raffleName: "Rifa de prueba",
  drawDate: "20 de noviembre de 2026 a las 8:00 p. m.",
  participantName: "Mariana Torres",
  eventDate: "1 nov. 10:42 a. m.",
  ticketNumbers: ["034", "081"],
  opportunities: [],
  amount: "400.00",
  expiresAt: "2 nov. a las 10:42 a. m.",
  reservedDuration: "24 horas",
};

test("renders a valid portrait JPEG whose height follows ticket content", async () => {
  const simple = await renderParticipationTicketJpeg(baseTicket);
  const withOpportunities = await renderParticipationTicketJpeg({
    ...baseTicket,
    opportunities: [
      { ticketNumber: "034", numbers: ["412", "587", "612", "901"] },
      { ticketNumber: "081", numbers: ["028", "775", "164", "246"] },
    ],
  });
  const metadata = await sharp(withOpportunities.buffer).metadata();
  const outerBackground = await sharp(simple.buffer)
    .extract({ left: 3, top: 3, width: 1, height: 1 })
    .removeAlpha()
    .raw()
    .toBuffer();

  assert.equal(simple.width, Math.ceil((402 + 16 * 2) * (900 / 402)));
  assert.ok(withOpportunities.height > simple.height);
  assert.ok(withOpportunities.width / withOpportunities.height > 0.45);
  assert.ok(withOpportunities.width / withOpportunities.height < 0.55);
  assert.ok(Math.abs(outerBackground[0] - 233) < 15);
  assert.ok(Math.abs(outerBackground[1] - 231) < 15);
  assert.ok(Math.abs(outerBackground[2] - 230) < 15);
  assert.equal(metadata.format, "jpeg");
  assert.equal(metadata.width, simple.width);
  assert.equal(metadata.height, withOpportunities.height);
});

test("creates a unique BullMQ-safe delayed cleanup job id per attempt", () => {
  const first = getParticipationTicketCleanupJobId("reservation:job/52", 1);
  const retry = getParticipationTicketCleanupJobId("reservation:job/52", 2);

  assert.match(first, /^raffle-ticket-image-cleanup-[a-f0-9]{32}$/);
  assert.equal(
    first,
    getParticipationTicketCleanupJobId("reservation:job/52", 1),
  );
  assert.notEqual(first, retry);
  assert.doesNotMatch(first, /:/);
});

test("renders confirmed and released states as valid ticket images", async () => {
  const confirmed = await renderParticipationTicketJpeg({
    ...baseTicket,
    status: "CONFIRMED",
    expiresAt: null,
    reservedDuration: null,
  });
  const released = await renderParticipationTicketJpeg({
    ...baseTicket,
    status: "RELEASED",
    expiresAt: null,
    reservedDuration: null,
    releaseReason: "DEADLINE",
  });

  assert.notDeepEqual(confirmed.buffer, released.buffer);
  assert.equal((await sharp(confirmed.buffer).metadata()).format, "jpeg");
  assert.equal((await sharp(released.buffer).metadata()).format, "jpeg");
});

test("uses the matching ticket status for each image-template sample", () => {
  assert.equal(
    getParticipationTicketStatusForTemplate("RESERVATION"),
    "RESERVED",
  );
  assert.equal(getParticipationTicketStatusForTemplate("RESTORED"), "RESERVED");
  assert.equal(
    getParticipationTicketStatusForTemplate("PAYMENT_CONFIRMED"),
    "CONFIRMED",
  );
  assert.equal(getParticipationTicketStatusForTemplate("RELEASE"), "RELEASED");
  assert.throws(
    () => getParticipationTicketStatusForTemplate("PAYMENT_INSTRUCTIONS"),
    /Unsupported participation ticket template/,
  );
});

test("uses a deterministic opaque storage key from the queue job id", () => {
  const key = getParticipationTicketStorageKey("raffle-ticket:job/52");

  assert.match(
    key,
    /^whatsapp\/raffle-participation-tickets\/[a-f0-9]{32}\.jpg$/,
  );
  assert.equal(key, getParticipationTicketStorageKey("raffle-ticket:job/52"));
  assert.notEqual(
    key,
    getParticipationTicketStorageKey("raffle-ticket:job/53"),
  );
});

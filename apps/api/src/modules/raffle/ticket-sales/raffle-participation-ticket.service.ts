import { createHash } from "node:crypto";
import {
  resolveFluidFontSize,
  resolveStorefrontInsetToken,
  resolveStorefrontSpaceToken,
  storefrontTokens,
  type StorefrontTypographyRole,
} from "@nexus/design-tokens";
import sharp from "sharp";
import { storageService } from "../../../services/storage.service";

export type ParticipationTicketStatus = "RESERVED" | "CONFIRMED" | "RELEASED";
export type ParticipationTicketTemplateType =
  | "RESERVATION"
  | "RESTORED"
  | "RELEASE"
  | "PAYMENT_CONFIRMED";

const participationTicketStatusByTemplate: Record<
  ParticipationTicketTemplateType,
  ParticipationTicketStatus
> = {
  RESERVATION: "RESERVED",
  RESTORED: "RESERVED",
  RELEASE: "RELEASED",
  PAYMENT_CONFIRMED: "CONFIRMED",
};

export function getParticipationTicketStatusForTemplate(
  templateType: string,
): ParticipationTicketStatus {
  if (!Object.prototype.hasOwnProperty.call(
    participationTicketStatusByTemplate,
    templateType,
  )) {
    throw new Error(`Unsupported participation ticket template: ${templateType}`);
  }
  return participationTicketStatusByTemplate[
    templateType as ParticipationTicketTemplateType
  ];
}

export type ParticipationTicketData = {
  status: ParticipationTicketStatus;
  raffleName: string;
  editionNumber?: number | null;
  drawDate: string;
  participantName: string;
  eventDate: string;
  ticketNumbers: string[];
  opportunities: Array<{ ticketNumber: string; numbers: string[] }>;
  amount: string;
  expiresAt?: string | null;
  reservedDuration?: string | null;
  releaseReason?: "DEADLINE" | "CANCELLED";
  brandName?: string;
};

export function formatParticipationTicketDateTime(value: Date, long = false) {
  return new Intl.DateTimeFormat("es-MX", {
    ...(long
      ? { day: "numeric", month: "long", year: "numeric" }
      : { day: "numeric", month: "short" }),
    hour: "numeric",
    minute: "2-digit",
    timeZone: "America/Mexico_City",
  })
    .format(value)
    .replace(",", long ? " a las" : "");
}

const layoutWidth = 402;
const renderWidth = 900;
const renderScale = renderWidth / layoutWidth;
const resolveSpace = (tokenName: Parameters<typeof resolveStorefrontSpaceToken>[0]) =>
  resolveStorefrontSpaceToken(tokenName, layoutWidth);
const ticketSpacing = {
  xs: resolveSpace("xs"),
  sm: resolveSpace("sm"),
  base: resolveSpace("base"),
  md: resolveSpace("md"),
  lg: resolveSpace("lg"),
  fieldGroup: resolveSpace("fieldGroup"),
  pageInset: resolveStorefrontInsetToken("pageMobile"),
};
const ticketCutoutRadius = 10;
const reprogrammingNote =
  "Si fuera necesario reprogramar la rifa antes del evento de referencia, la nueva fecha se publicará y comunicará a los participantes.";
const reprogrammingNoteSideInset = ticketCutoutRadius + ticketSpacing.base;
const textMeasurementScale = 2;
const maxMeasuredTextWidths = 512;
const measuredTextWidths = new Map<string, Promise<number>>();
const labelGlyphWidthEm: Record<string, number> = {
  A: 0.667,
  B: 0.667,
  C: 0.722,
  D: 0.722,
  E: 0.667,
  F: 0.611,
  G: 0.778,
  H: 0.722,
  I: 0.278,
  J: 0.5,
  K: 0.667,
  L: 0.556,
  M: 0.833,
  N: 0.722,
  O: 0.778,
  P: 0.667,
  Q: 0.778,
  R: 0.722,
  S: 0.667,
  T: 0.611,
  U: 0.722,
  V: 0.667,
  W: 0.944,
  X: 0.667,
  Y: 0.667,
  Z: 0.611,
};
const ticketOuterInset = ticketSpacing.md;
const ticketCanvasBackground = "#e9e7e6";
const bodyX = ticketSpacing.pageInset;
const bodyWidth = layoutWidth - bodyX * 2;

async function measureTicketTextWidth(
  value: string,
  style: ReturnType<typeof getParticipationTicketTypography>,
  viewportWidth: number,
) {
  const cacheKey = [
    value,
    style.fontFamily,
    style.fontSize,
    style.fontWeight,
    style.letterSpacing,
    viewportWidth,
  ].join("|");
  const cachedWidth = measuredTextWidths.get(cacheKey);
  if (cachedWidth) {
    measuredTextWidths.delete(cacheKey);
    measuredTextWidths.set(cacheKey, cachedWidth);
    return cachedWidth;
  }

  const width = viewportWidth;
  const height = 64;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${Math.ceil(width * textMeasurementScale)}" height="${height * textMeasurementScale}" viewBox="0 0 ${width} ${height}"><rect width="100%" height="100%" fill="#fff"/><text x="0" y="36" font-family="${escapeXml(style.fontFamily)}" font-size="${style.fontSize}" font-weight="${style.fontWeight}" letter-spacing="${style.letterSpacing}" fill="#000">${escapeXml(value)}</text></svg>`;
  const measuredWidth = sharp(Buffer.from(svg))
    .raw()
    .toBuffer({ resolveWithObject: true })
    .then(({ data, info }) => {
      let rightmostPixel = -1;
      for (let y = 0; y < info.height; y += 1) {
        for (let x = 0; x < info.width; x += 1) {
          const pixel = (y * info.width + x) * info.channels;
          if (
            data[pixel] < 245 ||
            data[pixel + 1] < 245 ||
            data[pixel + 2] < 245
          ) {
            rightmostPixel = Math.max(rightmostPixel, x);
          }
        }
      }
      return (rightmostPixel + 1) / textMeasurementScale;
    });

  measuredTextWidths.set(cacheKey, measuredWidth);
  if (measuredTextWidths.size > maxMeasuredTextWidths) {
    const oldestKey = measuredTextWidths.keys().next().value;
    if (oldestKey) measuredTextWidths.delete(oldestKey);
  }
  return measuredWidth;
}

async function wrapTextToWidth(
  value: string,
  maxWidth: number,
  style: ReturnType<typeof getParticipationTicketTypography>,
  viewportWidth: number,
) {
  const words = String(value || "").trim().split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  const widths: number[] = [];
  let line = "";
  let lineWidth = 0;

  for (const word of words) {
    if (!line) {
      line = word;
      lineWidth = await measureTicketTextWidth(word, style, viewportWidth);
      continue;
    }

    const candidate = `${line} ${word}`;
    const candidateWidth = await measureTicketTextWidth(
      candidate,
      style,
      viewportWidth,
    );
    if (candidateWidth <= maxWidth) {
      line = candidate;
      lineWidth = candidateWidth;
    } else {
      lines.push(line);
      widths.push(lineWidth);
      line = word;
      lineWidth = await measureTicketTextWidth(word, style, viewportWidth);
    }
  }

  if (line) {
    lines.push(line);
    widths.push(lineWidth);
  }
  return { lines: lines.length ? lines : [""], widths };
}

export async function getParticipationTicketReprogrammingNoteLayout(
  width = layoutWidth,
) {
  const safeWidth = width - reprogrammingNoteSideInset * 2;
  const wrapped = await wrapTextToWidth(
    reprogrammingNote,
    safeWidth,
    getParticipationTicketTypography("note", width),
    width,
  );
  return {
    text: reprogrammingNote,
    lines: wrapped.lines,
    lineWidths: wrapped.widths,
    width,
    centerX: width / 2,
    safeWidth,
    sideInset: reprogrammingNoteSideInset,
  };
}

export function getParticipationTicketCutoutCenterY(
  noteY: number,
  noteLineCount: number,
  noteLineHeight: number,
) {
  return noteY + (Math.max(1, noteLineCount) - 1) * noteLineHeight / 2;
}

const colors = {
  reserved: { header: "#a64b16", accent: "#71320e", soft: "#ffe0bd", pale: "#faf5f1", edge: "#ead8cd", payment: "#1d1a23" },
  confirmed: { header: "#176b52", accent: "#135541", soft: "#d8f6e8", pale: "#f0faf6", edge: "#cce8dc", payment: "#153d33" },
  released: { header: "#684451", accent: "#653244", soft: "#f2dfe5", pale: "#f5f3f4", edge: "#ded9dc", payment: "#2b292e" },
};

const escapeXml = (value: unknown) =>
  String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");

function wrapText(value: string, maxCharacters: number) {
  const words = String(value || "").trim().split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let line = "";
  for (const word of words) {
    if (!line) {
      line = word;
    } else if (`${line} ${word}`.length <= maxCharacters) {
      line += ` ${word}`;
    } else {
      lines.push(line);
      line = word;
    }
  }
  if (line) lines.push(line);
  return lines.length ? lines : [""];
}

export function getParticipationTicketTypography(
  role: StorefrontTypographyRole,
  viewportWidthPx = layoutWidth,
) {
  const token = storefrontTokens.typography[role];
  const fontSize = resolveFluidFontSize(token.fontSize, viewportWidthPx);
  return {
    fontSize,
    fontWeight: token.weight,
    letterSpacing: fontSize * token.letterSpacingEm,
    lineHeight: Math.ceil(fontSize * token.lineHeight),
    fontFamily:
      token.family === "body"
        ? "'Satoshi Variable', Arial, sans-serif"
        : "'Cabinet Grotesk Variable', Arial, sans-serif",
  };
}

function svgText(
  value: string,
  x: number,
  y: number,
  options: { size?: number; weight?: number; fill?: string; anchor?: string; max?: number; lineHeight?: number; letterSpacing?: number; fontFamily?: string } = {},
) {
  const {
    size = 24,
    weight = 400,
    fill = "#211d24",
    anchor = "start",
    max = 48,
    lineHeight = Math.ceil(size * 1.38),
    letterSpacing = 0,
    fontFamily = "Arial, sans-serif",
  } = options;
  const lines = wrapText(value, max);
  return `<text x="${x}" y="${y}" text-anchor="${anchor}" font-family="${escapeXml(fontFamily)}" font-size="${size}" font-weight="${weight}" letter-spacing="${letterSpacing}" fill="${fill}">${lines
    .map((line, index) => `<tspan x="${x}" dy="${index === 0 ? 0 : lineHeight}">${escapeXml(line)}</tspan>`)
    .join("")}</text>`;
}

function ticketText(
  role: StorefrontTypographyRole,
  value: string,
  x: number,
  y: number,
  options: Parameters<typeof svgText>[3] = {},
) {
  const style = getParticipationTicketTypography(role);
  return svgText(value, x, y, {
    size: style.fontSize,
    weight: style.fontWeight,
    letterSpacing: style.letterSpacing,
    lineHeight: style.lineHeight,
    fontFamily: style.fontFamily,
    ...options,
  });
}

function formatCount(value: number) {
  return `${value} ${value === 1 ? "número" : "números"}`;
}

export function formatParticipationTicketRaffleLabel(
  editionNumber?: number | null,
) {
  return Number.isInteger(editionNumber) && Number(editionNumber) > 0
    ? `RIFA N.º ${editionNumber}`
    : "RIFA";
}

export function getParticipationTicketStatusBadgeLayout(label: string) {
  const { size, typography } = storefrontTokens;
  const labelFontSize = resolveFluidFontSize(
    typography.label.fontSize,
    layoutWidth,
  );
  const letterSpacing = labelFontSize * typography.label.letterSpacingEm;
  const labelAdvance = Array.from(label).reduce(
    (sum, character) => sum + (labelGlyphWidthEm[character] ?? 0.667),
    0,
  ) * labelFontSize + Math.max(0, label.length - 1) * letterSpacing;
  const padding = ticketSpacing.base;
  const iconSize = size.innerIconBadge.px;
  const gap = ticketSpacing.xs;
  const height = ticketSpacing.base * 2;
  const width = Math.ceil(padding * 2 + iconSize + gap + labelAdvance);
  const x = layoutWidth - padding * 2 - width;
  const y = ticketSpacing.base * 2;

  return {
    x,
    y,
    width,
    height,
    radius: ticketSpacing.base,
    padding,
    iconSize,
    iconX: x + padding,
    iconY: y + (height - iconSize) / 2,
    gap,
    textX: x + width - padding,
    labelAdvance,
    labelStartX: x + width - padding - labelAdvance,
    textY: y + height / 2 + labelFontSize * 0.4,
    fontSize: labelFontSize,
    fontWeight: typography.label.weight,
    letterSpacing,
  };
}

async function buildTicketSvg(data: ParticipationTicketData) {
  const theme =
    data.status === "RESERVED"
      ? colors.reserved
      : data.status === "CONFIRMED"
        ? colors.confirmed
        : colors.released;
  const statusLabel =
    data.status === "RESERVED"
      ? "APARTADA"
      : data.status === "CONFIRMED"
        ? "CONFIRMADA"
        : "LIBERADA";
  const detailLabel =
    data.status === "RESERVED"
      ? "TIEMPO DE APARTADO"
      : data.status === "CONFIRMED"
        ? "PAGO CONFIRMADO"
        : "CAUSA DE LIBERACIÓN";
  const detailValue =
    data.status === "RESERVED"
      ? data.expiresAt
        ? `Vence el ${data.expiresAt}`
        : "Sin límite automático"
      : data.status === "CONFIRMED"
        ? data.eventDate
        : data.releaseReason === "DEADLINE"
          ? "Plazo de pago vencido"
          : "Participación cancelada";
  const detailCopy =
    data.status === "RESERVED"
      ? data.expiresAt
        ? `El apartado es temporal. Tienes ${data.reservedDuration || "24 horas"} para confirmar tu pago; si el plazo vence, tu selección se libera automáticamente.`
        : "Tu selección permanece apartada y no tiene una liberación automática configurada."
      : data.status === "CONFIRMED"
        ? "Tu participación quedó registrada para la rifa. Por ahora, no necesitas realizar otra acción."
        : data.releaseReason === "DEADLINE"
          ? "El plazo para completar el pago venció. Tu selección se liberó y ya no está apartada a tu nombre."
          : "La participación se canceló. Tu selección ya no está apartada a tu nombre.";

  const titleStyle = getParticipationTicketTypography("display");
  const secondaryStyle = getParticipationTicketTypography("secondary");
  const noteStyle = getParticipationTicketTypography("note");
  const nameStyle = getParticipationTicketTypography("h2");
  const labelStyle = getParticipationTicketTypography("label");
  const subtitleStyle = getParticipationTicketTypography("subtitle");
  const titleLines = (
    await wrapTextToWidth(
      data.raffleName || "Rifa",
      bodyWidth,
      titleStyle,
      layoutWidth,
    )
  ).lines;
  const drawIconSize = 16;
  const drawContentX = bodyX + drawIconSize + ticketSpacing.sm;
  const drawDateWidth = bodyX + bodyWidth - drawContentX;
  const drawDateLines = (
    await wrapTextToWidth(
      data.drawDate || "Fecha por confirmar",
      drawDateWidth,
      secondaryStyle,
      layoutWidth,
    )
  ).lines;
  const noteLayout = await getParticipationTicketReprogrammingNoteLayout();
  const noteLines = noteLayout.lines;
  const brandEyebrowY = 37;
  const brandNameY =
    brandEyebrowY + labelStyle.lineHeight + ticketSpacing.xs;
  const raffleLabelY =
    brandNameY + subtitleStyle.lineHeight + ticketSpacing.lg + ticketSpacing.sm;
  const headerTitleY =
    raffleLabelY + labelStyle.lineHeight + ticketSpacing.fieldGroup;
  const drawY =
    headerTitleY + titleLines.length * titleStyle.lineHeight + ticketSpacing.xs;
  const drawDateY = drawY + labelStyle.lineHeight + ticketSpacing.xs;
  const drawBlockHeight =
    labelStyle.lineHeight + ticketSpacing.xs + drawDateLines.length * secondaryStyle.lineHeight;
  const drawIconY =
    drawY -
    labelStyle.fontSize +
    (drawBlockHeight - drawIconSize) / 2;
  const noteY = drawY + drawBlockHeight + ticketSpacing.fieldGroup;
  const headerBottom =
    noteY + noteLines.length * noteStyle.lineHeight + ticketSpacing.lg;
  const bodyTop = headerBottom + ticketSpacing.fieldGroup;

  const tickets = Array.from(new Set(data.ticketNumbers));
  const ticketRows = Math.ceil(tickets.length / 3);
  const ticketHeaderBaselineY =
    ticketSpacing.md + labelStyle.fontSize;
  const ticketGridTop =
    ticketSpacing.md + labelStyle.lineHeight + ticketSpacing.sm;
  const ticketsCardHeight =
    ticketGridTop +
    ticketRows * 40 +
    Math.max(0, ticketRows - 1) * ticketSpacing.sm +
    ticketSpacing.md;
  const opportunities = data.opportunities.filter((entry) => entry.numbers.length);
  const opportunityNumberX = bodyX + 62;
  const opportunityNumberWidth = bodyX + bodyWidth - ticketSpacing.md - opportunityNumberX;
  const opportunityValueStyle = { ...labelStyle, fontWeight: 600, letterSpacing: 0 };
  const opportunityRows = await Promise.all(
    opportunities.map(async (entry) => ({
      ...entry,
      lines: (
        await wrapTextToWidth(
          entry.numbers.join(", "),
          opportunityNumberWidth,
          opportunityValueStyle,
          layoutWidth,
        )
      ).lines,
    })),
  );
  const opportunityHeaderBaselineY =
    ticketSpacing.md + labelStyle.fontSize;
  const opportunityRowsTop =
    ticketSpacing.md + labelStyle.lineHeight + ticketSpacing.fieldGroup;
  const opportunitiesHeight = opportunityRows.length
    ? opportunityRowsTop +
      opportunityRows.reduce(
        (sum, entry) =>
          sum + entry.lines.length * labelStyle.lineHeight + ticketSpacing.md,
        0,
      )
    : 0;

  const metadataDividerX = 212;
  const metadataRightX = metadataDividerX + ticketSpacing.md;
  const metadataLabelY = ticketSpacing.sm;
  const metadataValueY =
    metadataLabelY + labelStyle.lineHeight + ticketSpacing.xs;
  const metadataLeftX = bodyX + ticketSpacing.sm;
  const metadataLeftWidth = metadataDividerX - ticketSpacing.sm - metadataLeftX;
  const metadataRightWidth =
    bodyX + bodyWidth - ticketSpacing.sm - metadataRightX;
  const participantNameLines = (
    await wrapTextToWidth(
      data.participantName || "Participante",
      metadataLeftWidth,
      nameStyle,
      layoutWidth,
    )
  ).lines;
  const eventDateLines = (
    await wrapTextToWidth(
      data.eventDate,
      metadataRightWidth,
      secondaryStyle,
      layoutWidth,
    )
  ).lines;
  const metadataHeight =
    metadataValueY +
    Math.max(
      participantNameLines.length * nameStyle.lineHeight,
      eventDateLines.length * secondaryStyle.lineHeight,
    ) +
    ticketSpacing.base;
  let y = bodyTop;
  const statusIcon =
    data.status === "RESERVED"
      ? `<circle cx="12" cy="12" r="8"/><path d="M12 7.5V12l3 2" stroke-linecap="round" stroke-linejoin="round"/>`
      : data.status === "CONFIRMED"
        ? `<circle cx="12" cy="12" r="8"/><path d="m8.5 12 2.3 2.3 4.8-5" stroke-linecap="round" stroke-linejoin="round"/>`
        : `<rect x="5" y="10" width="14" height="10" rx="2"/><path d="M9 10V7a4 4 0 0 1 7.5-2" stroke-linecap="round"/>`;
  const statusBadge = getParticipationTicketStatusBadgeLayout(statusLabel);
  const header = [
    ticketText("label", "MI PARTICIPACIÓN", 70, brandEyebrowY, { fill: "#ffffffb8" }),
    ticketText("subtitle", data.brandName || "Rancho Las Trojes", 70, brandNameY, { fill: "#ffffff" }),
    `<rect x="${statusBadge.x}" y="${statusBadge.y}" width="${statusBadge.width}" height="${statusBadge.height}" rx="${statusBadge.radius}" fill="${theme.soft}" stroke="#ffffff33" stroke-width="1"/>`,
    `<svg x="${statusBadge.iconX}" y="${statusBadge.iconY}" width="${statusBadge.iconSize}" height="${statusBadge.iconSize}" viewBox="0 0 24 24" fill="none" stroke="${theme.accent}" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">${statusIcon}</svg>`,
    ticketText("label", statusLabel, statusBadge.textX, statusBadge.textY, { fill: theme.accent, anchor: "end" }),
    ticketText("label", formatParticipationTicketRaffleLabel(data.editionNumber), bodyX, raffleLabelY, { fill: "#ffffffa8" }),
    ...titleLines.map((line, index) => ticketText("display", line, bodyX, headerTitleY + index * titleStyle.lineHeight, { fill: "#ffffff", max: 100 })),
    `<svg x="${bodyX}" y="${drawIconY}" width="${drawIconSize}" height="${drawIconSize}" viewBox="0 0 24 24" fill="none" stroke="#ffffffd0" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M5.5 6.5h13a1.5 1.5 0 0 1 1.5 1.5v10a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 18V8a1.5 1.5 0 0 1 1.5-1.5Z"/><path d="M8 4v5M16 4v5M4 10.5h16M8 14h2M14 14h2M8 17h2"/></svg>`,
    ticketText("label", "FECHA Y HORA DE LA RIFA", drawContentX, drawY, { fill: "#ffffffd0" }),
    ...drawDateLines.map((line, index) => ticketText("secondary", line, drawContentX, drawDateY + index * secondaryStyle.lineHeight, { fill: "#ffffff", max: 100, weight: 700 })),
    ...noteLines.map((line, index) =>
      ticketText("note", line, noteLayout.centerX, noteY + index * noteStyle.lineHeight, {
        fill: "#ffffffa8",
        anchor: "middle",
        max: 100,
      }),
    ),
  ].join("");

  const sections: string[] = [];
  const participantDateLabel =
    data.status === "RESERVED"
      ? "APARTADO"
      : data.status === "CONFIRMED"
        ? "CONFIRMACIÓN"
        : "LIBERACIÓN";
  sections.push(
    ticketText("label", "PARTICIPANTE", metadataLeftX, y + metadataLabelY, { fill: "#8a8390" }),
    ...participantNameLines.map((line, index) => ticketText("h2", line, metadataLeftX, y + metadataValueY + index * nameStyle.lineHeight, { max: 100 })),
    `<line x1="${metadataDividerX}" y1="${y}" x2="${metadataDividerX}" y2="${y + metadataHeight}" stroke="#dedbe4" stroke-width="1"/>`,
    ticketText("label", participantDateLabel, metadataRightX, y + metadataLabelY, { fill: "#8a8390" }),
    ...eventDateLines.map((line, index) => ticketText("secondary", line, metadataRightX, y + metadataValueY + index * secondaryStyle.lineHeight, { weight: 700, max: 100 })),
  );
  y += metadataHeight;
  sections.push(`<line x1="${bodyX}" y1="${y}" x2="${bodyX + bodyWidth}" y2="${y}" stroke="#d8d4dd" stroke-width="1" stroke-dasharray="3 3"/>`);
  y += ticketSpacing.md;

  sections.push(`<rect x="${bodyX}" y="${y}" width="${bodyWidth}" height="${ticketsCardHeight}" rx="16" fill="#ffffff" stroke="#e8e5eb" stroke-width="1"/>`);
  sections.push(ticketText("label", data.status === "RESERVED" ? "BOLETOS APARTADOS" : data.status === "CONFIRMED" ? "BOLETOS CONFIRMADOS" : "BOLETOS LIBERADOS", bodyX + ticketSpacing.md, y + ticketHeaderBaselineY, { fill: "#8a8390" }));
  sections.push(ticketText("label", formatCount(tickets.length).toUpperCase(), bodyX + bodyWidth - ticketSpacing.md, y + ticketHeaderBaselineY, { fill: "#8a8390", anchor: "end", letterSpacing: labelStyle.letterSpacing * 0.5 }));
  tickets.forEach((ticket, index) => {
    const column = index % 3;
    const row = Math.floor(index / 3);
    const chipWidth =
      (bodyWidth - ticketSpacing.md * 2 - ticketSpacing.sm * 2) / 3;
    const chipX =
      bodyX + ticketSpacing.md + column * (chipWidth + ticketSpacing.sm);
    const chipY = y + ticketGridTop + row * (40 + ticketSpacing.sm);
    sections.push(`<rect x="${chipX}" y="${chipY}" width="${chipWidth}" height="40" rx="8" fill="${theme.pale}" stroke="${theme.edge}" stroke-width="1"/>`);
    sections.push(ticketText("body", ticket, chipX + chipWidth / 2, chipY + 26, { weight: 700, fill: theme.accent, anchor: "middle" }));
    if (data.status === "RELEASED") sections.push(`<line x1="${chipX + 28}" y1="${chipY + 21}" x2="${chipX + chipWidth - 28}" y2="${chipY + 21}" stroke="${theme.accent}" stroke-width="1" opacity=".65"/>`);
  });
  y += ticketsCardHeight + ticketSpacing.base;

  if (opportunitiesHeight) {
    sections.push(`<rect x="${bodyX}" y="${y}" width="${bodyWidth}" height="${opportunitiesHeight}" rx="16" fill="#f8eee6" stroke="#ead3c3" stroke-width="1"/>`);
    sections.push(ticketText("label", "OPORTUNIDADES ADICIONALES", bodyX + ticketSpacing.md, y + opportunityHeaderBaselineY, { fill: "#9a5a32", letterSpacing: labelStyle.letterSpacing * 0.5 }));
    const opportunityCount = opportunities.reduce((sum, item) => sum + item.numbers.length, 0);
    sections.push(ticketText("label", `${opportunityCount} EN TOTAL`, bodyX + bodyWidth - ticketSpacing.md, y + opportunityHeaderBaselineY, { fill: "#a2765d", anchor: "end", letterSpacing: labelStyle.letterSpacing * 0.5 }));
    let rowY = y + opportunityRowsTop;
    opportunityRows.forEach((entry, entryIndex) => {
      const rowTextY = rowY + labelStyle.fontSize;
      sections.push(ticketText("label", entry.ticketNumber, bodyX + ticketSpacing.md, rowTextY, { fill: theme.accent, letterSpacing: 0 }));
      entry.lines.forEach((line, index) => sections.push(ticketText("label", line, opportunityNumberX, rowTextY + index * labelStyle.lineHeight, { weight: 600, fill: "#6f5546", max: 100, letterSpacing: 0 })));
      rowY += entry.lines.length * labelStyle.lineHeight;
      if (entryIndex < opportunityRows.length - 1) {
        const dividerY = rowY + ticketSpacing.sm;
        sections.push(`<line x1="${bodyX + ticketSpacing.md}" y1="${dividerY}" x2="${bodyX + bodyWidth - ticketSpacing.md}" y2="${dividerY}" stroke="#e6d3c7" stroke-width="1"/>`);
        rowY += ticketSpacing.md;
      }
    });
    y += opportunitiesHeight + ticketSpacing.md;
  }

  const detailLabelX = bodyX + ticketSpacing.md;
  const detailValueX = bodyX + bodyWidth - ticketSpacing.md;
  const detailLabelWidth = await measureTicketTextWidth(
    detailLabel,
    labelStyle,
    layoutWidth,
  );
  const detailValueWidth =
    bodyWidth -
    ticketSpacing.md * 2 -
    detailLabelWidth -
    ticketSpacing.xs;
  const detailValueLines = (
    await wrapTextToWidth(
      detailValue,
      detailValueWidth,
      secondaryStyle,
      layoutWidth,
    )
  ).lines;
  const detailLines = (
    await wrapTextToWidth(
      detailCopy,
      bodyWidth - ticketSpacing.md * 2,
      secondaryStyle,
      layoutWidth,
    )
  ).lines;
  const paymentAmountLabelY = ticketSpacing.md + labelStyle.fontSize;
  const paymentAmountY =
    paymentAmountLabelY + ticketSpacing.lg + ticketSpacing.xs;
  const dividerY = y + paymentAmountY + getParticipationTicketTypography("h1").lineHeight;
  const detailRowY = dividerY + ticketSpacing.md + ticketSpacing.sm;
  const detailRowHeight = Math.max(
    labelStyle.lineHeight,
    detailValueLines.length * secondaryStyle.lineHeight,
  );
  const detailCopyY = detailRowY - y + detailRowHeight + ticketSpacing.xs;
  const paymentCardHeight = Math.max(
    156,
    detailCopyY + Math.max(0, detailLines.length - 1) * secondaryStyle.lineHeight + ticketSpacing.md,
  );
  sections.push(`<rect x="${bodyX}" y="${y}" width="${bodyWidth}" height="${paymentCardHeight}" rx="16" fill="${theme.payment}"/>`);
  const paymentIconX = bodyX + ticketSpacing.md;
  const paymentIconY = y + ticketSpacing.md;
  sections.push(`<rect x="${paymentIconX}" y="${paymentIconY}" width="36" height="36" rx="8" fill="${theme.soft}"/>`);
  sections.push(`<rect x="${paymentIconX + 9}" y="${paymentIconY + 11}" width="19" height="16" rx="3" fill="none" stroke="${theme.accent}" stroke-width="1.5"/><path d="M${paymentIconX + 11} ${paymentIconY + 11}v-2a2 2 0 0 1 1.5-2l11-2v6m-4 5h8v6h-8a3 3 0 1 1 0-6Z" fill="none" stroke="${theme.accent}" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>`);
  const amountLabel = data.status === "RESERVED" ? "IMPORTE PENDIENTE DE PAGO" : data.status === "CONFIRMED" ? "IMPORTE PAGADO" : "SIN PAGO CONFIRMADO";
  sections.push(ticketText("label", amountLabel, bodyX + bodyWidth - ticketSpacing.md, y + paymentAmountLabelY, { fill: "#ffffff80", anchor: "end" }));
  if (data.status === "RELEASED") {
    sections.push(ticketText("h2", "Selección liberada", bodyX + bodyWidth - ticketSpacing.md, y + paymentAmountY, { fill: "#ffffff", anchor: "end" }));
  } else {
    sections.push(ticketText("h1", `$${data.amount}`, bodyX + bodyWidth - 42, y + paymentAmountY, { fill: "#ffffff", anchor: "end" }));
    sections.push(ticketText("label", "MXN", bodyX + bodyWidth - ticketSpacing.md, y + paymentAmountY, { weight: 600, fill: "#ffffff80", anchor: "end", letterSpacing: 0 }));
  }
  sections.push(`<line x1="${bodyX + ticketSpacing.md}" y1="${dividerY}" x2="${bodyX + bodyWidth - ticketSpacing.md}" y2="${dividerY}" stroke="#ffffff24" stroke-width="1"/>`);
  sections.push(ticketText("label", detailLabel, detailLabelX, detailRowY, { fill: "#ffffff78" }));
  detailValueLines.forEach((line, index) => sections.push(ticketText("secondary", line, detailValueX, detailRowY + index * secondaryStyle.lineHeight, { weight: 700, fill: "#ffffffde", anchor: "end", max: 100 })));
  detailLines.forEach((line, index) => sections.push(ticketText("secondary", line, bodyX + ticketSpacing.md, y + detailCopyY + index * secondaryStyle.lineHeight, { weight: 400, fill: "#ffffffa0", max: 100 })));
  y += paymentCardHeight + ticketSpacing.fieldGroup;

  const fullHeight = y;
  if ((fullHeight + ticketOuterInset * 2) * renderScale > 14_000) {
    throw new Error("El ticket excede la altura admitida para una imagen de WhatsApp.");
  }
  const canvasWidth = layoutWidth + ticketOuterInset * 2;
  const canvasHeight = fullHeight + ticketOuterInset * 2;
  const canvasRenderWidth = Math.ceil(canvasWidth * renderScale);
  const renderHeight = Math.ceil(canvasHeight * renderScale);
  const cutoutCenterY = getParticipationTicketCutoutCenterY(
    noteY,
    noteLines.length,
    noteStyle.lineHeight,
  );
  const ticketSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="${canvasRenderWidth}" height="${renderHeight}" viewBox="0 0 ${canvasWidth} ${canvasHeight}"><rect width="100%" height="100%" fill="${ticketCanvasBackground}"/><g transform="translate(${ticketOuterInset} ${ticketOuterInset})"><rect width="${layoutWidth}" height="${fullHeight}" rx="34" fill="#f8f7f4"/><path d="M34 0H368a34 34 0 0 1 34 34v${headerBottom - 34}H0V34A34 34 0 0 1 34 0Z" fill="${theme.header}"/><circle cx="0" cy="${cutoutCenterY}" r="${ticketCutoutRadius}" fill="${ticketCanvasBackground}"/><circle cx="${layoutWidth}" cy="${cutoutCenterY}" r="${ticketCutoutRadius}" fill="${ticketCanvasBackground}"/>${header}${sections.join("")}</g></svg>`;
  return { svg: ticketSvg, width: canvasRenderWidth, height: renderHeight };
}

async function resolveLogoBuffer(url?: string | null) {
  if (!url) return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
  try {
    const response = await fetch(parsed, { signal: AbortSignal.timeout(5_000) });
    if (!response.ok) return null;
    const contentType = response.headers.get("content-type") || "";
    if (!contentType.startsWith("image/")) return null;
    const bytes = Buffer.from(await response.arrayBuffer());
    if (!bytes.length || bytes.length > 5 * 1024 * 1024) return null;
    return await sharp(bytes).resize(68, 68, { fit: "contain" }).png().toBuffer();
  } catch {
    return null;
  }
}

function logoLayer(logo: Buffer | null) {
  const mark = Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="80" height="80"><circle cx="40" cy="40" r="39" fill="#fff" stroke="#ffffff66" stroke-width="2"/></svg>`,
  );
  const overlays = logo ? [{ input: logo, left: 6, top: 6 }] : [];
  return sharp(mark).composite(overlays).png().toBuffer();
}

export async function renderParticipationTicketJpeg(
  data: ParticipationTicketData,
  logoUrl?: string | null,
) {
  const layout = await buildTicketSvg(data);
  const logo = await resolveLogoBuffer(logoUrl);
  const mark = await logoLayer(logo);
  const image = await sharp(Buffer.from(layout.svg))
    .composite([
      {
        input: mark,
        left: Math.round((ticketOuterInset + bodyX) * renderScale),
        top: Math.round((ticketOuterInset + bodyX) * renderScale),
      },
    ])
    .jpeg({ quality: 82, mozjpeg: true })
    .toBuffer();
  if (image.length > 5 * 1024 * 1024) {
    throw new Error("El ticket excede el límite de tamaño de imagen de WhatsApp.");
  }
  return { buffer: image, width: layout.width, height: layout.height };
}

export function getParticipationTicketStorageKey(jobId: string) {
  const digest = createHash("sha256").update(jobId).digest("hex").slice(0, 32);
  return `whatsapp/raffle-participation-tickets/${digest}.jpg`;
}

export function getParticipationTicketCleanupJobId(
  jobId: string,
  attempt: number,
) {
  const digest = createHash("sha256")
    .update(`${jobId}:${attempt}`)
    .digest("hex")
    .slice(0, 32);
  return `raffle-ticket-image-cleanup-${digest}`;
}

export async function uploadParticipationTicketImage(params: {
  data: ParticipationTicketData;
  jobId: string;
  logoUrl?: string | null;
}) {
  const rendered = await renderParticipationTicketJpeg(params.data, params.logoUrl);
  const key = getParticipationTicketStorageKey(params.jobId);
  await storageService.uploadPrivateObject(rendered.buffer, key, "image/jpeg");
  return {
    key,
    url: await storageService.createSignedReadUrl(key),
  };
}

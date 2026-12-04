export type FluidFontSizeToken = {
  minRem: number;
  preferredVw: number;
  maxRem: number;
};

export type StorefrontSpaceTokenName =
  | "xs"
  | "sm"
  | "base"
  | "md"
  | "lg"
  | "fieldGroup"
  | "xl"
  | "2xl"
  | "3xl";

export type StorefrontTypographyRole =
  | "hero"
  | "campaignOffer"
  | "display"
  | "h1"
  | "h2"
  | "subtitle"
  | "body"
  | "secondary"
  | "note"
  | "label"
  | "caption";

export type StorefrontTypographyToken = {
  fontSize: FluidFontSizeToken;
  weight: number;
  letterSpacingEm: number;
  lineHeight: number;
  family: "body" | "display";
};

export const storefrontTokens: {
  space: {
    xs: { css: string; px: number };
    sm: { css: string; px: number };
    base: { css: string; px: number };
  };
  size: {
    innerIconBadge: { css: string; space: "base"; px: number };
  };
  fontFamily: { body: string; display: string };
  typography: Record<StorefrontTypographyRole, StorefrontTypographyToken>;
};

export function resolveFluidFontSize(
  token: FluidFontSizeToken,
  viewportWidthPx: number,
  rootFontSizePx?: number,
): number;

export function resolveStorefrontSpaceToken(
  tokenName: StorefrontSpaceTokenName,
  viewportWidthPx: number,
  rootFontSizePx?: number,
): number;

export function resolveStorefrontInsetToken(
  tokenName: "pageMobile" | "pageDesktop",
  rootFontSizePx?: number,
): number;

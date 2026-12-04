const source = require("./storefront.json");

const storefrontTokens = {
  ...source,
  size: {
    ...source.size,
    innerIconBadge: {
      ...source.size.innerIconBadge,
      px: source.space[source.size.innerIconBadge.space].px,
    },
  },
};

function resolveFluidFontSize(token, viewportWidthPx, rootFontSizePx = 16) {
  const minimum = token.minRem * rootFontSizePx;
  const preferred = (token.preferredVw / 100) * viewportWidthPx;
  const maximum = token.maxRem * rootFontSizePx;
  return Math.min(maximum, Math.max(minimum, preferred));
}

function resolveStorefrontSpaceToken(
  tokenName,
  viewportWidthPx,
  rootFontSizePx = 16,
) {
  const token = source.space[tokenName];
  if (!token) throw new Error(`Unknown Storefront spacing token: ${tokenName}`);
  if (typeof token.px === "number") return token.px;
  if (token.fluid) {
    return resolveFluidFontSize(token.fluid, viewportWidthPx, rootFontSizePx);
  }
  if (token.sum) {
    return token.sum.reduce(
      (sum, part) =>
        sum +
        resolveStorefrontSpaceToken(part, viewportWidthPx, rootFontSizePx),
      0,
    );
  }
  if (token.multiply) {
    return (
      resolveStorefrontSpaceToken(
        token.multiply.token,
        viewportWidthPx,
        rootFontSizePx,
      ) * token.multiply.factor
    );
  }
  throw new Error(`Storefront spacing token cannot be resolved: ${tokenName}`);
}

function resolveStorefrontInsetToken(tokenName, rootFontSizePx = 16) {
  const token = source.inset[tokenName];
  if (!token) throw new Error(`Unknown Storefront inset token: ${tokenName}`);
  return token.rem * rootFontSizePx;
}

module.exports = {
  storefrontTokens,
  resolveFluidFontSize,
  resolveStorefrontSpaceToken,
  resolveStorefrontInsetToken,
};

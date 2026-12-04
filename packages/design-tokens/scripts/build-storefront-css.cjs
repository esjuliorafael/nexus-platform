const fs = require("node:fs");
const path = require("node:path");
const tokens = require("../storefront.json");

const typography = Object.entries(tokens.typography)
  .map(([name, token]) => {
    const cssName = name.replace(
      /[A-Z]/g,
      (letter) => `-${letter.toLowerCase()}`,
    );
    return [
      `  --sf-text-${cssName}: clamp(${token.fontSize.minRem}rem, ${token.fontSize.preferredVw}vw, ${token.fontSize.maxRem}rem);`,
      `  --sf-weight-${cssName}: ${token.weight};`,
      `  --sf-tracking-${cssName}: ${token.letterSpacingEm}em;`,
      `  --sf-line-height-${cssName}: ${token.lineHeight};`,
    ].join("\n");
  })
  .join("\n");
const spaces = Object.entries(tokens.space)
  .map(([name, token]) => {
    const cssName = name.replace(
      /[A-Z]/g,
      (letter) => `-${letter.toLowerCase()}`,
    );
    return `  --sf-space-${cssName}: ${token.css};`;
  })
  .join("\n");
const insets = Object.entries(tokens.inset)
  .map(([name, token]) => {
    const cssName = name.replace(
      /[A-Z]/g,
      (letter) => `-${letter.toLowerCase()}`,
    );
    return `  --sf-inset-${cssName}: ${token.css};`;
  })
  .join("\n");
const css = `:root {
  --sf-font-family-body: ${tokens.fontFamily.body};
  --sf-font-family-display: ${tokens.fontFamily.display};
${spaces}
${insets}
  --sf-size-inner-icon-badge: ${tokens.size.innerIconBadge.css};
${typography}
}
`;

fs.writeFileSync(path.join(__dirname, "..", "storefront.css"), css);

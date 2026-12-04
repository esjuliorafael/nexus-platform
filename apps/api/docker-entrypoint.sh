#!/bin/sh
set -e

ticket_font_dir="${NEXUS_TICKET_FONT_DIR:-/usr/local/share/fonts/nexus-ticket}"
if [ -d "$ticket_font_dir" ]; then
  fc-cache -f "$ticket_font_dir"
fi

if [ "$NEXUS_SERVICE_MODE" = "payments-gateway" ]; then
  pnpm --dir packages/db exec prisma migrate deploy --schema=prisma/platform/schema.prisma
  exec node apps/api/dist/payments-gateway.js
fi

pnpm --dir packages/db exec prisma migrate deploy --schema=prisma/store/schema.prisma
if [ "$RAFFLE_ENABLED" = "true" ]; then
  DATABASE_URL="$RAFFLE_DATABASE_URL" pnpm --dir packages/db exec prisma migrate deploy --schema=prisma/raffle/schema.prisma
else
  echo 'Raffle module disabled, skipping migrations'
fi

exec node apps/api/dist/server.js

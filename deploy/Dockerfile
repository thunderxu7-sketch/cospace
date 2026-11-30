FROM node:22-trixie-slim AS builder

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

COPY next.config.ts next-env.d.ts tsconfig.json ./
COPY src ./src
COPY packages ./packages
COPY server ./server
COPY scripts/dev.mjs scripts/migrate.ts scripts/bootstrap-workspace.ts ./scripts/

ENV COSPACE_MODE=pilot NEXT_TELEMETRY_DISABLED=1
RUN npm run build \
 && rm -rf .next/cache \
    node_modules/@playwright \
    node_modules/playwright* \
    node_modules/@axe-core \
    node_modules/vitest \
    node_modules/@vitest \
    node_modules/prettier

FROM node:22-trixie-slim AS app

WORKDIR /app
RUN chown node:node /app
USER node

COPY --from=builder --chown=node:node /app/package.json /app/package-lock.json ./
COPY --from=builder --chown=node:node /app/next.config.ts /app/tsconfig.json ./
COPY --from=builder --chown=node:node /app/node_modules ./node_modules
COPY --from=builder --chown=node:node /app/.next ./.next
COPY --from=builder --chown=node:node /app/packages ./packages
COPY --from=builder --chown=node:node /app/server ./server
COPY --from=builder --chown=node:node /app/scripts ./scripts

ENV COSPACE_MODE=pilot NEXT_TELEMETRY_DISABLED=1 NODE_ENV=production
CMD ["node", "scripts/dev.mjs", "--production"]

FROM caddy:2-alpine AS caddy

FROM app AS render
COPY --from=caddy /usr/bin/caddy /usr/bin/caddy
COPY --chown=node:node deploy/Caddyfile.example /app/deploy/Caddyfile
CMD ["node", "scripts/dev.mjs", "--render"]

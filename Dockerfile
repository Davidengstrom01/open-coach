# One multi-stage build for api, worker and web. Pick the target with --target.
FROM node:22-alpine AS base
RUN npm i -g pnpm@12.29.0
WORKDIR /app

FROM base AS build
COPY . .
RUN pnpm install --frozen-lockfile && pnpm build \
 && pnpm deploy --filter @open-coach/api --prod /out/api \
 && pnpm deploy --filter @open-coach/worker --prod /out/worker

FROM node:22-alpine AS api
WORKDIR /app
COPY --from=build /out/api .
ENV NODE_ENV=production PORT=3000
USER node
CMD ["node", "dist/index.js"]

FROM node:22-alpine AS worker
WORKDIR /app
COPY --from=build /out/worker .
ENV NODE_ENV=production
USER node
CMD ["node", "dist/index.js"]

FROM caddy:2-alpine AS web
COPY Caddyfile /etc/caddy/Caddyfile
COPY --from=build /app/apps/web/dist /srv

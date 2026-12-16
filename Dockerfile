# One multi-stage build for api and web. Pick the target with --target.
FROM node:22-alpine AS base
RUN npm i -g pnpm@12.29.0
WORKDIR /app

FROM base AS build
COPY . .
RUN pnpm install --frozen-lockfile && pnpm build \
 && pnpm deploy --filter @open-coach/api --prod /out/api

FROM node:22-alpine AS api
WORKDIR /app
COPY --from=build /out/api .
ENV NODE_ENV=production PORT=3000
USER node
CMD ["node", "dist/index.js"]


FROM caddy:2-alpine AS web
COPY Caddyfile /etc/caddy/Caddyfile
COPY --from=build /app/apps/web/dist /srv

# Garmin bridge: the unofficial garminconnect library (Python) behind a tiny internal API.
FROM python:3.12-slim AS garmin
WORKDIR /app
COPY apps/garmin/requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY apps/garmin/bridge.py .
USER nobody
ENV PYTHONUNBUFFERED=1
CMD ["python", "bridge.py"]

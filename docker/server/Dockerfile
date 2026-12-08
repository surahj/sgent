# syntax=docker/dockerfile:1
# Sgent server image: the backend plus the built web UI (served by the backend).
# Built from the repo root: `docker compose build` or
#   docker build -f docker/server/Dockerfile -t sgent-server:local .
# It starts sandboxes through the Docker socket Compose mounts into it.

ARG NODE_IMAGE=node:22-bookworm-slim

FROM ${NODE_IMAGE} AS base
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH CI=1
RUN corepack enable
WORKDIR /app
# Native addons (better-sqlite3) compile here if no prebuilt binary matches.
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 make g++ \
 && rm -rf /var/lib/apt/lists/*
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/cli/package.json packages/cli/
COPY packages/core/package.json packages/core/
COPY packages/sandbox-rpc/package.json packages/sandbox-rpc/
COPY packages/server/package.json packages/server/
COPY packages/web/package.json packages/web/

# ─── Web UI build ─────────────────────────────────────────────────────────────
FROM base AS web
RUN --mount=type=cache,id=pnpm,target=/pnpm/store pnpm install --frozen-lockfile --filter @sgent/web...
COPY packages/web packages/web
RUN pnpm --filter @sgent/web build

# ─── Server production dependencies ──────────────────────────────────────────
FROM base AS deps
RUN --mount=type=cache,id=pnpm,target=/pnpm/store pnpm install --frozen-lockfile --prod --filter @sgent/server...

# ─── Runtime ─────────────────────────────────────────────────────────────────
FROM ${NODE_IMAGE} AS runtime
ENV NODE_ENV=production \
    PORT=8787 \
    SGENT_DATA_DIR=/data \
    SGENT_WEB_DIST=/app/packages/web/dist
WORKDIR /app
COPY --from=deps /app /app
COPY packages/core/src packages/core/src
COPY packages/core/tsconfig.json packages/core/
COPY packages/sandbox-rpc/src packages/sandbox-rpc/src
COPY packages/sandbox-rpc/tsconfig.json packages/sandbox-rpc/
COPY packages/server/src packages/server/src
COPY packages/server/tsconfig.json packages/server/
COPY --from=web /app/packages/web/dist packages/web/dist
# The data volume mounts here; a fresh named volume takes this ownership.
RUN mkdir -p /data && chown node:node /data
# Non-root. Compose adds the Docker socket's group at runtime (group_add).
USER node
WORKDIR /app/packages/server
EXPOSE 8787
# Checks the address the server listens on (Compose: its control-network
# alias, not loopback).
HEALTHCHECK --interval=10s --timeout=3s --start-period=20s --retries=3 \
  CMD ["node", "-e", "const h=process.env.HOST;fetch('http://'+(!h||h==='0.0.0.0'?'127.0.0.1':h)+':'+(process.env.PORT||8787)+'/api/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "--import", "tsx", "src/index.ts"]

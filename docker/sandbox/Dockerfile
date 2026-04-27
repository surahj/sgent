# Sgent sandbox image — runs the RPC agent inside an isolated container.
# Built from the repo root: `docker build -f docker/sandbox/Dockerfile -t sgent-sandbox:local .`

# ─── Stage 1: builder ─────────────────────────────────────────────────────────
# Uses node:22-alpine to esbuild the RPC server into a single self-contained
# JS file. Keeps the runtime image free of npm/node_modules clutter.
FROM node:22-alpine AS builder
WORKDIR /build

# Copy only what the bundle needs
COPY packages/sandbox-rpc/package.json packages/sandbox-rpc/tsconfig.json ./
COPY packages/sandbox-rpc/src ./src

# Install esbuild + ws (esbuild bundles ws into the output, then esbuild itself
# is discarded with this build stage).
RUN npm install --no-package-lock --no-audit --no-fund --silent \
      esbuild@^0.28.0 ws@^8.18.0 \
 && npx esbuild src/server.ts \
      --bundle --platform=node --target=node22 --format=esm \
      --outfile=dist/server.mjs \
      --banner:js='import { createRequire } from "module"; const require = createRequire(import.meta.url);'

# ─── Stage 2: runtime ─────────────────────────────────────────────────────────
# Ubuntu 24.04 + Node 22 + Python 3.12 + build tools — the agent uses these to
# install dependencies and run user-generated projects.
FROM ubuntu:24.04 AS runtime
ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      curl ca-certificates git build-essential python3 python3-pip \
 && curl -fsSL https://deb.nodesource.com/setup_22.x | bash - \
 && apt-get install -y --no-install-recommends nodejs \
 && apt-get clean \
 && rm -rf /var/lib/apt/lists/*

# Non-root user; /workspace is the only writable area for the agent
RUN useradd -ms /bin/bash sandbox \
 && mkdir -p /workspace \
 && chown sandbox:sandbox /workspace
USER sandbox
WORKDIR /workspace

# Copy the prebuilt bundle from the builder stage
COPY --from=builder --chown=sandbox:sandbox /build/dist/server.mjs /app/server.mjs

ENV WORKSPACE=/workspace
ENV RPC_PORT=7700
# Bind to 0.0.0.0 so traffic forwarded via Docker's port mapping reaches us.
# Security is enforced on the host side (HostIp 127.0.0.1 in PortBindings).
ENV RPC_HOST=0.0.0.0
EXPOSE 7700

CMD ["node", "/app/server.mjs"]

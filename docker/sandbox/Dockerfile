# Sgent sandbox image — runs the RPC agent inside an isolated container.
# Built from the repo root: `docker build -f docker/sandbox/Dockerfile -t sgent-sandbox:local .`

# ─── Stage 1: JS bundle ───────────────────────────────────────────────────────
# Bundles the RPC server into a single ESM file. node-pty is marked external
# so it is not inlined (its native .node binary can't be bundled by esbuild).
FROM node:22-alpine AS builder
WORKDIR /build

COPY packages/sandbox-rpc/package.json packages/sandbox-rpc/tsconfig.json ./
COPY packages/sandbox-rpc/src ./src

RUN npm install --no-package-lock --no-audit --no-fund --silent --omit=dev \
      esbuild@^0.28.0 ws@^8.18.0 \
 && npx esbuild src/server.ts \
      --bundle --platform=node --target=node22 --format=esm \
      --external:node-pty \
      --outfile=dist/server.mjs \
      --banner:js='import { createRequire } from "module"; const require = createRequire(import.meta.url);'

# ─── Stage 2: node-pty native build ──────────────────────────────────────────
# Build node-pty on the same OS/ABI as the runtime (Ubuntu 24.04 / glibc) so
# the prebuilt binary is compatible. build-essential + python3 are needed for
# node-gyp if prebuild-install can't fetch a prebuilt tarball.
FROM ubuntu:24.04 AS native
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      curl ca-certificates build-essential python3 \
 && curl -fsSL https://deb.nodesource.com/setup_22.x | bash - \
 && apt-get install -y --no-install-recommends nodejs \
 && apt-get clean \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /build
RUN npm install --no-package-lock --no-audit --no-fund --silent node-pty@^1.0.0 \
 # Linux loads the module compiled above (build/Release); the prebuilt
 # binaries for macOS and Windows (~58 MB) are never used.
 && rm -rf node_modules/node-pty/prebuilds

# ─── Stage 3: runtime ─────────────────────────────────────────────────────────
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

# Wrangler CLI for Cloudflare Pages deployments. Install globally as root so
# the sandbox user can invoke it without npx (which adds ~10 s of download on
# every deploy). Pin to wrangler@3 for stable Pages API surface.
RUN npm install -g wrangler@3 --no-audit --no-fund --silent \
 # The npm cache (~118 MB) would otherwise stay in this layer.
 && npm cache clean --force

# Non-root user; /workspace is the only writable area for the agent
RUN useradd -ms /bin/bash sandbox \
 && mkdir -p /workspace \
 && chown sandbox:sandbox /workspace
USER sandbox
WORKDIR /workspace

# Copy the prebuilt JS bundle and native node-pty module
COPY --from=builder --chown=sandbox:sandbox /build/dist/server.mjs /app/server.mjs
COPY --from=native  --chown=sandbox:sandbox /build/node_modules /app/node_modules

ENV WORKSPACE=/workspace
ENV RPC_PORT=7700
# Bind to 0.0.0.0 so traffic forwarded via Docker's port mapping reaches us.
# Security is enforced on the host side (HostIp 127.0.0.1 in PortBindings).
ENV RPC_HOST=0.0.0.0
EXPOSE 7700

CMD ["node", "/app/server.mjs"]

# Configuration

Sgent is configured with environment variables, normally in `.env` at the
repository root (start from `.env.example`). Docker Compose passes `.env` to
the server; `make dev` loads it too.

**Run mode** says where a setting applies: **Compose** (`make up` /
`docker compose up`), **dev** (`make dev`, the backend on your machine), or
**both**. Settings marked *set by Compose* are fixed in `docker-compose.yml`
and ignored in `.env`.

## Model providers

| Variable | Default | Mode | Description |
|---|---|---|---|
| `LLM_PROVIDER` | `anthropic` | both | `anthropic`, `openai`, `openrouter`, `deepseek` or `ollama`. Keys for several providers can be set at once; change this and restart to switch. |
| `ANTHROPIC_API_KEY` | — | both | Required for `anthropic`. |
| `ANTHROPIC_MODEL` | `claude-sonnet-4-6` | both | Model for `anthropic`. |
| `OPENAI_API_KEY` | — | both | Required for `openai`. |
| `OPENAI_MODEL` | `gpt-4o` | both | Model for `openai`. |
| `OPENAI_BASE_URL` | `https://api.openai.com/v1` | both | Any OpenAI-compatible API (Groq, vLLM, …). |
| `OPENROUTER_API_KEY` | — | both | Required for `openrouter`. A regular API key; management keys can't call models. |
| `OPENROUTER_MODEL` | `anthropic/claude-sonnet-4.6` | both | Any OpenRouter model id that supports tool calls. Free models end in `:free` and have small daily limits. |
| `OPENROUTER_BASE_URL` | `https://openrouter.ai/api/v1` | both | OpenRouter endpoint. |
| `DEEPSEEK_API_KEY` | — | both | Required for `deepseek`. |
| `DEEPSEEK_MODEL` | `deepseek-flash` | both | `deepseek-flash` or `deepseek-v4-pro`. Sgent turns DeepSeek's thinking mode off; `deepseek-reasoner` is refused at startup. |
| `DEEPSEEK_BASE_URL` | `https://api.deepseek.com` | both | DeepSeek endpoint. |
| `OLLAMA_BASE_URL` | `http://localhost:11434/v1` | both | Ollama endpoint. In Compose, `localhost` is the server's own container: use `http://host.docker.internal:11434/v1` for an Ollama on your machine. |
| `OLLAMA_MODEL` | `llama3.1` | both | Needs a tool-capable model (llama3.1, qwen2.5, mistral, …). |
| `SGENT_CONTEXT_WINDOW` | per model | both | Context window in tokens (at least 32000); long chats are summarised as they near it. Default: Claude 200k, gpt-4o 128k, DeepSeek 1M, OpenRouter models from OpenRouter's model list, otherwise 128k with a startup warning (set this for Ollama models). |

API keys are read from the environment only; there is no UI to enter them.

Prompt caching (cheaper, faster repeat turns) is set up for Anthropic's own
API. OpenAI and DeepSeek cache automatically and Sgent counts their cache hits;
Claude models through OpenRouter don't get Sgent's caching, so for Claude use
`LLM_PROVIDER=anthropic`. OpenRouter reports each request's cost, which Sgent
records with the turn's usage.

## Access and authentication

| Variable | Default | Mode | Description |
|---|---|---|---|
| `SGENT_PASSWORD` | — | both | Require this password to sign in. |
| `SGENT_AUTH` | — | both | `none` turns sign-in off even when Sgent is reachable from other machines. |
| `SGENT_PUBLIC_URL` | Compose: `http://localhost:<SGENT_HTTP_PORT>` | both | The address people open. Previews follow it (`<session>-<port>.preview.<host>`); `https://` also makes the session cookie `Secure`. |
| `SGENT_BIND` | `127.0.0.1` | Compose | Host address the port is published on. `0.0.0.0` makes Sgent reachable from your network. |
| `SGENT_TLS` | — | both | `1` marks the session cookie `Secure` (when TLS is terminated in front of Sgent but `SGENT_PUBLIC_URL` isn't set). |

Without a password Sgent runs open, which is fine on your own machine. It
**refuses to start** when `SGENT_PUBLIC_URL` points at another host or
`SGENT_BIND` isn't loopback and no password is set, unless `SGENT_AUTH=none`
says so explicitly.

## Ports and URLs

| Variable | Default | Mode | Description |
|---|---|---|---|
| `SGENT_HTTP_PORT` | `3000` | Compose | Port for the app and every preview. |
| `PORT` | `8787` | dev | Backend port (*set by Compose*: 8787 inside the container). |
| `HOST` | `127.0.0.1` | dev | Backend listen address (*set by Compose*). |
| `WEB_PORT` | `5173` | dev | Vite dev server for the UI. |
| `CADDY_HTTP_PORT` | `8080` | dev | Port Caddy serves previews on (*set by Compose*: 3000). |
| `SGENT_PREVIEW_BASE_URL` | `preview.<public host>`, else `http://preview.localhost:<CADDY_HTTP_PORT>` | both | Base for preview URLs. A hosted install points it at a wildcard domain, e.g. `https://preview.example.com`. |

## Sandboxes

| Variable | Default | Mode | Description |
|---|---|---|---|
| `SGENT_SANDBOX_IMAGE` | dev: `sgent-sandbox:local`; Compose: `ghcr.io/surahj/sgent-sandbox:<SGENT_VERSION>` | both | Sandbox image. Pulled on first start if missing. Use `sgent-sandbox:local` after `make build-sandbox`. |
| `SGENT_VERSION` | `latest` | Compose | Tag for the server, sandbox and egress images. |
| `SGENT_POOL_SIZE` | `2` | both | Pre-started containers that make new sessions start faster. `0` turns the pool off. |
| `SGENT_HIBERNATE_IDLE_MS` | `600000` (10 min) | both | Idle time before a session's container is removed (its files stay in a volume). `0` disables sleeping. |
| `SGENT_SANDBOX_NETWORK` | — | *set by Compose* | Docker network sandboxes join (`sgent_sandbox`). Unset in dev: sandboxes publish ports on 127.0.0.1. |
| `DOCKER_GID` | `0` | Compose | Group id of `/var/run/docker.sock`, so the non-root server can use it. Docker Desktop: leave it. Linux: `getent group docker \| cut -d: -f3`. |

Each sandbox is limited to 2 CPUs and 2 GB of memory.

## Sandbox internet access (egress)

| Variable | Default | Mode | Description |
|---|---|---|---|
| `SGENT_EGRESS_MODE` | `filtered` | Compose | `filtered`: through the egress proxy, which refuses your machine, private networks and cloud metadata addresses. `strict`: the same, and only to the domains in the allow-list. `open`: direct and unfiltered. |
| `SGENT_EGRESS_ALLOWLIST` | `./docker/egress/allowlist.txt` | Compose | Allow-list file for `strict`. One domain per line; a leading dot also matches subdomains. |
| `SGENT_EGRESS_PROXY` | — | *set by Compose* | Proxy URL given to sandboxes (`http://egress:3128`). |
| `SGENT_EGRESS_DIRECT_NETWORK` | — | *set by Compose* | Network joined in `open` mode (`sgent_egress`). |

In dev mode sandboxes are **not** isolated: they use Docker's default network.
Changing the mode replaces running sandboxes on their next start (files and
dev servers are kept).

## Data

| Variable | Default | Mode | Description |
|---|---|---|---|
| `SGENT_DATA_DIR` | dev: `data` (in `packages/server`); Compose: `/data` | both | Database, sign-in key and install id. In Compose it's the `sgent_sgent-data` volume. |
| `SGENT_DB` | `<SGENT_DATA_DIR>/sgent.db` | both | SQLite database file. |
| `SGENT_SNAPSHOT_DIR` | `<SGENT_DATA_DIR>/snapshots` | both | Only read to restore sessions that slept before v1.0. |

Each session's files live in a Docker volume named `sgent-ws-<session id>`.

## Reverse proxy (Caddy)

| Variable | Default | Mode | Description |
|---|---|---|---|
| `SGENT_CADDY_BIN` | `caddy` | dev | Caddy binary to start. Without Caddy, previews are off and the rest works. |
| `CADDY_ADMIN_URL` | `http://127.0.0.1:2019` | both | Caddy admin API Sgent configures (*set by Compose*: `http://caddy-admin:2019`). |
| `CADDY_ADMIN_LISTEN` | the host:port of `CADDY_ADMIN_URL` | both | Address Caddy's admin API binds, when it differs from the one Sgent dials. |
| `SGENT_CADDY_EXTERNAL` | — | *set by Compose* | `1`: use a Caddy that's already running instead of starting one. |
| `SGENT_APP_UPSTREAM` | — | *set by Compose* | Where Caddy sends app traffic (`server-control:8787`). |
| `SGENT_WEB_DIST` | — | *set by Compose* | Built UI the server serves itself. |

## Deploying projects

| Variable | Default | Mode | Description |
|---|---|---|---|
| `CLOUDFLARE_API_TOKEN` | — | both | For the `deploy` tool (Cloudflare Pages). |
| `CLOUDFLARE_ACCOUNT_ID` | — | both | For the `deploy` tool. |

These two are passed into sandboxes (the `deploy` tool runs there), so code
the agent runs can read them: use a token limited to Cloudflare Pages. Model
API keys are never passed into sandboxes.

## Set by Sgent (don't set these)

Sgent sets these on sandbox containers for the agent inside them:
`SGENT_RPC_TOKEN` (per-container secret), `RPC_HOST`, `RPC_PORT` (7700),
`WORKSPACE` (`/workspace`), and in `filtered`/`strict` mode `HTTP_PROXY`,
`HTTPS_PROXY`, `NO_PROXY` (and lowercase forms), `NODE_USE_ENV_PROXY=1`,
`NODE_OPTIONS=--disable-warning=UNDICI-EHPA`.

No longer used: `SGENT_SNAPSHOT_MAX_BYTES` (sleeping sessions keep their
volume; nothing is snapshotted). `SGENT_WS_DEBUG` only affects a test script.

## Make targets

| Target | What it does |
|---|---|
| `make up` / `make down` | Start (building images) / stop the Compose stack. `down` also removes its sandbox containers; files are kept. |
| `make compose-logs` | Follow the Compose stack's logs. |
| `make setup`, `make dev`, `make stop`, `make restart`, `make logs` | Development workflow. |
| `make build-sandbox` | Build `sgent-sandbox:local`. |
| `make prune-sandboxes` | List workspace volumes whose session no longer exists; with `CONFIRM=1` (`make prune-sandboxes CONFIRM=1`) removes them. |
| `make test`, `make typecheck` | Run the tests / type-check. |

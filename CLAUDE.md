# CLAUDE.md

Guidance for Claude Code (claude.ai/code) when working in this repository.

## What Sgent is

An open-source, self-hostable AI coding agent (a server-side bolt.new). A user
describes an app; Sgent works in an isolated Docker container per session,
runs the project and shows a live preview. Runs any language the sandbox image
can, LLM-agnostic (Anthropic default), self-hosted with Docker Compose.

**State:** v0.1–v0.4 shipped; v1.0 (Compose, isolation, docs, CI, release) in
progress. User docs: `README.md`, `docs/` (self-hosting, configuration,
architecture), `CONTRIBUTING.md`, `SECURITY.md`, `DESIGN.md`.

**Development docs are local only**, in the git-ignored `dev-docs/` folder:
phase plans (`dev-docs/plans/`), progress log (`dev-docs/progress/current.md`),
research notes, the PRD (`dev-docs/sgent-prd.md`). Read and update them there;
never commit them or link to them from tracked docs.

## Stack

| Layer | Choice |
|---|---|
| Monorepo | pnpm workspaces: `packages/{core,server,web,sandbox-rpc,cli}` |
| Runtime | Node 22 (`.nvmrc`); server runs TypeScript via `tsx` |
| Server | Hono + `ws`, `@hono/node-server` |
| Database | SQLite via `better-sqlite3` |
| LLM | `@anthropic-ai/sdk` (default), OpenAI-compatible, Ollama — behind `LLMProvider` |
| Sandbox | Docker via `dockerode`; RPC agent (`packages/sandbox-rpc`) inside each container; `node-pty` |
| Previews | Caddy, configured through its admin API |
| Egress (Compose) | Squid (`docker/egress`) |
| UI | React 19 + Vite, Zustand, Monaco, xterm.js, Tailwind |
| Tests | Bun (`*.test.ts`), Node test runner for server `*.integration.ts` |

## Commands

```bash
make setup                 # first time
make dev / make stop       # dev stack: backend :PORT (8787), UI :WEB_PORT (5173), Caddy :8080
make typecheck && make test
make build-sandbox         # after changing packages/sandbox-rpc or docker/sandbox
SGENT_SANDBOX_IMAGE=sgent-sandbox:local make up   # Compose stack on :3000; make down
sh docker/egress/check.sh [filtered|strict|open]  # isolation checks against a running Compose stack
```

## Two run modes, one codebase

- **`make dev`**: backend on the host; sandboxes publish RPC (7700) and port
  3000 on 127.0.0.1; the backend spawns its own Caddy. Sandboxes are **not**
  network-isolated.
- **Compose** (`SGENT_SANDBOX_NETWORK` set): sandboxes join `sgent_sandbox`
  (internal), publish nothing and are reached as `sgent-<id>:<port>`. Networks:
  `control` (server ⇄ caddy, API and Caddy admin listen only there),
  `sandbox`, `egress` (proxy ⇄ internet). Caddy serves app and previews on one
  port (3000) and refuses app requests from the sandbox subnet.

Containers/volumes carry `sgent.instance=<data/instance.id>`; each backend only
sweeps, reconnects or prunes its own.

## Architecture notes

- **Agent loop**: `async function*` yielding typed events, returning a
  `TerminalReason`. Never imports a provider directly. Prompt caching
  (`cache_control` on system prompt + tools) is required. `maxTurns` 50.
  Orphaned tool uses always get a synthetic `tool_result`.
- **Tools** implement `name, description, inputSchema (Zod), call,
  isConcurrencySafe, isReadOnly, checkPermissions` (defaults fail closed).
  Pipeline: lookup → abort check → Zod → semantic validation → hooks →
  permission resolution → execute → result budgeting → hooks → error
  classification.
- **Permissions**: hook → allow/deny rule (content patterns like
  `run_command(git *)`) → tool check → mode default → interactive prompt.
- **Sandbox RPC**: every container gets a random `SGENT_RPC_TOKEN`; the agent
  refuses WebSocket upgrades without `Authorization: Bearer <token>` and drops
  the token from its children's env. The backend never touches the sandbox
  filesystem directly.
- **Sessions**: persisted at turn boundaries; streamed events have ids and
  page reloads replay from `historyEventId`.

## Locked decisions (do not re-litigate)

- **API keys**: env vars only (`.env`); no UI field, not stored in SQLite.
- **Default model**: `claude-sonnet-4-6`; Opus opt-in; Haiku never default.
- **Preview routing**: subdomain per preview, `<session>-<port>.preview.<host>`
  (path-based `/preview/<s>/<p>/` breaks root-relative assets; legacy paths
  still route). Base from `SGENT_PREVIEW_BASE_URL`, else `preview.<host of
  SGENT_PUBLIC_URL>`, else `preview.localhost:<CADDY_HTTP_PORT>`. Hosted
  installs need wildcard DNS.
- **Caddy**: dev spawns `caddy` from PATH (admin 127.0.0.1:2019, HTTP :8080),
  stops orphaned sgent Caddys at boot and its own on SIGTERM; absent Caddy →
  previews off, app fine. Compose uses a sidecar (`SGENT_CADDY_EXTERNAL=1`,
  no `--resume`); the backend re-applies config + routes whenever the sidecar
  comes back empty. Caddy 2.11 only accepts an admin `Origin` equal to its
  listen address.
- **Sandbox image**: Ubuntu 24.04 + Node 22 + Python 3.12 + build tools +
  wrangler + RPC agent; `SGENT_SANDBOX_IMAGE` (dev default
  `sgent-sandbox:local`; Compose pulls `ghcr.io/surahj/sgent-sandbox`).
- **Hibernation (volume-only)**: after 10 min idle the container is removed,
  the `sgent-ws-<id>` volume kept; wake = new container on it, dev servers
  restarted. Containers that vanished (Docker restart, `make down`) are marked
  asleep the same way. Only session delete or `make prune-sandboxes CONFIRM=1`
  removes a volume.
- **Egress (Compose)**: `SGENT_EGRESS_MODE` `filtered` (default) | `strict`
  (allow-list) | `open`. Sandboxes get proxy env incl. `NODE_USE_ENV_PROXY=1`.
  A container made for another mode is replaced on next start.
- **Auth**: `SGENT_PASSWORD` for single-user password mode; open otherwise,
  but startup is refused when `SGENT_PUBLIC_URL`/`SGENT_BIND` expose it without
  a password unless `SGENT_AUTH=none`.
- **Edit conflicts**: last-write-wins + toast.

## Working here

- Run Node/pnpm through a clean bash with nvm's Node 22 on PATH if the shell's
  wrappers misbehave.
- Integration tests needing SQLite run under Node, not Bun.
- Keep phase plan files in `dev-docs/plans/` in sync when the implementation
  deviates; record results in `dev-docs/progress/current.md`.

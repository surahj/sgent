# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What is Sgent

Sgent is an open-source, self-hostable AI coding agent — a server-side bolt.new clone. A user types a natural-language prompt, Sgent spins up an isolated Docker container, generates the project, runs it, and exposes a live preview. Key differentiators from bolt.new: runs any language/Docker image (not WebContainers/Node-only), LLM-agnostic (Anthropic default, pluggable), fully self-hostable via `docker-compose up`.

Current state: **PRD only** (`sgent-prd.md`). No code exists yet. Development follows the milestone plan in §9 of the PRD.

---

## Tech Stack

| Layer | Choice |
|---|---|
| Frontend | React 19 + Vite |
| Editor | Monaco |
| Terminal widget | xterm.js |
| Frontend state | Zustand |
| Backend runtime | Bun |
| Backend framework | Hono |
| Validation | Zod (also generates JSON Schema for tool definitions) |
| LLM SDK | `@anthropic-ai/sdk` |
| Database | SQLite via `bun:sqlite` (upgrade path to Postgres via abstraction layer) |
| Sandbox | Docker via `dockerode` |
| Reverse proxy | Caddy |
| PTY | `node-pty` |
| Package manager | pnpm (monorepo) |

---

## Architecture

### Core components

**Session Manager** — one `Session` per active conversation. Holds: message history, container reference, permission state, cost tracking, `AbortController`. Serialized to SQLite on every turn boundary.

**Agent Loop** — implemented as `async function*`, yields typed `Message` events, returns a `TerminalReason` discriminated union (`completed | aborted | max_turns | token_budget_exhausted | unrecoverable_error | permission_denied`). Uses `yield*` to delegate to sub-generators for context compression and error recovery.

**LLM Provider Adapter** — interface: `provider.stream({ messages, tools, signal }) → AsyncIterable<ModelEvent>`. The agent loop never imports Anthropic directly. v1 ships Anthropic only; an `OllamaProvider` stub is committed in v1 as a namespace placeholder.

**Tool Registry & Dispatcher** — tools register via `registerTool(tool)`. Dispatcher partitions a batch of tool calls by concurrency-safety and executes them via RPC to the sandbox container.

**Sandbox Orchestrator** — manages Docker via `dockerode`. Maintains a warm container pool (target: new-session latency < 2s), enforces resource limits (default: 2 CPU, 2 GB RAM, 5 GB disk), snapshots `/workspace` on demand, hibernates idle containers after 10 min.

**Sandbox RPC Agent** — a small Node.js/Go binary baked into the sandbox image. Exposes a WebSocket server on a loopback port. Accepts tool-call RPCs and executes them inside the container. The Sgent backend never does filesystem I/O on the host directly — all sandbox I/O goes through this RPC.

**Reverse Proxy (Caddy)** — handles TLS termination, preview URL routing (one host per preview: `<session>-<port>.preview.localhost`), and static frontend assets.

### Data flow (one user turn)

1. Browser POSTs `/api/sessions/:id/messages`
2. Session Manager appends message, invokes agent loop
3. Agent assembles messages + system prompt + tool definitions → calls LLM provider
4. Provider streams `ModelEvent`s → forwarded to browser via WebSocket
5. On `tool_use` completion → 10-step pipeline → RPC to Sandbox RPC Agent → result appended as `tool_result`
6. Loop repeats until no more tool calls; session persisted; UI stops streaming indicator

### WebSocket auth

Session httpOnly cookie sent automatically on WS upgrade handshake — no client-side token management.

---

## Tool Interface

Every tool must implement:

```typescript
interface Tool {
  name: string
  description: string
  inputSchema: ZodSchema          // doubles as JSON Schema for the API
  call(input, context): Promise<ToolResult<T>>
  isConcurrencySafe(input): boolean  // default: false (fail-closed)
  isReadOnly(input): boolean         // default: false (fail-closed)
  checkPermissions(input, context): 'allow' | 'deny' | 'ask' | 'passthrough'
}
```

Tool execution pipeline (in order): lookup → abort check → Zod validation → semantic validation → PreToolUse hooks → permission resolution → execute → result budgeting → PostToolUse hooks → error classification.

Tool results are size-budgeted per-tool and per-conversation. Oversized results are written to disk and replaced with a preview + file reference.

### v1 tool catalog

`read_file`, `write_file`, `edit_file` (with staleness check via `readFileState` LRU), `list_dir`, `search_text` (ripgrep), `run_command`, `start_dev_server`, `web_fetch`, `deploy`, `abort_process`.

---

## Permission System

Modes: `default` (interactive), `acceptEdits` (auto-approve edits), `plan` (read-only), `bypassPermissions` (dev/testing only).

Resolution chain: hook decision → allow/deny rule match → tool's `checkPermissions()` → mode default → interactive prompt.

Rules support content-pattern matching: `run_command(git *)`, `edit_file(/src/**)`.

Interactive prompts offer: Allow once / Allow for session / Allow always / Deny.

---

## Agent Loop: Key Constraints

- **Default model:** `claude-sonnet-4-6`. Opus 4.7 is opt-in via settings. Haiku is never the default (retry loops on coding tasks erase its per-token savings).
- **Prompt caching is required from v1**, not deferred. The Anthropic adapter must use `cache_control` markers on the system prompt and the tool definitions block on every call. This is the largest cost lever in the system.
- **`maxTurns` default: 50.** Token budget default: user-configurable, 500k/turn.
- **Context compression:** when estimated input tokens approach the context window minus 13,000 tokens, summarize older messages. Circuit breaker: 3 consecutive compression failures → abort.
- **Orphaned tool-use safety:** any abort or crash during a tool call must inject a synthetic `tool_result` error message so the next API call is always sent a valid message history.

---

## Database Schema (SQLite)

Tables: `projects`, `sessions`, `messages`, `permission_rules`, `settings`.

`messages.content` stores API-shaped content blocks as JSON. `sessions.state` stores permission mode and cost counters as JSON. `settings` is a simple key/value store.

---

## Sandbox Security Constraints

Containers run as non-root, with dropped Linux capabilities, no host path mounts, and no host network access by default (explicit allow-list to override). Containers are disposable — killed on session end. Only `/workspace` data is persisted (via snapshot to a volume owned by the Sgent backend).

---

## Development Milestones

- **v0.1** — Agent loop + streaming from Anthropic + fake in-memory FS tools (no UI)
- **v0.2** — Real Docker sandbox + Sandbox RPC agent + `run_command` + `edit_file` staleness
- **v0.3** — React frontend: chat, file tree, Monaco, xterm + WebSocket events + permission system
- **v0.4** — Caddy preview URLs + deploy tool (Cloudflare Pages) + context compression + circuit breakers
- **v1.0** — Docker Compose, docs, public release

---

## Key Locked Decisions (do not re-litigate)

- **API key storage (v1):** env var only (`ANTHROPIC_API_KEY` in `.env`). No UI paste field, no SQLite storage.
- **Preview routing:** subdomain per preview — `http://<session>-<port>.preview.localhost:8080/` (changed from path-based on 2026-12-01: `/preview/<session>/<port>/` can't serve frameworks with root-relative assets such as Next.js `/_next/*`). Set by `SGENT_PREVIEW_BASE_URL`; hosted installs need wildcard DNS. Caddy routes also still match the legacy path, so old links keep working. Previews run on their own origin, isolated from sgent's cookies and storage.
- **Caddy in dev:** requires `caddy` on PATH (`brew install caddy` on macOS). Sgent spawns Caddy as a child process at startup; admin API on `127.0.0.1:2019`, HTTP listener on `:8080`. The backend stops its Caddy on SIGTERM/SIGINT and, at boot, stops leftover sgent Caddy instances (Caddy uses SO_REUSEPORT, so orphans silently share the ports). Vite still proxies the legacy `/preview/*` → `:8080`. If Caddy is absent, the rest of the app runs fine and preview URLs are silently disabled. Override the binary with `SGENT_CADDY_BIN`; set `SGENT_CADDY_EXTERNAL=1` in Docker Compose to adopt a sidecar instance instead of spawning.
- **Sandbox base image:** `ghcr.io/[org]/sgent-sandbox:latest` — Ubuntu 24.04 + Node 22 + Python 3.12 + build tools + RPC agent. Target < 800 MB. Override via `SGENT_SANDBOX_IMAGE`.
- **Edit conflicts:** last-write-wins + toast notification to the user.
- **Sandbox hibernation:** auto-hibernate after 10 min idle; snapshot `/workspace`, kill container, restore on next message (target < 3s restore).
- **Auth (v1):** `SGENT_PASSWORD` env var for single-user password mode; `SGENT_AUTH=none` for local-only (default when bound to `localhost`).

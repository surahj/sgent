# Architecture

## Packages

| Package | What it is |
|---|---|
| `packages/core` | The agent: loop, LLM providers, tools, permission system, SQLite persistence, sandbox orchestration (Docker), preview URLs. No HTTP. |
| `packages/server` | Hono HTTP + WebSocket server: sessions API, auth, Caddy management, serving the built UI. |
| `packages/web` | React 19 + Vite UI: chat, file tree, Monaco editor, xterm.js terminal, preview pane (Zustand store). |
| `packages/sandbox-rpc` | The RPC agent baked into the sandbox image: a WebSocket server inside each container that executes tool calls and PTYs. |
| `packages/cli` | A terminal REPL over the same core (early milestones; not part of the hosted app). |

Images: `docker/sandbox` (Ubuntu 24.04, Node 22, Python 3.12, build tools,
wrangler, the RPC agent), `docker/server` (backend + built UI), `docker/egress`
(Squid).

## Two run modes

**`make dev`**: the backend runs on your machine (Node, `tsx --watch`), Vite
serves the UI, and the backend starts its own Caddy. Each sandbox publishes its
RPC port (7700) and port 3000 on `127.0.0.1`.

**Docker Compose**: the backend runs in a container and the same code switches
to *network mode* because `SGENT_SANDBOX_NETWORK` is set:

```
browser ──127.0.0.1:3000──▶ caddy ─┬─ localhost:3000                         → server-control:8787 (UI, /api, /ws)
                                    └─ <session>-<port>.preview.localhost:3000 → sgent-<session>:<port>

control network   server ⇄ caddy (app and Caddy admin API); sandboxes are not on it
sandbox network   internal (no route out): server, caddy, egress, sgent-* containers
egress network    the egress proxy's way to the internet

server ── /var/run/docker.sock ──▶ creates sgent-* containers on the sandbox network
sgent-* ── HTTP(S)_PROXY=http://egress:3128 ──▶ egress (Squid) ──▶ internet
```

Sandboxes publish no ports; they are reached by container name, so previews
work on any port.

## One turn

1. The browser sends `POST /api/sessions/:id/messages`.
2. The session manager stores the message and runs the agent loop for the
   session (one turn at a time per session).
3. The loop sends the history, the system prompt and the tool definitions to
   the LLM provider (Anthropic with prompt caching on the system prompt and
   tools; OpenAI-compatible; Ollama) and streams the reply.
4. Streamed events go to the browser over the session's WebSocket.
5. Each tool call goes through: lookup → abort check → input validation →
   permission resolution → execution → result size budgeting. Sandbox tools
   are sent to the session's RPC agent.
6. Tool results are added to the history and the loop continues until the
   model stops calling tools, the turn limit (50) or the token budget is hit,
   or the user stops it. The session is saved at every turn boundary.

A turn that ends during a tool call still gets a result for that call, so the
next request to the model is always valid. Long conversations are summarised
when they approach the context window.

## Tools

`read_file`, `write_file`, `edit_file` (refuses to overwrite a file that
changed since it was read), `list_dir`, `search_text` (ripgrep),
`run_command`, `start_dev_server`, `abort_process`, `web_fetch`, `deploy`
(Cloudflare Pages via wrangler).

## Permissions

Modes: `default` (*Ask first*: ask before edits and commands),
`acceptEdits` (*Auto-edit*, the default for new sessions: file edits allowed,
commands ask), `plan` (read-only), `bypassPermissions` (development only).
Reads and read-only commands (`ls`, `cat`, `grep`…) never ask. For each call
the first answer wins: a matching allow/deny rule (rules can match content, e.g.
`run_command(git *)`) → the tool's own check → the mode's default → asking the
user (*Allow once / for the session / always*, or *Deny*).

## Sandboxes

Lifecycle of a session's container:

- **Create**: on the session's first need for a sandbox. A pre-started warm
  container is discarded (it only keeps the image hot) and a container
  `sgent-<session>` is created on the session's volume `sgent-ws-<session>`
  (`/workspace`).
- **Connect**: the backend dials the RPC agent with the container's random
  token (`SGENT_RPC_TOKEN`); the agent refuses connections without it.
- **Sleep**: after 10 minutes idle the container is removed; the volume stays.
- **Wake**: the next visit or message creates a container on the same volume
  and restarts the session's dev servers.
- **Replace**: a container from an older image, made before RPC tokens, for
  another egress mode, or stopped (e.g. Docker restarted) is replaced the same
  way.
- **Delete**: deleting the session removes its container and volume.

Every container and volume carries a `sgent.instance` label, so a dev stack
and a Compose stack on one machine leave each other's sandboxes alone.

## Previews

`start_dev_server` starts the command in a PTY that outlives backend restarts.
Once the port is listening, the backend adds a Caddy route through the admin
API for `<session>-<port>.preview.<host>` (each preview is its own origin, so
frameworks with root-relative assets work) and the UI shows it. Requests for
an address with no route get a "No preview is running here" page; a route
whose server stopped gets "The dev server isn't responding". Routes are
restored after a backend restart, and re-applied if Caddy restarts.

## Persistence and replay

SQLite (`better-sqlite3`) holds projects, sessions (state, cost, permission
mode, dev servers), messages (API-shaped content blocks) and permission rules.
Every streamed event has an id; a page that reconnects gets the stored history
up to a known event id and then only the events after it, so nothing shows
twice.

## Further reading

- [Configuration](configuration.md)
- [Self-hosting](self-hosting.md)
- [Security](../SECURITY.md)

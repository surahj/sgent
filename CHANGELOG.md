# Changelog

## v1.0.0 — unreleased

- **Redesigned UI**: chat-first layout (sessions sidebar, chat, and a
  Preview / Code / Terminal workspace), a new dark theme with bundled fonts, a
  home screen that starts a session from one prompt, and a sidebar drawer on
  narrower windows.
- **Clear chat** (keeps the session's files, sandbox and previews) and a
  session menu with Rename, Clear chat and Delete, with confirmations.
- You can type your next message while the agent works; the permission mode
  picker explains each mode and updates immediately.
- **Docker Compose**: `make up` / `docker compose up` runs the whole stack
  (server with the built UI, Caddy, egress proxy) on one port, 3000, for the
  app and every preview. Release images will be published to GHCR.
- **Sandbox isolation**: sandboxes reach the internet only through an egress
  proxy (`filtered`, `strict` allow-list, or `open`), and can't reach the host,
  private networks, cloud metadata, the Sgent API, Caddy's admin API or other
  sandboxes. Every sandbox's RPC agent requires a per-container token.
- **Previews on any port** in Compose (sandboxes are reached by container
  name).
- **Faster, simpler sleep**: an idle session's container is removed and its
  files stay in its volume; waking takes about a second and restarts its dev
  servers. Sessions whose container disappeared (Docker restart, `make down`)
  are restored the same way.
- **Safer defaults**: refuses to start without a password when reachable from
  other machines; the sandbox image is pulled on first start.
- **OpenRouter and DeepSeek providers** (`LLM_PROVIDER=openrouter|deepseek`,
  each with its own key, model and URL variables, so several keys can sit in
  `.env` together). Long chats compress at the model's real context window
  (`SGENT_CONTEXT_WINDOW` to override); cache hits are counted for DeepSeek and
  OpenRouter.
- **Model API keys no longer enter sandboxes** (Anthropic and OpenAI keys
  used to be passed in, readable by any code the agent ran). Existing
  sandboxes that hold them are replaced on their next start; files are kept.
  Apps you build that call an AI API need their own key in the project.
- **`web_fetch` works** (the sandbox agent was missing its handler).
- A dev stack and a Compose stack on one machine no longer remove each other's
  sandboxes.
- `make prune-sandboxes` lists and removes workspace volumes left by deleted
  sessions.
- Docs: README, self-hosting, configuration, architecture, contributing,
  security.

### Fixed since 1.0.0-rc.1

- **Security: requests from other sites are refused.** The API and the
  WebSocket accepted requests from any origin, so a preview page, or any
  website open in the same browser, could drive Sgent (also through DNS
  rebinding). Only Sgent's own origin is accepted now.
- **Permission modes are enforced.** Commands, file edits and dev servers ran
  without asking in every mode, and Plan mode let writes through. Now
  *Ask first* asks before edits and commands, *Auto-edit* asks before
  commands, *Plan* refuses changes; read-only commands (`ls`, `cat`, `grep`…)
  run without asking in all of them. New sessions start in *Auto-edit*;
  existing sessions keep their mode.
- **A dev server that never opens its port is stopped**, instead of holding
  the port (with no preview) so the next attempt failed. It may take up to
  3 minutes while it keeps printing (e.g. `npx` downloading); 30 s of silence
  counts as a hang.
- **The preview pane no longer gets stuck** on "No preview is running here":
  the browser hears about a preview only once its route exists, and the
  waiting pages reload themselves once the app answers.
- **Dev servers that color their output are recognised**: the port printed by
  `http-server`, Vite and others is colored in the terminal, so it wasn't
  found and starting them timed out.
- **Chat no longer shows doubled text and tool cards** after the server
  restarts: the page opened a second connection and got every event twice.
- A permission prompt that expired, or was cut short by Stop, no longer stays
  on screen.

## v0.4 — 2026-12-01

- Live previews on their own subdomain (`<session>-<port>.preview.localhost`),
  served through Caddy, kept across backend restarts.
- `deploy` tool: Cloudflare Pages via wrangler, with a deploy card in the UI.
- New tools: `search_text`, `start_dev_server`, `web_fetch`, `abort_process`.
- OpenAI-compatible and Ollama providers.
- Context compression and circuit breakers for long sessions.
- Dev servers survive backend restarts; containers are reconnected.

## v0.3 — 2026-05-13

- Web UI: chat, file tree, Monaco editor, xterm.js terminal, session
  management.
- HTTP + WebSocket server with password sign-in, SQLite persistence.
- Permission system: modes, rules, interactive prompts.
- Warm container pool and idle hibernation.

## v0.2 — 2026-04-27

- Real Docker sandbox with an RPC agent inside; `run_command`; `edit_file`
  refuses stale edits.

## v0.1 — 2026-04-26

- Agent loop with Anthropic streaming, in-memory file tools and a terminal
  REPL.

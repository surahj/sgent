# Sgent

Sgent is an open-source AI coding agent you host yourself. Describe an app in
plain words; Sgent writes it inside an isolated Docker container, runs it, and
shows you a live preview — then deploys it if you ask.

It runs any language the container can (not only Node in the browser), works
with Anthropic, OpenAI, OpenRouter, DeepSeek and Ollama models, and starts with one
`docker compose up`.

![Sgent: sessions on the left, the chat with the agent's tool calls in the middle, the live preview on the right](docs/images/sgent-ui.png)

## Quick start

You need Docker (Docker Desktop on macOS, Docker Engine on Linux) and an API
key for a model provider.

```bash
git clone https://github.com/surahj/sgent.git
cd sgent
cp .env.example .env
```

Put your key in `.env` (`ANTHROPIC_API_KEY=...`; for other providers see
[configuration](docs/configuration.md#model-providers)), then build and start:

```bash
make build-sandbox
SGENT_SANDBOX_IMAGE=sgent-sandbox:local make up
```

Open <http://localhost:3000>, create a session and ask for something, e.g.
*"Build a Next.js landing page for a coffee shop."* The preview opens next to
the chat at `http://<session>-3000.preview.localhost:3000/`.

`make up` builds the server and proxy images from this checkout. Once release
images are published, `docker compose up -d` alone will pull them instead.

Stop it with `make down` (sessions and files are kept).

## What it does

- **Agent with real tools** — reads and edits files, runs commands, searches
  code, fetches URLs, starts dev servers and deploys, inside the session's
  sandbox. You approve risky actions (or allow them for the session).
- **One sandbox per session** — a Docker container with Node 22, Python 3.12
  and build tools. Idle sessions sleep after 10 minutes and wake in about a
  second with their files and dev servers back.
- **Live previews on any port** — every dev server gets its own URL; hot
  reload works.
- **Editor, terminal, file tree** — Monaco and xterm.js next to the chat.
- **Deploy** — static sites to Cloudflare Pages with the `deploy` tool.
- **Isolated by default** — sandboxes reach the internet only through a
  filtering proxy and can't reach your machine, your network or Sgent itself.
- **Your choice of model** — Anthropic (default, with prompt caching),
  OpenAI or any OpenAI-compatible API, OpenRouter, DeepSeek, or a local Ollama.

## Documentation

- [Self-hosting](docs/self-hosting.md) — requirements, upgrades, backups,
  running on a server with a domain, security and troubleshooting
- [Configuration](docs/configuration.md) — every setting
- [Architecture](docs/architecture.md) — how the pieces fit together
- [Contributing](CONTRIBUTING.md) — development setup and tests
- [Security](SECURITY.md) — threat model and reporting a vulnerability
- [Changelog](CHANGELOG.md)

## Developing Sgent

Needs Node 22, pnpm, Bun and Docker:

```bash
make setup   # install dependencies, create .env, build the sandbox image
make dev     # backend on :8787, UI on http://localhost:5173
make test
```

See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE)

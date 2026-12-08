# Contributing

## Setup

You need **Node 22** (see `.nvmrc`), **pnpm** (the version in `package.json`'s
`packageManager`), **Bun** (runs the unit tests) and **Docker**.

```bash
make setup   # pnpm install, create .env, build the sandbox image
```

Add a model API key to `.env` (see [configuration](docs/configuration.md)),
then:

```bash
make dev     # backend :8787 (tsx --watch), UI http://localhost:5173, Caddy :8080
make logs    # follow both logs
make stop
```

Ports already taken? Set `PORT`, `WEB_PORT` and `CADDY_HTTP_PORT` in `.env`.
Without `caddy` on your PATH the app runs with previews off
(`brew install caddy` on macOS).

To try the Docker Compose setup from your checkout:
`SGENT_SANDBOX_IMAGE=sgent-sandbox:local make up` (then `make down`). It uses
port 3000 and runs next to `make dev` without either touching the other's
sandboxes.

## Layout

See [docs/architecture.md](docs/architecture.md). In short: `packages/core`
(agent, tools, sandboxes), `packages/server` (HTTP/WebSocket), `packages/web`
(UI), `packages/sandbox-rpc` (agent inside each sandbox), `docker/*` (images),
`docker-compose.yml`.

After changing `packages/sandbox-rpc`, rebuild the image (`make build-sandbox`);
running sessions move to the new image on their next start.

## Tests

```bash
make typecheck
make test
```

- **Unit tests** run with Bun: `*.test.ts` in `__tests__` folders next to the
  code (`bun test` inside a package runs that package's tests).
- **Server integration tests** (`packages/server/src/**/*.integration.ts`) run
  under Node's test runner, because `better-sqlite3` doesn't load in Bun.
  `make test` runs both.
- **Docker-backed checks** (need Docker and the sandbox image):
  `pnpm --filter @sgent/core smoke:hibernate`, and for a running Compose stack
  `sh docker/egress/check.sh`.
- If `better-sqlite3` fails to load after switching Node versions:
  `make rebuild-native`.

Test new behaviour where it lives, including failure and edge cases, and check
a test fails without your change. For UI changes, try the flow in a browser.

## Code style

TypeScript strict mode (`exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`).
Match the surrounding code; comments explain why, not what. UI work follows
[DESIGN.md](DESIGN.md).

## Commits and pull requests

Short, imperative subject lines (`fix(preview): …`, `feat: …`); a few lines of
body on what changed and why. One change per pull request, with the tests
that cover it. Update the docs in `docs/` and `.env.example` when behaviour or
settings change.

## Security issues

Don't open a public issue — see [SECURITY.md](SECURITY.md).

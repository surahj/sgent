# Self-hosting

## Requirements

- **Docker**: Docker Desktop on macOS, or Docker Engine with the Compose
  plugin on Linux. Windows isn't supported.
- **Memory and disk**: about 1 GB for Sgent itself, plus up to 2 GB of memory
  per session that is actively running (sleeping sessions use none). Each
  session's files take what the project needs (a Next.js app with
  `node_modules` is about 300–400 MB). The sandbox image is about 1.5 GB.
- **A model API key** (or a local Ollama).

## Install

```bash
git clone https://github.com/surahj/sgent.git
cd sgent
cp .env.example .env        # then set ANTHROPIC_API_KEY (or another provider)
make build-sandbox
SGENT_SANDBOX_IMAGE=sgent-sandbox:local make up
```

Open <http://localhost:3000>. To keep using the local sandbox image, put
`SGENT_SANDBOX_IMAGE=sgent-sandbox:local` in `.env`.

What runs:

| Container | Role |
|---|---|
| `server` | The backend and the web UI. Starts one sandbox per session through the Docker socket. |
| `caddy` | Serves the app and every preview on port 3000. |
| `egress` | The only way sandboxes reach the internet. |
| `sgent-<session>` | One per active session (started by the server). |
| `sgent-warm-*` | Pre-started containers that make new sessions start faster. |

## Upgrade

```bash
git pull
make up
```

With published images, set `SGENT_VERSION` to the release tag in `.env` and
run `docker compose pull && docker compose up -d`. Sessions keep their files;
sandboxes made by the older version are replaced on their next start.

## Back up and restore

Everything lives in Docker volumes:

- `sgent_sgent-data` — the database (sessions, chat history, settings), the
  sign-in key and the install id.
- `sgent-ws-<session id>` — one per session: its `/workspace`.

Stop the stack first so the database isn't being written:

```bash
make down
mkdir -p backup
docker run --rm -v sgent_sgent-data:/v -v "$PWD/backup:/b" alpine tar czf /b/sgent-data.tgz -C /v .
for v in $(docker volume ls -q --filter name=sgent-ws-); do
  docker run --rm -v "$v:/v" -v "$PWD/backup:/b" alpine tar czf "/b/$v.tgz" -C /v .
done
```

Restore by creating the volumes and unpacking into them:

```bash
docker volume create sgent_sgent-data
docker run --rm -v sgent_sgent-data:/v -v "$PWD/backup:/b" alpine tar xzf /b/sgent-data.tgz -C /v
for f in backup/sgent-ws-*.tgz; do
  v=$(basename "$f" .tgz); docker volume create "$v" >/dev/null
  docker run --rm -v "$v:/v" -v "$PWD/backup:/b" alpine tar xzf "/b/$v.tgz" -C /v
done
```

## Running on a server

Sgent is single-user. On a server reachable by others:

1. **Set a password**: `SGENT_PASSWORD=...` in `.env`. Sgent refuses to start
   without one when it's reachable from other machines (or set
   `SGENT_AUTH=none` deliberately).
2. **Choose the address**: `SGENT_PUBLIC_URL=https://sgent.example.com`.
3. **Previews need wildcard DNS.** Every preview has its own host name,
   `<session>-<port>.preview.<host>`. Point `sgent.example.com` and
   `*.preview.sgent.example.com` at the server (or set
   `SGENT_PREVIEW_BASE_URL=https://preview.example.com` and point
   `*.preview.example.com` there).
4. **TLS**: put a reverse proxy that terminates TLS for both names in front of
   port 3000 (e.g. Caddy or nginx with a wildcard certificate). Keep
   `SGENT_BIND=127.0.0.1` so only that proxy reaches Sgent. With
   `SGENT_PUBLIC_URL=https://…` the session cookie is marked `Secure`.
5. Publishing directly instead (`SGENT_BIND=0.0.0.0`) works over plain HTTP
   only.

## Security

- **The server controls Docker.** It has the Docker socket, which is
  equivalent to root on the host. Anyone who can sign in to Sgent can run code
  in sandboxes; keep it single-user and password-protected.
- **Sandboxes** run as a non-root user without extra capabilities, limited to
  2 CPUs and 2 GB of memory, and without access to host files.
- **Network** (Compose): sandboxes are on an internal network and reach the
  internet only through the egress proxy. They can't reach the host, private
  networks, cloud metadata addresses, the Sgent API, Caddy's admin API or
  another session's sandbox. Modes (`SGENT_EGRESS_MODE`):
  - `filtered` (default): any public address.
  - `strict`: only the domains in `docker/egress/allowlist.txt` (npm, PyPI,
    GitHub, Cloudflare). Use your own list with
    `SGENT_EGRESS_ALLOWLIST=./my-allowlist.txt`.
  - `open`: direct, unfiltered access, including your local network.

  Check the isolation of a running stack with
  `sh docker/egress/check.sh [mode]`.
- **`make dev` is not isolated**: its sandboxes use Docker's default network.
- **Secrets in sandboxes**: model API keys stay on the server and never reach
  a sandbox. The Cloudflare credentials are passed in (the `deploy` tool runs
  there), so code the agent runs can read them: use an API token limited to
  Cloudflare Pages that you can revoke. An app the agent builds that calls an
  AI API needs its own key in the project's `.env` — give it a separate key
  with a spending limit.

See [SECURITY.md](../SECURITY.md) for the threat model.

## Housekeeping

- **Sleeping sessions**: after 10 minutes idle a session's container is
  removed and its files stay in its volume; opening it starts a new container
  in about a second and restarts its dev servers. Change the timer with
  `SGENT_HIBERNATE_IDLE_MS`.
- **Leftover volumes**: deleting a session deletes its volume. Volumes left
  by sessions removed some other way are listed by `make prune-sandboxes` and
  removed with `make prune-sandboxes CONFIRM=1`.
- **Logs**: `make compose-logs`, or `docker compose logs egress` for every
  request sandboxes made to the internet.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| `make up` says the port is in use | Another program has port 3000. Set `SGENT_HTTP_PORT=3100` in `.env`. |
| Server exits: "Could not pull the sandbox image" | The image isn't available. Build it (`make build-sandbox`) and set `SGENT_SANDBOX_IMAGE=sgent-sandbox:local`. |
| Server exits: "makes Sgent reachable from other machines, and no password is set" | Set `SGENT_PASSWORD`, or `SGENT_AUTH=none` if that's intended. |
| Server exits: "Docker has no network with that name" | `SGENT_SANDBOX_NETWORK` is set outside Compose. Remove it from `.env`. |
| Preview shows "No preview is running here" | No dev server is registered on that port yet. Reload once the agent has started it, or ask the agent to start it. |
| Preview shows "The dev server isn't responding" | The dev server stopped or is still starting. Reload, or ask the agent to restart it. |
| Sandbox can't install packages | Check `docker compose logs egress`. In `strict` mode the domain must be on the allow-list. |
| Linux: server can't reach Docker (`EACCES /var/run/docker.sock`) | Set `DOCKER_GID` to the socket's group: `getent group docker \| cut -d: -f3`. |
| Using Ollama on your machine from Compose | Set `OLLAMA_BASE_URL=http://host.docker.internal:11434/v1`. |

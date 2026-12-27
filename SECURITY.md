# Security

## Reporting a vulnerability

Please report it privately through GitHub: open the repository's **Security**
tab and choose **Report a vulnerability**. Don't open a public issue. Include
what you found, how to reproduce it and the version (`SGENT_VERSION` or
commit).

## Threat model

Sgent runs code written by a language model, in response to prompts, on your
machine. It is designed as a **single-user** tool.

**Trusted**: the person signed in to Sgent, the host, and Docker.

**Untrusted**: everything that runs inside a sandbox — the agent's commands,
the projects it builds and their dependencies — and whatever that code reads
from the internet.

What Sgent protects (Docker Compose):

- **Sandboxes are separated from the host**: one container per session, run
  as a non-root user with `no-new-privileges`, 2 CPU / 2 GB limits, and no
  host files mounted (only the session's own volume).
- **Network**: sandboxes are on an internal Docker network. Their only way
  out is the egress proxy, which refuses the host, private networks
  (10/8, 172.16/12, 192.168/16, 100.64/10, IPv6 ULA and link-local), cloud
  metadata (169.254.169.254) and tunnels to ports other than 443.
  `SGENT_EGRESS_MODE=strict` limits destinations to an allow-list.
- **Control plane**: the Sgent API and Caddy's admin API listen on a network
  sandboxes aren't on, and Caddy refuses app requests from the sandbox
  network.
- **Sandbox RPC**: each sandbox's RPC agent requires a random per-container
  token, so neither another sandbox nor another local process can drive it.
  Processes the agent runs don't inherit the token.
- **Access**: a password (`SGENT_PASSWORD`) protects the UI and API. Sgent
  refuses to start without one when it's reachable from other machines.
- **Other sites can't drive Sgent**: the API and WebSocket refuse requests
  whose `Origin` isn't Sgent's own (`SGENT_PUBLIC_URL`, or the host the
  request came to). Previews, which run untrusted code, have origins of their
  own and are refused too. Without a password only localhost origins are
  accepted, which also stops DNS rebinding.

Known limits:

- **The server holds the Docker socket**, which is equivalent to root on the
  host. Whoever can sign in to Sgent can run arbitrary code in sandboxes;
  whoever compromises the server process controls the host.
- **Cloudflare credentials are visible in sandboxes**: the `deploy` tool runs
  in the sandbox, so `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` are
  passed in and any code the agent runs can read them. Use a token limited to
  Cloudflare Pages that you can revoke. Model API keys are never passed in;
  sandboxes created by earlier versions with keys in them are replaced on
  their next start (files kept).
- **`SGENT_EGRESS_MODE=open`** gives sandboxes direct, unfiltered network
  access, including to your local network.
- **`make dev` is not isolated**: its sandboxes are on Docker's default
  network and can reach the host and your network (the RPC token still
  applies).
- **Previews are public to anyone who can reach the preview host names**: they
  are not behind the Sgent password. Each preview has its own origin, isolated
  from Sgent's cookies.
- The RPC channel between the backend and sandboxes isn't encrypted; it stays
  on loopback or an internal Docker network.

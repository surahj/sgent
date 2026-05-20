// Caddy admin API config templates. Sgent talks to Caddy's JSON config API
// (https://caddyserver.com/docs/api) rather than rewriting a Caddyfile on
// disk, because hot-reloading routes by ID is dramatically simpler than
// parsing-and-rewriting Caddyfile text.

export const CADDY_ADMIN_PORT = 2019
export const CADDY_HTTP_PORT = 8080
export const CADDY_SERVER_NAME = 'sgent_previews'

/**
 * Base Caddy config: one HTTP server on CADDY_HTTP_PORT with no routes yet.
 * Routes get appended/removed via the admin API as sessions emit
 * preview:available / preview:unavailable events.
 *
 * Admin endpoint is bound to 127.0.0.1 — never expose this to the internet,
 * it's effectively a remote-control API for the whole server.
 */
export function baseConfig(): Record<string, unknown> {
  return {
    admin: {
      listen: `127.0.0.1:${CADDY_ADMIN_PORT}`,
    },
    apps: {
      http: {
        servers: {
          [CADDY_SERVER_NAME]: {
            listen: [`:${CADDY_HTTP_PORT}`],
            routes: [],
          },
        },
      },
    },
  }
}

export interface PreviewRouteInput {
  sessionId: string
  // Port the dev server bound to INSIDE the container. Used in the route
  // path the iframe loads (so the user sees /preview/<sid>/3000/).
  port: number
  // Hostname Caddy actually dials. On macOS this is `127.0.0.1` (the host
  // port mapping); on Linux it may be the container bridge IP.
  upstreamHost: string
  // Optional override of the port Caddy dials. When using Docker-published
  // host ports, this differs from `port` (host:random → container:3000).
  // Defaults to `port` when not supplied.
  upstreamPort?: number
}

/**
 * Build a Caddy route entry for `/preview/<sessionId>/<port>/*`.
 *
 *   /preview/abc/3000/static/x.js  →  http://<upstreamHost>:<upstreamPort or port>/static/x.js
 *
 * The `@id` field is how we DELETE the route later — admin API exposes
 * `/id/<id>` to address any object by its @id.
 */
export function previewRoute(input: PreviewRouteInput): Record<string, unknown> {
  const { sessionId, port, upstreamHost } = input
  const dialPort = input.upstreamPort ?? port
  const prefix = `/preview/${sessionId}/${port}`
  return {
    '@id': routeId(sessionId, port),
    match: [{ path: [`${prefix}/*`, prefix] }],
    handle: [
      // Strip the /preview/<sid>/<port> prefix so the upstream sees the URI
      // it expects (root-relative paths like `/static/x.js`).
      {
        handler: 'rewrite',
        strip_path_prefix: prefix,
      },
      {
        handler: 'reverse_proxy',
        upstreams: [{ dial: `${upstreamHost}:${dialPort}` }],
        // Required by some dev servers (Next.js, Vite) that proxy WS
        // upgrades to the same port.
        headers: {
          request: {
            set: {
              Host: [`${upstreamHost}:${dialPort}`],
              'X-Forwarded-Host': ['{http.request.host}'],
            },
          },
          response: {
            // Allow the iframe to be loaded from any origin — dev servers
            // sometimes set restrictive defaults.
            delete: ['X-Frame-Options', 'Content-Security-Policy'],
          },
        },
      },
    ],
  }
}

export function routeId(sessionId: string, port: number): string {
  return `sgent_preview__${sessionId}__${port}`
}

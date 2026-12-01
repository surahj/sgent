// Caddy admin API config templates. Sgent talks to Caddy's JSON config API
// (https://caddyserver.com/docs/api) rather than rewriting a Caddyfile on
// disk, because hot-reloading routes by ID is dramatically simpler than
// parsing-and-rewriting Caddyfile text.

import { previewHostname } from '@sgent/core'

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
            // Preview routes match on hostnames, which would otherwise make
            // Caddy provision certificates and serve TLS on this plain-HTTP port.
            automatic_https: { disable: true },
          },
        },
      },
    },
  }
}

export interface PreviewRouteInput {
  sessionId: string
  // Port the dev server bound to INSIDE the container. Part of the preview's
  // hostname (<sid>-3000.preview.localhost) and legacy path.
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
 * Build the Caddy route for one preview. Matches the preview's own hostname
 *
 *   <sid>-3000.preview.localhost/_next/x.js  →  http://<upstreamHost>:<dialPort>/_next/x.js
 *
 * and, as a fallback for links created before subdomain routing, the legacy
 * path prefix (stripped before proxying):
 *
 *   /preview/<sid>/3000/static/x.js  →  http://<upstreamHost>:<dialPort>/static/x.js
 *
 * Matcher sets in `match` are ORed. The `@id` field is how we DELETE the route
 * later — the admin API addresses any object at `/id/<id>`.
 */
export function previewRoute(input: PreviewRouteInput): Record<string, unknown> {
  const { sessionId, port, upstreamHost } = input
  const dialPort = input.upstreamPort ?? port
  const prefix = `/preview/${sessionId}/${port}`
  return {
    '@id': routeId(sessionId, port),
    match: [{ host: [previewHostname(sessionId, port)] }, { path: [`${prefix}/*`, prefix] }],
    handle: [
      // No-op for subdomain requests; for legacy path requests, strip the
      // prefix so the upstream sees the URI it expects.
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

// Caddy admin API config templates. Sgent talks to Caddy's JSON config API
// (https://caddyserver.com/docs/api) rather than rewriting a Caddyfile on
// disk, because hot-reloading routes by ID is dramatically simpler than
// parsing-and-rewriting Caddyfile text.

import { previewHostname, publicUrlFromEnv } from '@sgent/core'

/**
 * Caddy admin endpoint. `CADDY_ADMIN_URL` (documented in .env.example; e.g. a
 * Compose sidecar at http://caddy:2019) overrides http://127.0.0.1:2019.
 * `url` is what the backend calls; `listen` is what Caddy binds, from
 * `CADDY_ADMIN_LISTEN` when set (a sidecar binds its own interfaces, e.g.
 * 0.0.0.0:2019, not the name the backend dials). `origin` goes in every
 * admin request's Origin header: Caddy 2.11 only accepts its listen address.
 */
export function adminFromEnv(raw: string | undefined, listenRaw?: string): { url: string; listen: string; origin: string } {
  let u: URL
  try {
    u = new URL(raw?.trim() || 'http://127.0.0.1:2019')
  } catch {
    u = new URL('http://127.0.0.1:2019')
  }
  // Keep the admin API on loopback for the default host name.
  const host = u.hostname === 'localhost' ? '127.0.0.1' : u.hostname
  const dial = `${host}:${u.port || '2019'}`
  const listen = listenRaw?.trim() || dial
  return { listen, url: `http://${dial}`, origin: `http://${listen}` }
}

export const CADDY_ADMIN = adminFromEnv(process.env['CADDY_ADMIN_URL'], process.env['CADDY_ADMIN_LISTEN'])
export const CADDY_ADMIN_PORT = Number(CADDY_ADMIN.listen.slice(CADDY_ADMIN.listen.lastIndexOf(':') + 1))
/** Preview listener port. `CADDY_HTTP_PORT` (documented in .env.example) overrides 8080. */
export const CADDY_HTTP_PORT = httpPortFromEnv(process.env['CADDY_HTTP_PORT'])
export const CADDY_SERVER_NAME = 'sgent_previews'
export const FALLBACK_ROUTE_ID = 'sgent_fallback'
export const APP_ROUTE_ID = 'sgent_app'

export function httpPortFromEnv(raw: string | undefined): number {
  const n = raw === undefined || raw.trim() === '' ? NaN : Number(raw)
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : 8080
}

/** Marks Sgent's own waiting pages, so their retry script can tell them from the app's. */
export const WAITING_HEADER = 'X-Sgent-Preview'

/**
 * Checks every 2 s (for up to 10 min) whether the app answers yet, and
 * reloads once it does: a pane that loaded before the route or the dev server
 * was ready recovers on its own. No braces: Caddy reads `{…}` in a body as a
 * placeholder.
 */
const RETRY_SCRIPT = '<script>'
  + 'let n=0;const t=setInterval(()=>++n>300?clearInterval(t):'
  + "fetch(location.href,Object.fromEntries([['cache','no-store']]))"
  + `.then(r=>r.headers.get('${WAITING_HEADER}')!=='waiting'&&(clearInterval(t),location.reload()))`
  + '.catch(()=>0),2000)'
  + '</script>'

function page(title: string, body: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title>`
    + '<style>body{font:15px/1.5 system-ui,sans-serif;color:#ddd;background:#111;display:grid;place-items:center;min-height:90vh;margin:0}'
    + 'main{max-width:30em;padding:2em;text-align:center}h1{font-size:1.1em;color:#fff}</style></head>'
    + `<body><main><h1>${title}</h1><p>${body}</p></main>${RETRY_SCRIPT}</body></html>`
}

const HTML = {
  'Content-Type': ['text/html; charset=utf-8'],
  'Cache-Control': ['no-store'],
  [WAITING_HEADER]: ['waiting'],
}

/**
 * Last route: a preview address with no live route. Without it Caddy answers
 * an empty 200, which the preview pane shows as a blank page.
 */
export function fallbackRoute(): Record<string, unknown> {
  return {
    '@id': FALLBACK_ROUTE_ID,
    handle: [{
      handler: 'static_response',
      status_code: 404,
      headers: HTML,
      body: page('No preview is running here', 'This session has no dev server running on this port. This page reloads when one starts; or ask the agent to start the dev server again.'),
    }],
  }
}

/** Error page, mostly for a route whose dev server stopped answering (502). */
export function errorRoute(): Record<string, unknown> {
  return {
    handle: [{
      handler: 'static_response',
      status_code: '{http.error.status_code}',
      headers: HTML,
      body: page(
        'The dev server isn’t responding',
        'It may have stopped, or still be starting. This page reloads when it answers; or ask the agent to restart it. (Error {http.error.status_code})',
      ),
    }],
  }
}

/**
 * The app itself behind Caddy (Compose): requests for the public host go to
 * the backend, which serves the UI, /api and /ws (Caddy proxies WebSocket
 * upgrades as is). Set by `SGENT_APP_UPSTREAM` (e.g. `server:8787`); the host
 * comes from `SGENT_PUBLIC_URL` (default localhost). Unset in `make dev`,
 * where Vite serves the UI.
 */
export function appRoute(env: NodeJS.ProcessEnv = process.env, denyRanges: string[] = []): Record<string, unknown> | null {
  const upstream = env['SGENT_APP_UPSTREAM']?.trim()
  if (!upstream) return null
  const host = publicUrlFromEnv(env)?.hostname ?? 'localhost'
  // localhost and 127.0.0.1 are the same machine; accept both.
  const hosts = host === 'localhost' ? ['localhost', '127.0.0.1'] : [host]
  return {
    '@id': APP_ROUTE_ID,
    // Caddy also sits on the sandbox network (to reach previews). Requests
    // from there must not get the app: sandbox code could otherwise call the
    // Sgent API with `Host: localhost`. They fall through to the 404.
    match: [{ host: hosts, ...(denyRanges.length ? { not: [{ remote_ip: { ranges: denyRanges } }] } : {}) }],
    handle: [{ handler: 'reverse_proxy', upstreams: [{ dial: upstream }] }],
  }
}

/**
 * Base Caddy config: one HTTP server on CADDY_HTTP_PORT with the app route
 * (Compose only) and the 404 fallback. Routes get added/removed via the admin
 * API as sessions emit preview:available / preview:unavailable events.
 *
 * The admin endpoint is effectively a remote-control API for the whole
 * server: loopback in `make dev`; in Compose only reachable on Docker networks.
 */
export function baseConfig(env: NodeJS.ProcessEnv = process.env, appDenyRanges: string[] = []): Record<string, unknown> {
  const app = appRoute(env, appDenyRanges)
  return {
    admin: {
      listen: CADDY_ADMIN.listen,
    },
    apps: {
      http: {
        // Per-host request counters on the admin API's /metrics: the backend
        // never sees preview traffic, so it reads these to count it as
        // session activity. Preview hosts only match catch-all-style host
        // routes, so they must be observed explicitly (else labelled _other).
        metrics: { per_host: true, observe_catchall_hosts: true },
        servers: {
          [CADDY_SERVER_NAME]: {
            listen: [`:${CADDY_HTTP_PORT}`],
            // Preview routes are inserted at index 0, so these stay last:
            // previews first (their hosts are specific), then the app, then 404.
            routes: [...(app ? [app] : []), fallbackRoute()],
            errors: { routes: [errorRoute()] },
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
  // Host header the dev server sees. Defaults to `<upstreamHost>:<dialPort>`.
  // Set to a loopback address when dialling a container name: Vite and
  // others reject requests for hostnames they don't know.
  hostHeader?: string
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
              Host: [input.hostHeader ?? `${upstreamHost}:${dialPort}`],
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

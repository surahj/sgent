import { describe, expect, it } from 'bun:test'
import {
  baseConfig,
  CADDY_ADMIN_PORT,
  CADDY_HTTP_PORT,
  CADDY_SERVER_NAME,
  errorRoute,
  FALLBACK_ROUTE_ID,
  fallbackRoute,
  httpPortFromEnv,
  adminFromEnv,
  APP_ROUTE_ID,
  appRoute,
  previewRoute,
  routeId,
} from '../templates.js'

describe('httpPortFromEnv', () => {
  it('reads CADDY_HTTP_PORT and falls back to 8080 for missing or invalid values', () => {
    expect(httpPortFromEnv('9090')).toBe(9090)
    expect(httpPortFromEnv(undefined)).toBe(8080)
    expect(httpPortFromEnv('')).toBe(8080)
    expect(httpPortFromEnv('abc')).toBe(8080)
    expect(httpPortFromEnv('70000')).toBe(8080)
    expect(httpPortFromEnv('80.5')).toBe(8080)
  })
})

describe('adminFromEnv', () => {
  it('defaults to loopback 2019 and honours CADDY_ADMIN_URL', () => {
    const loop = { url: 'http://127.0.0.1:2019', listen: '127.0.0.1:2019', origin: 'http://127.0.0.1:2019' }
    expect(adminFromEnv(undefined)).toEqual(loop)
    expect(adminFromEnv('http://localhost:2020')).toEqual({ url: 'http://127.0.0.1:2020', listen: '127.0.0.1:2020', origin: 'http://127.0.0.1:2020' })
    expect(adminFromEnv('http://caddy:2019/')).toEqual({ url: 'http://caddy:2019', listen: 'caddy:2019', origin: 'http://caddy:2019' })
    expect(adminFromEnv('not a url')).toEqual(loop)
  })

  // v1.0 phase 29: Caddy 2.11 rejects an Origin other than its listen
  // address (403 for Origin http://caddy:2019 when bound to 0.0.0.0:2019).
  it('a sidecar keeps its own bind address, and the Origin header follows it', () => {
    expect(adminFromEnv('http://caddy:2019', '0.0.0.0:2019')).toEqual({ url: 'http://caddy:2019', listen: '0.0.0.0:2019', origin: 'http://0.0.0.0:2019' })
    expect(adminFromEnv(undefined, '  ')).toEqual({ url: 'http://127.0.0.1:2019', listen: '127.0.0.1:2019', origin: 'http://127.0.0.1:2019' })
  })
})

describe('routeId', () => {
  it('encodes session + port deterministically', () => {
    expect(routeId('abc', 3000)).toBe('sgent_preview__abc__3000')
    expect(routeId('abc', 3000)).toBe(routeId('abc', 3000))
  })

  it('different ports produce different ids', () => {
    expect(routeId('s', 3000)).not.toBe(routeId('s', 3001))
  })
})

describe('baseConfig', () => {
  it('binds admin to loopback only', () => {
    const cfg = baseConfig() as { admin: { listen: string } }
    expect(cfg.admin.listen).toBe(`127.0.0.1:${CADDY_ADMIN_PORT}`)
  })

  it('declares the sgent HTTP server with only the 404 fallback route', () => {
    const cfg = baseConfig() as {
      apps: { http: { servers: Record<string, { listen: string[]; routes: Array<Record<string, unknown>> }> } }
    }
    const server = cfg.apps.http.servers[CADDY_SERVER_NAME]
    expect(server).toBeDefined()
    expect(server.listen).toEqual([`:${CADDY_HTTP_PORT}`])
    // An unknown preview address used to get an empty 200 (a blank pane).
    expect(server.routes).toEqual([fallbackRoute()])
    expect(server.routes[0]!['@id']).toBe(FALLBACK_ROUTE_ID)
    expect(server.routes[0]!['match']).toBeUndefined() // matches everything
    const handler = (server.routes[0]!['handle'] as Array<Record<string, unknown>>)[0]!
    expect(handler['status_code']).toBe(404)
    expect(String(handler['body'])).toContain('No preview is running here')
  })

  it('serves an error page (not a blank 502) when a dev server stops answering', () => {
    const cfg = baseConfig() as {
      apps: { http: { servers: Record<string, { errors: { routes: unknown[] } }> } }
    }
    expect(cfg.apps.http.servers[CADDY_SERVER_NAME]!.errors.routes).toEqual([errorRoute()])
    const handler = (errorRoute()['handle'] as Array<Record<string, unknown>>)[0]!
    expect(handler['status_code']).toBe('{http.error.status_code}')
    expect(String(handler['body'])).toContain('isn’t responding')
  })

  it('exposes per-host request counters, including catch-all preview hosts', () => {
    const cfg = baseConfig() as { apps: { http: { metrics: Record<string, boolean> } } }
    expect(cfg.apps.http.metrics).toEqual({ per_host: true, observe_catchall_hosts: true })
  })

  it('disables automatic HTTPS so host-matched routes stay plain HTTP', () => {
    const cfg = baseConfig() as {
      apps: { http: { servers: Record<string, { automatic_https?: { disable?: boolean } }> } }
    }
    expect(cfg.apps.http.servers[CADDY_SERVER_NAME]?.automatic_https?.disable).toBe(true)
  })
})

describe('previewRoute', () => {
  it("matches the preview's own hostname", () => {
    const r = previewRoute({ sessionId: 's1', port: 3000, upstreamHost: 'x' }) as {
      match: Array<{ host?: string[] }>
    }
    expect(r.match.some((m) => m.host?.includes('s1-3000.preview.localhost'))).toBe(true)
  })

  it('attaches an @id for delete-by-id lookups', () => {
    const r = previewRoute({ sessionId: 's1', port: 3000, upstreamHost: '172.17.0.2' }) as {
      '@id': string
    }
    expect(r['@id']).toBe('sgent_preview__s1__3000')
  })

  it('still matches the legacy path prefix (bare and prefix/*)', () => {
    const r = previewRoute({ sessionId: 's1', port: 3000, upstreamHost: 'x' }) as {
      match: Array<{ path?: string[] }>
    }
    const paths = r.match.flatMap((m) => m.path ?? [])
    expect(paths).toContain('/preview/s1/3000')
    expect(paths).toContain('/preview/s1/3000/*')
  })

  it('strips the /preview/<sid>/<port> prefix before proxying', () => {
    const r = previewRoute({ sessionId: 's1', port: 3000, upstreamHost: 'x' }) as {
      handle: Array<{ handler: string; strip_path_prefix?: string }>
    }
    const rewrite = r.handle.find((h) => h.handler === 'rewrite')
    expect(rewrite?.strip_path_prefix).toBe('/preview/s1/3000')
  })

  it('proxies to the supplied upstream host:port', () => {
    const r = previewRoute({ sessionId: 's1', port: 3000, upstreamHost: '172.17.0.2' }) as {
      handle: Array<{ handler: string; upstreams?: Array<{ dial: string }> }>
    }
    const proxy = r.handle.find((h) => h.handler === 'reverse_proxy')
    expect(proxy?.upstreams?.[0]?.dial).toBe('172.17.0.2:3000')
  })

  it('sends Host as the dialled address by default, or the given hostHeader', () => {
    type R = { handle: Array<{ handler: string; upstreams?: Array<{ dial: string }>; headers?: { request?: { set?: { Host?: string[] } } } }> }
    const proxy = (r: R) => r.handle.find((h) => h.handler === 'reverse_proxy')!
    const published = proxy(previewRoute({ sessionId: 's1', port: 3000, upstreamHost: '127.0.0.1', upstreamPort: 49002 }) as R)
    expect(published.upstreams?.[0]?.dial).toBe('127.0.0.1:49002')
    expect(published.headers?.request?.set?.Host).toEqual(['127.0.0.1:49002'])
    // Network mode: dial the container by name, but show the dev server a
    // loopback Host (Vite rejects unknown hostnames).
    const byName = proxy(previewRoute({ sessionId: 's1', port: 5173, upstreamHost: 'sgent-s1', hostHeader: '127.0.0.1:5173' }) as R)
    expect(byName.upstreams?.[0]?.dial).toBe('sgent-s1:5173')
    expect(byName.headers?.request?.set?.Host).toEqual(['127.0.0.1:5173'])
  })

  it('removes X-Frame-Options and Content-Security-Policy on responses', () => {
    const r = previewRoute({ sessionId: 's1', port: 3000, upstreamHost: 'x' }) as {
      handle: Array<{ handler: string; headers?: { response?: { delete?: string[] } } }>
    }
    const proxy = r.handle.find((h) => h.handler === 'reverse_proxy')
    const deletedHeaders = proxy?.headers?.response?.delete ?? []
    expect(deletedHeaders).toContain('X-Frame-Options')
    expect(deletedHeaders).toContain('Content-Security-Policy')
  })
})

describe('app route (Compose)', () => {
  type Routes = Array<Record<string, unknown>>
  const routesOf = (env: NodeJS.ProcessEnv): Routes =>
    (baseConfig(env) as { apps: { http: { servers: Record<string, { routes: Routes }> } } }).apps.http.servers[CADDY_SERVER_NAME]!.routes

  it('is absent without SGENT_APP_UPSTREAM (make dev: Vite serves the UI)', () => {
    expect(appRoute({})).toBeNull()
    expect(appRoute({ SGENT_APP_UPSTREAM: ' ' })).toBeNull()
    expect(routesOf({})).toEqual([fallbackRoute()])
  })

  it('proxies the public host to the backend, before the 404 fallback', () => {
    const routes = routesOf({ SGENT_APP_UPSTREAM: 'server:8787', SGENT_PUBLIC_URL: 'http://localhost:3000' })
    expect(routes.map((r) => r['@id'])).toEqual([APP_ROUTE_ID, FALLBACK_ROUTE_ID])
    expect(routes[0]).toEqual({
      '@id': APP_ROUTE_ID,
      match: [{ host: ['localhost', '127.0.0.1'] }],
      handle: [{ handler: 'reverse_proxy', upstreams: [{ dial: 'server:8787' }] }],
    })
  })

  it('matches only the configured host for a hosted install; localhost is the default', () => {
    expect(appRoute({ SGENT_APP_UPSTREAM: 'server:8787', SGENT_PUBLIC_URL: 'https://sgent.example.com' })!['match']).toEqual([{ host: ['sgent.example.com'] }])
    expect(appRoute({ SGENT_APP_UPSTREAM: 'server:8787' })!['match']).toEqual([{ host: ['localhost', '127.0.0.1'] }])
  })

  // v1.0 phase 30: Caddy is on the sandbox network too; its clients must not
  // reach the app (the Sgent API) with a spoofed Host header.
  it('refuses clients from the sandbox network ranges', () => {
    const route = appRoute({ SGENT_APP_UPSTREAM: 'server-control:8787' }, ['172.30.0.0/16', 'fd00:1::/64'])!
    expect(route['match']).toEqual([{ host: ['localhost', '127.0.0.1'], not: [{ remote_ip: { ranges: ['172.30.0.0/16', 'fd00:1::/64'] } }] }])
    const routes = (baseConfig({ SGENT_APP_UPSTREAM: 'server-control:8787' }, ['172.30.0.0/16']) as { apps: { http: { servers: Record<string, { routes: Array<Record<string, unknown>> }> } } }).apps.http.servers[CADDY_SERVER_NAME]!.routes
    expect(routes[0]!['match']).toEqual([{ host: ['localhost', '127.0.0.1'], not: [{ remote_ip: { ranges: ['172.30.0.0/16'] } }] }])
  })

  it('preview hosts never match the app route', () => {
    const preview = previewRoute({ sessionId: 's', port: 3000, upstreamHost: 'sgent-s' })
    const hosts = (appRoute({ SGENT_APP_UPSTREAM: 'server:8787' })!['match'] as Array<{ host: string[] }>)[0]!.host
    const previewHost = (preview['match'] as Array<{ host?: string[] }>)[0]!.host![0]!
    expect(hosts).not.toContain(previewHost)
  })
})

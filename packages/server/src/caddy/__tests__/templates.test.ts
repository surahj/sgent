import { describe, expect, it } from 'bun:test'
import {
  baseConfig,
  CADDY_ADMIN_PORT,
  CADDY_HTTP_PORT,
  CADDY_SERVER_NAME,
  previewRoute,
  routeId,
} from '../templates.js'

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

  it('declares the sgent HTTP server with no routes initially', () => {
    const cfg = baseConfig() as {
      apps: { http: { servers: Record<string, { listen: string[]; routes: unknown[] }> } }
    }
    const server = cfg.apps.http.servers[CADDY_SERVER_NAME]
    expect(server).toBeDefined()
    expect(server.listen).toEqual([`:${CADDY_HTTP_PORT}`])
    expect(server.routes).toEqual([])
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

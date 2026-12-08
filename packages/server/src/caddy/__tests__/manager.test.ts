import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { CaddyManager, stopOrphanedCaddy } from '../manager.js'

// ── Fetch mock helpers ────────────────────────────────────────────────────────

interface CapturedRequest {
  url: string
  method: string
  body: unknown
}

const originalFetch = globalThis.fetch
let captured: CapturedRequest[]
let nextResponse: (req: CapturedRequest) => Response

function installFetch(handler: (req: CapturedRequest) => Response): void {
  captured = []
  nextResponse = handler
  globalThis.fetch = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const url = typeof input === 'string' ? input : input.toString()
    const method = (init?.method ?? 'GET').toUpperCase()
    let body: unknown = undefined
    if (init?.body && typeof init.body === 'string') {
      try { body = JSON.parse(init.body) } catch { body = init.body }
    }
    const req: CapturedRequest = { url, method, body }
    captured.push(req)
    return nextResponse(req)
  }) as typeof fetch
}

function restoreFetch(): void {
  globalThis.fetch = originalFetch
}

function ok(body: unknown = ''): Response {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status: 200 })
}

function notFound(): Response {
  return new Response('', { status: 404 })
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('CaddyManager (externalCaddy mode)', () => {
  let mgr: CaddyManager

  beforeEach(() => {
    mgr = new CaddyManager({ externalCaddy: true })
  })

  afterEach(async () => {
    restoreFetch()
    await mgr.shutdown()
  })

  describe('boot', () => {
    it('reaches ready when admin API answers and POSTs the base config', async () => {
      installFetch((req) => {
        if (req.url.includes('/config/') && req.method === 'GET') return ok()
        if (req.url.endsWith('/load') && req.method === 'POST') return ok()
        return notFound()
      })
      const status = await mgr.boot()
      expect(status.kind).toBe('ready')
      // Two calls expected: readiness probe + base config POST.
      const loaded = captured.find((c) => c.url.endsWith('/load') && c.method === 'POST')
      expect(loaded).toBeDefined()
    })

    it('falls back to down when admin API is unreachable', async () => {
      installFetch(() => new Response('', { status: 500 }))
      const status = await mgr.boot()
      expect(status.kind).toBe('down')
      // Don't care which reason — just that we didn't claim ready.
    }, 15_000)

    it('boot is idempotent: parallel calls share the same promise', async () => {
      installFetch((req) => (req.method === 'GET' ? ok() : ok()))
      const [a, b] = await Promise.all([mgr.boot(), mgr.boot()])
      expect(a.kind).toBe('ready')
      expect(b.kind).toBe('ready')
    })
  })

  describe('route table', () => {
    beforeEach(async () => {
      installFetch((req) => {
        if (req.url.includes('/config/') && req.method === 'GET') return ok()
        if (req.url.endsWith('/load')) return ok()
        return notFound()
      })
      await mgr.boot()
    })

    it('addRoute deletes any prior entry then PUTs the new route at index 0', async () => {
      installFetch((req) => {
        if (req.method === 'DELETE') return notFound() // nothing there yet
        if (req.method === 'PUT' && req.url.endsWith('/routes/0')) return ok()
        return notFound()
      })
      const ok_ = await mgr.addRoute({ sessionId: 'sess1', port: 3000, upstreamHost: '127.0.0.1' })
      expect(ok_).toBe(true)
      const del = captured.find((c) => c.method === 'DELETE')
      const put = captured.find((c) => c.method === 'PUT')
      expect(del?.url).toContain('sgent_preview__sess1__3000')
      expect(put).toBeDefined()
      // Body must be the previewRoute payload — minimum check: @id matches.
      expect((put?.body as { '@id'?: string })?.['@id']).toBe('sgent_preview__sess1__3000')
    })

    it('returns false when Caddy is down', async () => {
      const downMgr = new CaddyManager({ externalCaddy: true })
      // Don't boot — status stays at default 'down'.
      const ok_ = await downMgr.addRoute({ sessionId: 's', port: 3000, upstreamHost: 'x' })
      expect(ok_).toBe(false)
    })

    it('removeRoute issues a DELETE by id', async () => {
      installFetch(() => ok())
      const ok_ = await mgr.removeRoute('sess1', 3000)
      expect(ok_).toBe(true)
      expect(captured[0]?.method).toBe('DELETE')
      expect(captured[0]?.url).toContain('sgent_preview__sess1__3000')
    })

    it('removeSession enumerates routes and deletes only matching session', async () => {
      const routes = [
        { '@id': 'sgent_preview__sessA__3000' },
        { '@id': 'sgent_preview__sessB__3001' },
        { '@id': 'sgent_preview__sessA__4000' },
        { '@id': 'unrelated_route' },
      ]
      installFetch((req) => {
        if (req.method === 'GET') return ok(routes)
        if (req.method === 'DELETE') return ok()
        return notFound()
      })
      const removed = await mgr.removeSession('sessA')
      expect(removed).toBe(2)
      const deletes = captured.filter((c) => c.method === 'DELETE')
      const deletedIds = deletes.map((c) => c.url.split('/id/')[1] ?? '')
      expect(deletedIds).toContain('sgent_preview__sessA__3000')
      expect(deletedIds).toContain('sgent_preview__sessA__4000')
      expect(deletedIds).not.toContain('sgent_preview__sessB__3001')
    })
  })

  // v1.0 phase 30: the Compose sidecar starts empty after a restart (no
  // --resume). The manager must put its config and routes back.
  describe('self-heal (sidecar restarted or late)', () => {
    const r1 = { sessionId: 's1', port: 3000, upstreamHost: 'sgent-s1' }
    const r2 = { sessionId: 's2', port: 5173, upstreamHost: 'sgent-s2' }
    const loads = () => captured.filter((c) => c.url.endsWith('/load'))
    const puts = () => captured.filter((c) => c.method === 'PUT').map((c) => (c.body as { '@id': string })['@id'])

    it('restores the base config and every wanted route when Caddy lost them', async () => {
      installFetch(() => ok())
      await mgr.boot()
      await mgr.addRoute(r1)
      await mgr.addRoute(r2)
      await mgr.removeRoute('s2', 5173) // removed: must not come back
      installFetch((req) => (req.url.endsWith('/id/sgent_fallback') ? notFound() : ok()))
      await mgr.heal()
      expect(loads().length).toBe(1)
      expect(puts()).toEqual(['sgent_preview__s1__3000'])
    })

    it('does nothing while Caddy still has the config', async () => {
      installFetch(() => ok())
      await mgr.boot()
      await mgr.addRoute(r1)
      installFetch(() => ok())
      await mgr.heal()
      expect(captured.map((c) => c.method)).toEqual(['GET'])
    })

    it('applies routes asked for while Caddy was unreachable once it answers', async () => {
      installFetch(() => { throw new Error('ECONNREFUSED') })
      await mgr.boot()
      expect(mgr.getStatus().kind).toBe('down')
      expect(await mgr.addRoute(r1)).toBe(false)
      installFetch((req) => (req.url.endsWith('/id/sgent_fallback') ? notFound() : ok()))
      await mgr.heal()
      expect(mgr.getStatus().kind).toBe('ready')
      expect(loads().length).toBe(1)
      expect(puts()).toEqual(['sgent_preview__s1__3000'])
    }, 15_000)

    it('removeSession forgets that session\'s routes', async () => {
      installFetch((req) => (req.url.endsWith('/routes') ? ok([]) : ok()))
      await mgr.boot()
      await mgr.addRoute(r1)
      await mgr.addRoute(r2)
      await mgr.removeSession('s1')
      installFetch((req) => (req.url.endsWith('/id/sgent_fallback') ? notFound() : ok()))
      await mgr.heal()
      expect(puts()).toEqual(['sgent_preview__s2__5173'])
    })

    it('marks Caddy down when it stops answering, and an unreachable check changes nothing else', async () => {
      installFetch(() => ok())
      await mgr.boot()
      installFetch(() => { throw new Error('ECONNREFUSED') })
      await mgr.heal()
      expect(mgr.getStatus().kind).toBe('down')
      expect(loads().length).toBe(0)
    })
  })

  describe('status accessor', () => {
    it('starts in down state', () => {
      const s = new CaddyManager({ externalCaddy: true }).getStatus()
      expect(s.kind).toBe('down')
    })
  })
})

describe('stopOrphanedCaddy', () => {
  afterEach(() => restoreFetch())

  const stopCalls = () => captured.filter((r) => r.method === 'POST' && r.url.endsWith('/stop'))

  it('stops every leftover sgent Caddy until the admin port goes quiet', async () => {
    let alive = 2
    installFetch((req) => {
      if (req.method === 'POST') {
        alive--
        return ok()
      }
      if (alive === 0) throw new TypeError('fetch failed') // connection refused
      return ok({ listen: [':8080'], routes: [] })
    })
    expect(await stopOrphanedCaddy()).toBe(2)
    expect(stopCalls()).toHaveLength(2)
  })

  it("leaves a Caddy alone when it doesn't carry sgent's server", async () => {
    installFetch(() => ok('null'))
    expect(await stopOrphanedCaddy()).toBe(0)
    expect(stopCalls()).toHaveLength(0)
  })

  it('is a no-op when nothing listens on the admin port', async () => {
    installFetch(() => {
      throw new TypeError('fetch failed')
    })
    expect(await stopOrphanedCaddy()).toBe(0)
  })
})

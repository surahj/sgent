import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createApp } from '../app.js'

// v1.0 phase 29: the server image serves the built UI itself (SGENT_WEB_DIST).

describe('serving the web app', () => {
  let dist: string
  const app = (webDist?: string) =>
    createApp({
      auth: { mode: { kind: 'none' }, isSecure: false },
      manager: {} as never,
      orchestrator: {} as never,
      fanout: {} as never,
      serverStartedAt: Date.now(),
      webDist,
    })

  beforeAll(() => {
    dist = mkdtempSync(join(tmpdir(), 'sgent-dist-'))
    mkdirSync(join(dist, 'assets'))
    writeFileSync(join(dist, 'index.html'), '<!doctype html><div id="root"></div>')
    writeFileSync(join(dist, 'assets', 'index-abc123.js'), 'console.log(1)')
    writeFileSync(join(dist, 'favicon.svg'), '<svg/>')
  })
  afterAll(() => rmSync(dist, { recursive: true, force: true }))

  it('serves index.html at / and hashed assets with long caching', async () => {
    const root = await app(dist).request('/')
    expect(root.status).toBe(200)
    expect(await root.text()).toContain('id="root"')
    expect(root.headers.get('cache-control')).toBe('no-cache')

    const js = await app(dist).request('/assets/index-abc123.js')
    expect(js.status).toBe(200)
    expect(js.headers.get('content-type')).toContain('javascript')
    expect(js.headers.get('cache-control')).toContain('immutable')
    expect((await app(dist).request('/favicon.svg')).status).toBe(200)
  })

  it('deep links fall back to index.html for the client router', async () => {
    for (const path of ['/sessions/ad0fe9d0-c430-4c92-aa5c-896d01be78bf', '/login', '/a/b/c']) {
      const res = await app(dist).request(path)
      expect(res.status).toBe(200)
      expect(await res.text()).toContain('id="root"')
      expect(res.headers.get('cache-control')).toBe('no-cache')
    }
  })

  it('/api routes win, and unknown /api and /ws paths are 404s, not the UI', async () => {
    const health = await app(dist).request('/api/health')
    expect(health.status).toBe(200)
    expect(((await health.json()) as { ok: boolean }).ok).toBe(true)
    for (const path of ['/api/nope', '/api', '/ws', '/ws/x']) {
      const res = await app(dist).request(path)
      expect(res.status).toBe(404)
      expect(await res.text()).not.toContain('id="root"')
    }
  })

  it('a missing file with an extension is a 404', async () => {
    expect((await app(dist).request('/assets/missing-1.js')).status).toBe(404)
    expect((await app(dist).request('/robots.txt')).status).toBe(404)
  })

  it('never serves files outside the dist folder', async () => {
    writeFileSync(join(dist, '..', 'sgent-secret.txt'), 'secret')
    try {
      for (const path of ['/../sgent-secret.txt', '/%2e%2e/sgent-secret.txt', '/assets/..%2f..%2fsgent-secret.txt']) {
        const res = await app(dist).request(path)
        expect(await res.text()).not.toContain('secret')
      }
    } finally {
      rmSync(join(dist, '..', 'sgent-secret.txt'), { force: true })
    }
  })

  it('only GET and HEAD; other methods are not answered with the UI', async () => {
    expect((await app(dist).request('/sessions/x', { method: 'POST' })).status).toBe(404)
    expect((await app(dist).request('/', { method: 'HEAD' })).status).toBe(200)
  })

  it('without SGENT_WEB_DIST nothing is served at / (make dev: Vite serves it)', async () => {
    expect((await app().request('/')).status).toBe(404)
    expect((await app().request('/api/health')).status).toBe(200)
  })
})

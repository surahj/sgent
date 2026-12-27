import { describe, expect, it } from 'bun:test'
import { createApp } from '../app.js'
import { isAllowedOrigin, type AuthDeps } from '../auth.js'

// v1.0 phase 34 (acceptance, bug A): previews are same-site with the app, and
// with no password there is no cookie at all, so a preview page or any other
// website could call the API or open /ws. Only Sgent's own pages may.

const none: AuthDeps = { mode: { kind: 'none' }, isSecure: false }
const password: AuthDeps = {
  mode: { kind: 'password', passwordHash: Buffer.alloc(32), secret: Buffer.alloc(32) },
  isSecure: false,
}
const PREVIEW = 'http://0821eb86-3c47-4037-97b4-06037ed44866-3000.preview.localhost:3000'

describe('isAllowedOrigin', () => {
  it('allows requests without an Origin (curl, scripts, the CLI)', () => {
    expect(isAllowedOrigin(none, undefined, 'localhost:3000')).toBe(true)
    expect(isAllowedOrigin(password, undefined, undefined)).toBe(true)
  })

  it("allows the app's own pages on local addresses", () => {
    expect(isAllowedOrigin(none, 'http://localhost:3000', 'localhost:3000')).toBe(true)
    expect(isAllowedOrigin(none, 'http://127.0.0.1:3000', '127.0.0.1:3000')).toBe(true)
    expect(isAllowedOrigin(none, 'http://[::1]:3000', '[::1]:3000')).toBe(true)
    expect(isAllowedOrigin(none, 'http://LOCALHOST:5174', 'localhost:5174')).toBe(true) // make dev: Vite keeps Host
  })

  it('refuses preview pages, in both auth modes', () => {
    for (const deps of [none, password]) {
      expect(isAllowedOrigin(deps, PREVIEW, 'localhost:3000')).toBe(false)
      expect(isAllowedOrigin(deps, 'http://x-3000.preview.localhost:8080', 'localhost:8788')).toBe(false)
    }
  })

  it('refuses other websites, opaque and non-http origins', () => {
    for (const deps of [none, password]) {
      expect(isAllowedOrigin(deps, 'https://evil.example', 'localhost:3000')).toBe(false)
      expect(isAllowedOrigin(deps, 'null', 'localhost:3000')).toBe(false)
      expect(isAllowedOrigin(deps, 'file://', 'localhost:3000')).toBe(false)
      expect(isAllowedOrigin(deps, 'chrome-extension://abc', 'localhost:3000')).toBe(false)
      expect(isAllowedOrigin(deps, 'not a url', 'localhost:3000')).toBe(false)
    }
  })

  it('refuses a different port on the same host', () => {
    expect(isAllowedOrigin(none, 'http://localhost:4000', 'localhost:3000')).toBe(false)
  })

  it('refuses when the request has no Host to compare with', () => {
    expect(isAllowedOrigin(none, 'http://localhost:3000', undefined)).toBe(false)
  })

  it('refuses DNS rebinding without a password (same host, but not local or public)', () => {
    expect(isAllowedOrigin(none, 'http://evil.example:3000', 'evil.example:3000')).toBe(false)
  })

  it('allows any host the page was served from when a password is set (LAN IP)', () => {
    expect(isAllowedOrigin(password, 'http://192.168.1.20:3000', '192.168.1.20:3000')).toBe(true)
  })

  it('allows the public URL, also behind a proxy that rewrites Host', () => {
    const deps = { ...none, publicOrigin: 'https://sgent.example.com' }
    expect(isAllowedOrigin(deps, 'https://sgent.example.com', 'server-control:8787')).toBe(true)
    expect(isAllowedOrigin(deps, 'https://sgent.example.com', 'sgent.example.com')).toBe(true)
    expect(isAllowedOrigin(deps, 'http://sgent.example.com', 'sgent.example.com')).toBe(true) // same host, public name
    expect(isAllowedOrigin(deps, 'https://abc-3000.preview.sgent.example.com', 'sgent.example.com')).toBe(false)
    expect(isAllowedOrigin(deps, 'https://sgent.example.com.evil.example', 'sgent.example.com')).toBe(false)
  })
})

describe('the API refuses foreign origins', () => {
  // manager etc. are empty: a request that got past the middleware would throw.
  const app = createApp({
    auth: none,
    manager: {} as never,
    orchestrator: {} as never,
    fanout: {} as never,
    serverStartedAt: Date.now(),
  })
  const call = (path: string, init: RequestInit & { origin?: string } = {}) =>
    app.request(`http://localhost:3000${path}`, {
      ...init,
      headers: { host: 'localhost:3000', ...(init.origin ? { origin: init.origin } : {}), ...(init.headers ?? {}) },
    })

  it('403 for a preview page creating a session, JSON or text/plain', async () => {
    for (const type of ['application/json', 'text/plain']) {
      const res = await call('/api/sessions', {
        method: 'POST', origin: PREVIEW, body: '{}', headers: { 'content-type': type },
      })
      expect(res.status).toBe(403)
      expect(await res.json()).toEqual({ error: 'forbidden origin' })
    }
  })

  it('403 for reads, deletes and login from another site', async () => {
    expect((await call('/api/sessions', { origin: 'https://evil.example' })).status).toBe(403)
    expect((await call('/api/sessions/abc', { method: 'DELETE', origin: PREVIEW })).status).toBe(403)
    expect((await call('/api/login', { method: 'POST', origin: PREVIEW, body: '{"password":"x"}' })).status).toBe(403)
  })

  it('lets the app itself and Origin-less clients through', async () => {
    expect((await call('/api/health', { origin: 'http://localhost:3000' })).status).toBe(200)
    expect((await call('/api/health')).status).toBe(200)
  })
})

// The WebSocket handshake is tested in ws/__tests__/origin.integration.ts:
// Bun's node:http doesn't emit 'upgrade'.

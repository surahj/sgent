// Runs under Node's test runner: Bun's node:http doesn't emit 'upgrade'.
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import { connect, type AddressInfo } from 'node:net'
import { after, before, describe, it } from 'node:test'
import type { AuthDeps } from '../../auth.js'
import { attachWsServer } from '../server.js'

// v1.0 phase 34 (acceptance, bug A): a WebSocket isn't bound by CORS, so
// without an Origin check any page (a preview, another site) could connect
// and drive the agent.

const PREVIEW = 'http://0821eb86-3c47-4037-97b4-06037ed44866-3000.preview.localhost:3000'

function serve(auth: AuthDeps): Promise<{ server: Server; port: number }> {
  const server = createServer()
  // Empty deps: a handshake that got past the checks would fail loudly.
  attachWsServer(server, { fanout: {} as never, manager: {} as never, orchestrator: {} as never, auth, serverStartedAt: 0 })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () =>
    resolve({ server, port: (server.address() as AddressInfo).port })))
}

/** Status code of a raw handshake. No `session` param: one that passes the
 *  origin and auth checks stops at 400 without touching the manager. */
function handshake(port: number, opts: { origin?: string; cookie?: string } = {}): Promise<number> {
  return new Promise((resolve, reject) => {
    const sock = connect(port, '127.0.0.1', () => {
      sock.write([
        'GET /ws HTTP/1.1',
        `Host: localhost:${port}`,
        'Connection: Upgrade',
        'Upgrade: websocket',
        'Sec-WebSocket-Version: 13',
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
        ...(opts.origin ? [`Origin: ${opts.origin}`] : []),
        ...(opts.cookie ? [`Cookie: ${opts.cookie}`] : []),
        '', '',
      ].join('\r\n'))
    })
    let buf = ''
    sock.on('data', (d) => {
      buf += d.toString()
      const m = /^HTTP\/1\.1 (\d{3})/.exec(buf)
      if (m) { resolve(Number(m[1])); sock.destroy() }
    })
    sock.on('error', reject)
    setTimeout(() => reject(new Error(`no answer; got ${JSON.stringify(buf)}`)), 3000).unref()
  })
}

describe('WebSocket origin check, no password', () => {
  let s: { server: Server; port: number }
  before(async () => { s = await serve({ mode: { kind: 'none' }, isSecure: false }) })
  after(() => new Promise<void>((r) => s.server.close(() => r())))

  it('403 for a preview page, another site and opaque origins', async () => {
    assert.equal(await handshake(s.port, { origin: PREVIEW }), 403)
    assert.equal(await handshake(s.port, { origin: 'https://evil.example' }), 403)
    assert.equal(await handshake(s.port, { origin: 'null' }), 403)
    assert.equal(await handshake(s.port, { origin: 'http://localhost:1' }), 403)
  })

  it('passes the app itself and Origin-less clients on to the next check', async () => {
    assert.equal(await handshake(s.port, { origin: `http://localhost:${s.port}` }), 400)
    assert.equal(await handshake(s.port), 400)
  })
})

describe('WebSocket origin check, password mode', () => {
  let s: { server: Server; port: number }
  before(async () => {
    s = await serve({
      mode: { kind: 'password', passwordHash: Buffer.alloc(32), secret: Buffer.alloc(32) },
      isSecure: false,
    })
  })
  after(() => new Promise<void>((r) => s.server.close(() => r())))

  it('refuses a preview page before looking at the cookie', async () => {
    assert.equal(await handshake(s.port, { origin: PREVIEW, cookie: 'sgent_session=anything' }), 403)
  })

  it('the app itself without a cookie still gets 401', async () => {
    assert.equal(await handshake(s.port, { origin: `http://localhost:${s.port}` }), 401)
  })
})

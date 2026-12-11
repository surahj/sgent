import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { bearerMatches, startServer, Workspace } from '@sgent/sandbox-rpc'
import { blockedReason, isPrivateAddress, makeWebFetchHandler } from '../../../../sandbox-rpc/src/handlers/web-fetch.js'
import { SandboxOrchestrator, hasProviderKey, rpcTokenOf } from '../orchestrator.js'
import { SandboxRpcClientImpl } from '../rpc-client.js'

// v1.0 phase 30: per-sandbox RPC tokens, egress settings per mode, and the
// sandbox-side web_fetch checks.

const SID = '33333333-2222-4333-8444-555555555555'
const REPO = join(import.meta.dir, '../../../../..')

describe('RPC agent token', () => {
  let dir: string
  let srv: ReturnType<typeof startServer>
  let port: number
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'sgent-rpc-'))
    srv = startServer({ workspace: new Workspace(dir), port: 0, host: '127.0.0.1', token: 'secret-token' })
    await new Promise<void>((r) => srv.wss.once('listening', () => r()))
    port = (srv.wss.address() as AddressInfo).port
  })
  afterAll(async () => {
    await srv.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('accepts the right token and serves calls', async () => {
    const c = await SandboxRpcClientImpl.connect('127.0.0.1', port, 2000, 'secret-token')
    expect(await c.call('list_dir', { path: '.' })).toMatchObject({ ok: true })
    c.close()
  })

  it('refuses a missing or wrong token before the socket opens', async () => {
    for (const token of [undefined, 'wrong-token!', 'secret-tokeN', 'secret-token-longer', '']) {
      const err = await SandboxRpcClientImpl.connect('127.0.0.1', port, 2000, token).then((c) => (c.close(), null), (e: Error) => e)
      // Node's ws: "Unexpected server response: 401"; Bun's WebSocket: "Expected 101 status code".
      expect(err?.message).toMatch(/401|Expected 101/)
    }
  })

  it('bearerMatches: exact Bearer match only', () => {
    expect(bearerMatches('Bearer abc', 'abc')).toBe(true)
    for (const h of [undefined, '', 'abc', 'bearer abc', 'Bearer  abc', 'Bearer abcd', 'Bearer ab', 'Basic abc']) {
      expect(bearerMatches(h, 'abc')).toBe(false)
    }
  })

  it('the entry point refuses to start without SGENT_RPC_TOKEN', () => {
    const r = spawnSync(process.execPath, [join(REPO, 'packages/sandbox-rpc/src/server.ts')], {
      env: { PATH: process.env['PATH'] ?? '', RPC_PORT: '0', WORKSPACE: dir },
      encoding: 'utf8',
      timeout: 10_000,
    })
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('SGENT_RPC_TOKEN is not set')
  })

  it('rpcTokenOf reads it from a container env', () => {
    expect(rpcTokenOf(['A=1', 'SGENT_RPC_TOKEN=xyz'])).toBe('xyz')
    expect(rpcTokenOf(['SGENT_RPC_TOKEN='])).toBeUndefined()
    expect(rpcTokenOf(undefined)).toBeUndefined()
    expect(rpcTokenOf(['XSGENT_RPC_TOKEN=a'])).toBeUndefined()
  })
})

// ── container env per mode ───────────────────────────────────────────────────

type Created = { name?: string; Env: string[]; Labels: Record<string, string>; HostConfig: { NetworkMode?: string } }

function fakeDocker() {
  const created: Created[] = []
  const log: string[] = []
  const docker = {
    createVolume: async () => {},
    getNetwork: (name: string) => ({
      inspect: async () => ({ Name: name }),
      connect: async (o: { Container: string }) => { log.push(`connect:${name}:${o.Container}`) },
    }),
    createContainer: async (o: Created) => {
      created.push(o)
      return {
        id: `c${created.length}`,
        start: async () => { log.push(`start:c${created.length}`) },
        // Stop the session start here: env and networks are what's under test.
        exec: async () => { throw new Error('stop here') },
        stop: async () => {},
        remove: async () => {},
      }
    },
  }
  return { docker, created, log }
}

const make = (o: ConstructorParameters<typeof SandboxOrchestrator>[0] = {}) => {
  const d = fakeDocker()
  const orch = new SandboxOrchestrator({ instanceId: 'me', docker: d.docker as never, ...o })
  return { orch, d }
}
const envOf = async (o: ConstructorParameters<typeof SandboxOrchestrator>[0] = {}) => {
  const { orch, d } = make(o)
  await expect(orch.startSession(SID)).rejects.toThrow('stop here')
  return { env: d.created[0]!.Env, labels: d.created[0]!.Labels, log: d.log, orch, d }
}

describe('sandbox env per egress mode', () => {
  const saved = { ...process.env }
  beforeEach(() => {
    for (const k of ['SGENT_SANDBOX_NETWORK', 'SGENT_EGRESS_MODE', 'SGENT_EGRESS_PROXY', 'SGENT_EGRESS_DIRECT_NETWORK']) delete process.env[k]
  })
  afterEach(() => { process.env = { ...saved } })

  const proxyVars = (env: string[]) => env.filter((e) => /^(HTTPS?_PROXY|https?_proxy|NO_PROXY|no_proxy|NODE_USE_ENV_PROXY|NODE_OPTIONS)=/.test(e))

  it('model API keys never reach the sandbox; the Cloudflare deploy vars do', async () => {
    process.env['ANTHROPIC_API_KEY'] = 'sk-ant-secret'
    process.env['OPENAI_API_KEY'] = 'sk-secret'
    process.env['OPENROUTER_API_KEY'] = 'sk-or-secret'
    process.env['DEEPSEEK_API_KEY'] = 'sk-ds-secret'
    process.env['CLOUDFLARE_API_TOKEN'] = 'cf-token'
    process.env['CLOUDFLARE_ACCOUNT_ID'] = 'cf-acct'
    const { env } = await envOf()
    expect(env.filter((e) => e.includes('secret'))).toEqual([])
    expect(hasProviderKey(env)).toBe(false)
    expect(env).toContain('CLOUDFLARE_API_TOKEN=cf-token')
    expect(env).toContain('CLOUDFLARE_ACCOUNT_ID=cf-acct')
  })

  it('hasProviderKey matches the variable names only', () => {
    expect(hasProviderKey(['DEEPSEEK_API_KEY=x'])).toBe(true)
    expect(hasProviderKey(['MY_ANTHROPIC_API_KEY=x', 'NOTE=ANTHROPIC_API_KEY=x', 'ANTHROPIC_MODEL=x'])).toBe(false)
    expect(hasProviderKey(undefined)).toBe(false)
  })

  it('every container gets its own random token', async () => {
    const a = await envOf()
    const b = await envOf()
    const ta = rpcTokenOf(a.env)!
    expect(ta).toMatch(/^[0-9a-f]{64}$/)
    expect(rpcTokenOf(b.env)).not.toBe(ta)
  })

  it('published mode (make dev): token, no proxy, labelled host', async () => {
    const { env, labels } = await envOf({ egressProxy: 'http://egress:3128' })
    expect(proxyVars(env)).toEqual([])
    expect(env).not.toContain('RPC_HOST=0.0.0.0')
    expect(labels['sgent.egress']).toBe('host')
  })

  it('filtered and strict: proxy variables incl. NODE_USE_ENV_PROXY, mode in the label', async () => {
    for (const mode of ['filtered', 'strict'] as const) {
      const { env, labels, log } = await envOf({ sandboxNetwork: 'sgent_sandbox', egressMode: mode, egressProxy: 'http://egress:3128' })
      expect(proxyVars(env).sort()).toEqual([
        'HTTPS_PROXY=http://egress:3128', 'HTTP_PROXY=http://egress:3128', 'NODE_OPTIONS=--disable-warning=UNDICI-EHPA', 'NODE_USE_ENV_PROXY=1',
        'NO_PROXY=localhost,127.0.0.1,::1', 'http_proxy=http://egress:3128', 'https_proxy=http://egress:3128',
        'no_proxy=localhost,127.0.0.1,::1',
      ])
      expect(labels['sgent.egress']).toBe(`${mode}:http://egress:3128`)
      expect(log.some((l) => l.startsWith('connect:'))).toBe(false)
    }
  })

  it('open: no proxy, joined to the direct network before it starts', async () => {
    const { env, labels, log } = await envOf({ sandboxNetwork: 'sgent_sandbox', egressMode: 'open', egressProxy: 'http://egress:3128', egressDirectNetwork: 'sgent_egress' })
    expect(proxyVars(env)).toEqual([])
    expect(labels['sgent.egress']).toBe('open:sgent_egress')
    expect(log).toEqual(['connect:sgent_egress:c1', 'start:c1'])
  })

  it('reads the mode from the environment and rejects an unknown one', () => {
    process.env['SGENT_EGRESS_MODE'] = 'strict'
    expect(new SandboxOrchestrator().egressMode).toBe('strict')
    delete process.env['SGENT_EGRESS_MODE']
    expect(new SandboxOrchestrator().egressMode).toBe('filtered')
    process.env['SGENT_EGRESS_MODE'] = 'wide-open'
    expect(() => new SandboxOrchestrator()).toThrow('SGENT_EGRESS_MODE must be one of')
  })

  it('warm containers get a token too (their agent refuses to start without one)', async () => {
    const { orch, d } = make({ sandboxNetwork: 'sgent_sandbox', poolSize: 1, idleMs: 0 })
    ;(orch as unknown as { docker: unknown }).docker = {
      ...d.docker,
      getImage: () => ({ inspect: async () => ({ Id: 'sha' }) }),
      createContainer: async (o: Created) => (d.created.push(o), { id: 'w1', start: async () => {} }),
    }
    const dir = mkdtempSync(join(tmpdir(), 'sgent-pool-'))
    console.log = () => {}
    try {
      await orch.boot(dir)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
    expect(rpcTokenOf(d.created[0]!.Env)).toMatch(/^[0-9a-f]{64}$/)
  })
})

describe('reusing containers across a restart', () => {
  // inspect() data for an existing session container
  const existing = (env: string[], egress: string) => ({
    Id: 'old', Image: 'sha', State: { Status: 'running' },
    Config: { Env: env, Labels: { 'sgent.instance': 'me', 'sgent.egress': egress } },
    NetworkSettings: { Ports: {}, Networks: { sgent_sandbox: { IPAddress: '10.0.0.5' } } },
  })
  const reconnect = async (info: ReturnType<typeof existing>) => {
    const removed: string[] = []
    const dials: Array<string | undefined> = []
    const o = new SandboxOrchestrator({
      instanceId: 'me', sandboxNetwork: 'sgent_sandbox', egressMode: 'filtered', egressProxy: 'http://egress:3128',
      docker: { getContainer: (id: string) => ({ inspect: async () => info, stop: async () => {}, remove: async () => { removed.push(id) } }) } as never,
    })
    ;(o as unknown as { waitForRpc: (h: string, p: number, t?: string) => Promise<unknown> }).waitForRpc = async (_h, _p, t) => (dials.push(t), { close() {} })
    const log = console.log
    console.log = () => {}
    try {
      return { ctx: await o.reconnectExisting(SID), removed, dials }
    } finally {
      console.log = log
    }
  }

  it('reattaches with the container’s own token', async () => {
    const r = await reconnect(existing(['SGENT_RPC_TOKEN=abc'], 'filtered:http://egress:3128'))
    expect(r.ctx).not.toBeNull()
    expect(r.dials).toEqual(['abc'])
  })

  it('replaces a container made before tokens, for another egress setup, or holding model keys (volume kept)', async () => {
    for (const info of [
      existing([], 'filtered:http://egress:3128'),
      existing(['SGENT_RPC_TOKEN=abc'], 'open:sgent_egress'),
      existing(['SGENT_RPC_TOKEN=abc', 'ANTHROPIC_API_KEY=sk-ant-x'], 'filtered:http://egress:3128'),
      existing(['SGENT_RPC_TOKEN=abc', 'OPENAI_API_KEY=sk-x'], 'filtered:http://egress:3128'),
    ]) {
      const r = await reconnect(info)
      expect(r.ctx).toBeNull()
      expect(r.dials).toEqual([])
      expect(r.removed).toEqual(['old'])
    }
  })
})

// ── web_fetch inside the sandbox ─────────────────────────────────────────────

describe('web_fetch in the sandbox', () => {
  it('isPrivateAddress', () => {
    for (const ip of ['10.1.2.3', '127.0.0.1', '169.254.169.254', '172.16.0.1', '172.31.255.255', '192.168.65.254', '100.64.0.1', '0.0.0.0', '224.0.0.1', '::1', '::', 'fd00::1', 'fe80::1', '::ffff:10.0.0.1']) {
      expect(isPrivateAddress(ip)).toBe(true)
    }
    for (const ip of ['8.8.8.8', '172.15.0.1', '172.32.0.1', '100.128.0.1', '2606:4700::1111', '::ffff:8.8.8.8']) {
      expect(isPrivateAddress(ip)).toBe(false)
    }
  })

  const resolveTo = (...addrs: string[]) => async () => addrs
  it('blockedReason: own loopback ok, private literals and names that resolve inside refused', async () => {
    expect(await blockedReason(new URL('http://localhost:3000/'), resolveTo(), false)).toBeNull()
    expect(await blockedReason(new URL('http://127.0.0.1:5173/'), resolveTo(), false)).toBeNull()
    expect(await blockedReason(new URL('http://169.254.169.254/latest/'), resolveTo(), false)).toContain('private address')
    expect(await blockedReason(new URL('http://[fd00::1]/'), resolveTo(), false)).toContain('private address')
    expect(await blockedReason(new URL('https://example.com/'), resolveTo('93.184.215.14'), false)).toBeNull()
    expect(await blockedReason(new URL('http://host.docker.internal:8788/'), resolveTo('192.168.65.254'), false)).toContain('resolves to a private address')
    expect(await blockedReason(new URL('http://sneaky.example/'), resolveTo('8.8.8.8', '10.0.0.1'), false)).toContain('10.0.0.1')
    expect(await blockedReason(new URL('file:///etc/passwd'), resolveTo(), false)).toContain('Unsupported protocol')
  })

  it('behind the proxy names are not resolved here (no DNS on the sandbox network); literals still checked', async () => {
    const never = async (): Promise<string[]> => { throw new Error('should not resolve') }
    expect(await blockedReason(new URL('https://example.com/'), never, true)).toBeNull()
    expect(await blockedReason(new URL('http://10.0.0.1/'), never, true)).toContain('private address')
  })

  let server: Server
  let base: string
  beforeAll(async () => {
    server = createServer((req, res) => {
      if (req.url === '/redirect-inside') { res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' }); res.end(); return }
      if (req.url === '/redirect-ok') { res.writeHead(301, { Location: '/big' }); res.end(); return }
      if (req.url === '/big') { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('x'.repeat(5000)); return }
      res.writeHead(404); res.end()
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })
  afterAll(() => server.close())

  const handler = makeWebFetchHandler({ resolve: resolveTo('8.8.8.8'), viaProxy: false })

  it('fetches its own dev server, capped at maxBytes', async () => {
    const r = await handler({ url: `${base}/big`, maxBytes: 100 })
    expect(r).toMatchObject({ ok: true, value: { status: 200, truncated: true } })
    expect(((r as { value: { body: string } }).value.body).length).toBe(100)
  })

  it('follows a redirect only to an allowed place', async () => {
    expect(await handler({ url: `${base}/redirect-ok` })).toMatchObject({ ok: true, value: { status: 200, truncated: false } })
    const r = await handler({ url: `${base}/redirect-inside` })
    expect(r).toMatchObject({ ok: false })
    expect((r as { error: string }).error).toContain('169.254.169.254')
  })

  it('rejects bad input', async () => {
    expect(await handler({ url: 'not a url' })).toEqual({ ok: false, error: 'Invalid URL' })
    expect(await handler({ url: base, method: 'DELETE' })).toMatchObject({ ok: false })
    expect(await handler(null)).toMatchObject({ ok: false })
  })
})

// ── egress proxy config ──────────────────────────────────────────────────────

describe('egress proxy config', () => {
  const render = (mode: string) => {
    const out = mkdtempSync(join(tmpdir(), 'sgent-egress-'))
    try {
      return spawnSync('sh', [join(REPO, 'docker/egress/entrypoint.sh'), 'render'], {
        env: { PATH: process.env['PATH'] ?? '', SGENT_EGRESS_MODE: mode, SGENT_EGRESS_DIR: join(REPO, 'docker/egress'), SGENT_EGRESS_OUT: out },
        encoding: 'utf8',
      })
    } finally {
      rmSync(out, { recursive: true, force: true })
    }
  }
  const rules = (conf: string) => conf.split('\n').filter((l) => l.startsWith('http_access'))

  it('filtered and open: private ranges and non-443 tunnels refused, everything else allowed', () => {
    for (const mode of ['filtered', 'open']) {
      const r = render(mode)
      expect(r.status).toBe(0)
      expect(rules(r.stdout)).toEqual(['http_access deny !Safe_ports', 'http_access deny CONNECT !SSL_ports', 'http_access deny blocked', 'http_access allow all'])
      for (const range of ['10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12', '192.168.0.0/16', 'fc00::/7']) {
        expect(r.stdout).toContain(range)
      }
      // These two make Squid read the list as all of IPv4 (see research/egress.md).
      expect(r.stdout).not.toContain('::/128')
      expect(r.stdout).not.toContain('::ffff:0:0/96')
    }
  })

  it('strict: the allow-list is the last word before allow all', () => {
    const r = render('strict')
    expect(r.status).toBe(0)
    expect(rules(r.stdout)).toEqual(['http_access deny !Safe_ports', 'http_access deny CONNECT !SSL_ports', 'http_access deny blocked', 'http_access deny !allowed', 'http_access allow all'])
    expect(r.stdout).toMatch(/acl allowed dstdomain ".*allowlist\.txt"/)
  })

  it('an unknown mode fails to start', () => {
    const r = render('wide-open')
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('must be filtered, strict or open')
  })
})

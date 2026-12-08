import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AuthConfigError, cookieSecure, resolveAuth } from '../auth.js'

// v1.0 phase 29: an instance reachable from other machines never runs
// without a password by accident.

describe('resolveAuth exposure check', () => {
  let dir: string
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'sgent-auth-')) })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  const kind = async (env: NodeJS.ProcessEnv) => (await resolveAuth(env, dir)).kind

  it('no password on this machine only: no auth, as before', async () => {
    expect(await kind({})).toBe('none')
    for (const url of ['http://localhost:3000', 'http://127.0.0.1:3000', 'http://[::1]:3000', 'https://sgent.localhost', 'http://127.0.1.5']) {
      expect(await kind({ SGENT_PUBLIC_URL: url })).toBe('none')
    }
    for (const bind of ['127.0.0.1', '::1', 'localhost']) expect(await kind({ SGENT_BIND: bind })).toBe('none')
  })

  it('reachable from elsewhere without a password: refuses with both ways out', async () => {
    const cases: Array<[NodeJS.ProcessEnv, string]> = [
      [{ SGENT_PUBLIC_URL: 'http://192.168.1.10:3000' }, 'SGENT_PUBLIC_URL=http://192.168.1.10:3000'],
      [{ SGENT_PUBLIC_URL: 'https://sgent.example.com' }, 'SGENT_PUBLIC_URL=https://sgent.example.com'],
      [{ SGENT_PUBLIC_URL: 'http://localhost.evil.com' }, 'SGENT_PUBLIC_URL=http://localhost.evil.com'],
      // Published on all interfaces while the URL still says localhost.
      [{ SGENT_PUBLIC_URL: 'http://localhost:3000', SGENT_BIND: '0.0.0.0' }, 'SGENT_BIND=0.0.0.0'],
      [{ SGENT_BIND: '10.0.0.4' }, 'SGENT_BIND=10.0.0.4'],
    ]
    for (const [env, reason] of cases) {
      const err = await resolveAuth(env, dir).catch((e: unknown) => e)
      expect(err).toBeInstanceOf(AuthConfigError)
      const msg = (err as Error).message
      expect(msg).toContain(reason)
      expect(msg).toContain('SGENT_PASSWORD')
      expect(msg).toContain('SGENT_AUTH=none')
    }
  })

  it('a password or an explicit SGENT_AUTH=none lets it start', async () => {
    const exposed = { SGENT_PUBLIC_URL: 'http://192.168.1.10:3000', SGENT_BIND: '0.0.0.0' }
    expect(await kind({ ...exposed, SGENT_PASSWORD: 'pw' })).toBe('password')
    expect(await kind({ ...exposed, SGENT_AUTH: 'none' })).toBe('none')
  })

  it('an empty password counts as none', async () => {
    await expect(resolveAuth({ SGENT_PUBLIC_URL: 'http://192.168.1.10:3000', SGENT_PASSWORD: '' }, dir)).rejects.toBeInstanceOf(AuthConfigError)
  })

  it('a malformed public URL is a startup error, not a silent localhost', async () => {
    for (const bad of ['192.168.1.10:3000', 'not a url', 'ftp://host']) {
      const err = await resolveAuth({ SGENT_PUBLIC_URL: bad }, dir).catch((e: unknown) => e)
      expect(err).toBeInstanceOf(AuthConfigError)
      expect((err as Error).message).toContain('SGENT_PUBLIC_URL')
    }
  })
})

describe('cookieSecure', () => {
  it('is on for SGENT_TLS=1 or an https public URL', () => {
    expect(cookieSecure({})).toBe(false)
    expect(cookieSecure({ SGENT_PUBLIC_URL: 'http://localhost:3000' })).toBe(false)
    expect(cookieSecure({ SGENT_PUBLIC_URL: 'https://sgent.example.com' })).toBe(true)
    expect(cookieSecure({ SGENT_TLS: '1' })).toBe(true)
    expect(cookieSecure({ SGENT_PUBLIC_URL: 'garbage' })).toBe(false)
  })
})

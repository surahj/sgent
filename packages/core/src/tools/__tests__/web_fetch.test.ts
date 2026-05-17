import { describe, expect, it } from 'bun:test'
import type { SandboxContext } from '../../types.js'
import { validateUrl, webFetchTool } from '../web_fetch.js'

function makeCtx(overrides: Partial<SandboxContext> = {}): SandboxContext {
  return {
    type: 'sandbox-rpc',
    abortSignal: new AbortController().signal,
    ...overrides,
  }
}

describe('validateUrl', () => {
  it('accepts http URLs', () => {
    expect(validateUrl('http://example.com/path').ok).toBe(true)
  })

  it('accepts https URLs', () => {
    expect(validateUrl('https://api.example.com').ok).toBe(true)
  })

  it('rejects ftp and other protocols', () => {
    const r = validateUrl('ftp://files.example.com')
    expect(r.ok).toBe(false)
    expect(r.ok || r.error).toContain('Unsupported protocol')
  })

  it('rejects completely invalid URLs', () => {
    expect(validateUrl('not-a-url').ok).toBe(false)
  })

  it('blocks RFC 1918: 10.x.x.x', () => {
    const r = validateUrl('http://10.0.0.1/api')
    expect(r.ok).toBe(false)
    expect(r.ok || r.error).toContain('private IP')
  })

  it('blocks RFC 1918: 172.16.x.x through 172.31.x.x', () => {
    expect(validateUrl('http://172.16.0.1').ok).toBe(false)
    expect(validateUrl('http://172.31.255.255').ok).toBe(false)
    expect(validateUrl('http://172.15.0.1').ok).toBe(true)
    expect(validateUrl('http://172.32.0.1').ok).toBe(true)
  })

  it('blocks RFC 1918: 192.168.x.x', () => {
    expect(validateUrl('http://192.168.1.100').ok).toBe(false)
  })

  it('blocks link-local 169.254.x.x', () => {
    expect(validateUrl('http://169.254.1.1').ok).toBe(false)
  })

  it('blocks Caddy admin port 2019', () => {
    const r = validateUrl('http://example.com:2019/config')
    expect(r.ok).toBe(false)
    expect(r.ok || r.error).toContain('2019')
  })

  it('blocks Hono port 8787', () => {
    const r = validateUrl('http://example.com:8787/api')
    expect(r.ok).toBe(false)
    expect(r.ok || r.error).toContain('8787')
  })

  it('allows localhost (sandbox internal)', () => {
    expect(validateUrl('http://localhost:3000').ok).toBe(true)
  })

  it('allows 127.0.0.1 (sandbox internal)', () => {
    expect(validateUrl('http://127.0.0.1:5173').ok).toBe(true)
  })

  it('infers default ports correctly (http=80, https=443)', () => {
    expect(validateUrl('http://example.com').ok).toBe(true)
    expect(validateUrl('https://example.com').ok).toBe(true)
  })
})

describe('web_fetch tool', () => {
  it('returns error when rpcClient is absent', async () => {
    const result = await webFetchTool.call({ url: 'http://example.com' }, makeCtx())
    expect(result.ok).toBe(false)
  })

  it('blocks RFC 1918 before calling RPC', async () => {
    let rpcCalled = false
    const ctx = makeCtx({
      rpcClient: {
        call: async () => { rpcCalled = true; return { ok: true, value: {} } },
        onPtyEvent: () => () => {},
        close: () => {},
      },
    })
    const result = await webFetchTool.call({ url: 'http://10.0.0.1/admin' }, ctx)
    expect(result.ok).toBe(false)
    expect(rpcCalled).toBe(false)
  })

  it('calls RPC for valid URLs and passes maxBytes default', async () => {
    let capturedInput: unknown
    const ctx = makeCtx({
      rpcClient: {
        call: async (_tool, input) => {
          capturedInput = input
          return { ok: true, value: { status: 200, headers: {}, body: 'ok', truncated: false } }
        },
        onPtyEvent: () => () => {},
        close: () => {},
      },
    })
    await webFetchTool.call({ url: 'https://example.com' }, ctx)
    expect((capturedInput as { maxBytes: number }).maxBytes).toBe(500_000)
    expect((capturedInput as { method: string }).method).toBe('GET')
  })

  it('is read-only and concurrency-safe', () => {
    expect(webFetchTool.isReadOnly({ url: 'https://x.com' })).toBe(true)
    expect(webFetchTool.isConcurrencySafe({ url: 'https://x.com' })).toBe(true)
  })
})

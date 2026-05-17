import { describe, expect, it } from 'bun:test'
import type { SandboxContext, SandboxPtyEvent } from '../../types.js'
import { searchTextTool } from '../search_text.js'

function makeCtx(overrides: Partial<SandboxContext> = {}): SandboxContext {
  return {
    type: 'sandbox-rpc',
    abortSignal: new AbortController().signal,
    ...overrides,
  }
}

describe('search_text', () => {
  it('rejects unknown ripgrep flags', async () => {
    const ctx = makeCtx({
      rpcClient: {
        call: async () => ({ ok: true, value: '' }),
        onPtyEvent: () => () => {},
        close: () => {},
      },
    })
    const result = await searchTextTool.call({ pattern: 'foo', flags: ['--files'] }, ctx)
    expect(result.ok).toBe(false)
    expect(result.error).toContain('Disallowed')
  })

  it('accepts allowed flags', async () => {
    let captured: unknown
    const ctx = makeCtx({
      rpcClient: {
        call: async (_tool, input) => {
          captured = input
          return { ok: true, value: 'match' }
        },
        onPtyEvent: () => () => {},
        close: () => {},
      },
    })
    const result = await searchTextTool.call({ pattern: 'foo', flags: ['--type', 'ts'] }, ctx)
    expect(result.ok).toBe(true)
    expect((captured as { flags: string[] }).flags).toContain('--type')
  })

  it('always appends --no-follow and --null to the RPC payload', async () => {
    let capturedFlags: string[] = []
    const ctx = makeCtx({
      rpcClient: {
        call: async (_tool, input) => {
          capturedFlags = (input as { flags: string[] }).flags
          return { ok: true, value: '' }
        },
        onPtyEvent: () => () => {},
        close: () => {},
      },
    })
    await searchTextTool.call({ pattern: 'foo' }, ctx)
    expect(capturedFlags).toContain('--no-follow')
    expect(capturedFlags).toContain('--null')
  })

  it('returns error when rpcClient is absent', async () => {
    const ctx = makeCtx()
    const result = await searchTextTool.call({ pattern: 'foo' }, ctx)
    expect(result.ok).toBe(false)
  })

  it('is read-only and concurrency-safe', () => {
    expect(searchTextTool.isReadOnly({ pattern: 'x' })).toBe(true)
    expect(searchTextTool.isConcurrencySafe({ pattern: 'x' })).toBe(true)
  })
})

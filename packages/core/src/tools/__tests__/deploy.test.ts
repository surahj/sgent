import { afterAll, beforeAll, describe, test, expect } from 'bun:test'
import { validateProjectName, parseDeployUrl, deployTool, deployTiming } from '../deploy.js'
import type { SandboxContext, ToolResult } from '../../types.js'

// ── validateProjectName ───────────────────────────────────────────────────────

describe('validateProjectName', () => {
  test('accepts valid names', () => {
    expect(validateProjectName('my-app').ok).toBe(true)
    expect(validateProjectName('ab').ok).toBe(true)
    expect(validateProjectName('a1').ok).toBe(true)
    expect(validateProjectName('my-project-123').ok).toBe(true)
  })

  test('rejects names with uppercase', () => {
    expect(validateProjectName('My-App').ok).toBe(false)
  })

  test('rejects names with leading hyphen', () => {
    expect(validateProjectName('-myapp').ok).toBe(false)
  })

  test('rejects names with trailing hyphen', () => {
    expect(validateProjectName('myapp-').ok).toBe(false)
  })

  test('rejects single char', () => {
    expect(validateProjectName('a').ok).toBe(false)
  })

  test('rejects names with spaces', () => {
    expect(validateProjectName('my app').ok).toBe(false)
  })

  test('rejects names exceeding 63 chars', () => {
    expect(validateProjectName('a'.repeat(64)).ok).toBe(false)
  })
})

// ── parseDeployUrl ────────────────────────────────────────────────────────────

describe('parseDeployUrl', () => {
  test('parses "Deployed to:" format', () => {
    const out = 'Deploying your site...\nDeployed to: https://my-app.pages.dev\n'
    expect(parseDeployUrl(out)).toBe('https://my-app.pages.dev')
  })

  test('parses "URL:" format', () => {
    const out = '✨ Success! URL: https://abc123.my-app.pages.dev'
    expect(parseDeployUrl(out)).toBe('https://abc123.my-app.pages.dev')
  })

  test('parses .pages.dev fallback', () => {
    const out = 'Deployment complete. View at https://my-project.pages.dev'
    expect(parseDeployUrl(out)).toBe('https://my-project.pages.dev')
  })

  test('strips trailing punctuation', () => {
    const out = 'Deployed to: https://my-app.pages.dev.'
    expect(parseDeployUrl(out)).toBe('https://my-app.pages.dev')
  })

  test('returns undefined for output without URL', () => {
    expect(parseDeployUrl('Authentication failed. Check your API token.')).toBeUndefined()
  })
})

// ── deployTool.call ───────────────────────────────────────────────────────────

function makeMockRpc(responses: Record<string, ToolResult<unknown>>): SandboxContext['rpcClient'] {
  return {
    call: async <T>(tool: string, input: unknown): Promise<ToolResult<T>> => {
      const cmd = (input as { command?: string }).command ?? tool
      for (const [key, val] of Object.entries(responses)) {
        if (cmd.includes(key)) return val as ToolResult<T>
      }
      return { ok: false, error: `No mock for command: ${cmd}` }
    },
    onPtyEvent: () => () => {},
    close: () => {},
  }
}

function makeCtx(overrides: Partial<SandboxContext> = {}): SandboxContext {
  return {
    type: 'sandbox-rpc',
    abortSignal: new AbortController().signal,
    ...overrides,
  }
}

describe('deployTool.call', () => {
  test('returns error when no rpcClient', async () => {
    const result = await deployTool.call({ projectPath: 'dist', projectName: 'my-app' }, makeCtx())
    expect(result.ok).toBe(false)
    expect(result.error).toMatch(/no rpc client/i)
  })

  test('returns error for invalid project name', async () => {
    const ctx = makeCtx({ rpcClient: makeMockRpc({}) })
    const result = await deployTool.call({ projectPath: 'dist', projectName: 'Bad-Name' }, ctx)
    expect(result.ok).toBe(false)
    expect(result.error).toMatch(/invalid project name/i)
  })

  test('returns error when CLOUDFLARE_API_TOKEN missing', async () => {
    const rpcClient = makeMockRpc({
      CLOUDFLARE_API_TOKEN: { ok: true, value: { exitCode: 1, stdout: '', stderr: '', truncated: false } },
    })
    const ctx = makeCtx({ rpcClient })
    const result = await deployTool.call({ projectPath: 'dist', projectName: 'my-app' }, ctx)
    expect(result.ok).toBe(false)
    expect(result.error).toMatch(/CLOUDFLARE_API_TOKEN/i)
  })

  test('returns error when CLOUDFLARE_ACCOUNT_ID missing', async () => {
    const rpcClient = makeMockRpc({
      CLOUDFLARE_API_TOKEN: { ok: true, value: { exitCode: 0, stdout: 'tok123\n', stderr: '', truncated: false } },
      CLOUDFLARE_ACCOUNT_ID: { ok: true, value: { exitCode: 1, stdout: '', stderr: '', truncated: false } },
    })
    const ctx = makeCtx({ rpcClient })
    const result = await deployTool.call({ projectPath: 'dist', projectName: 'my-app' }, ctx)
    expect(result.ok).toBe(false)
    expect(result.error).toMatch(/CLOUDFLARE_ACCOUNT_ID/i)
  })

  test('returns error when wrangler not installed', async () => {
    const rpcClient = makeMockRpc({
      CLOUDFLARE_API_TOKEN: { ok: true, value: { exitCode: 0, stdout: 'tok\n', stderr: '', truncated: false } },
      CLOUDFLARE_ACCOUNT_ID: { ok: true, value: { exitCode: 0, stdout: 'acc\n', stderr: '', truncated: false } },
      'wrangler --version': { ok: true, value: { exitCode: 1, stdout: '', stderr: '', truncated: false } },
    })
    const ctx = makeCtx({ rpcClient })
    const result = await deployTool.call({ projectPath: 'dist', projectName: 'my-app' }, ctx)
    expect(result.ok).toBe(false)
    expect(result.error).toMatch(/wrangler not found/i)
  })

  test('succeeds and emits deploy:done event', async () => {
    const successOutput = 'Deploying...\nDeployed to: https://my-app.pages.dev\n'
    const rpcClient = makeMockRpc({
      CLOUDFLARE_API_TOKEN: { ok: true, value: { exitCode: 0, stdout: 'tok\n', stderr: '', truncated: false } },
      CLOUDFLARE_ACCOUNT_ID: { ok: true, value: { exitCode: 0, stdout: 'acc\n', stderr: '', truncated: false } },
      'wrangler --version': { ok: true, value: { exitCode: 0, stdout: '3.0.0', stderr: '', truncated: false } },
      'wrangler pages deploy': { ok: true, value: { exitCode: 0, stdout: successOutput, stderr: '', truncated: false } },
    })
    const emitted: unknown[] = []
    const ctx = makeCtx({ rpcClient, emitEvent: (ev) => emitted.push(ev) })
    const result = await deployTool.call({ projectPath: 'dist', projectName: 'my-app' }, ctx)
    expect(result.ok).toBe(true)
    expect((result as { value: { url: string } }).value.url).toBe('https://my-app.pages.dev')
    expect(emitted).toHaveLength(1)
    expect((emitted[0] as { type: string }).type).toBe('deploy:done')
  })

  test('auto-creates project when not found then retries', async () => {
    const deployOutput = 'Deployed to: https://new-proj.pages.dev\n'
    let deployCallCount = 0
    const rpcClient: SandboxContext['rpcClient'] = {
      call: async <T>(_tool: string, input: unknown): Promise<ToolResult<T>> => {
        const cmd = (input as { command?: string }).command ?? ''
        if (cmd.includes('CLOUDFLARE_API_TOKEN')) {
          return { ok: true, value: { exitCode: 0, stdout: 'tok\n', stderr: '', truncated: false } as T }
        }
        if (cmd.includes('CLOUDFLARE_ACCOUNT_ID')) {
          return { ok: true, value: { exitCode: 0, stdout: 'acc\n', stderr: '', truncated: false } as T }
        }
        if (cmd === 'wrangler --version') {
          return { ok: true, value: { exitCode: 0, stdout: '3.0.0', stderr: '', truncated: false } as T }
        }
        if (cmd.includes('pages project create')) {
          return { ok: true, value: { exitCode: 0, stdout: 'Project created', stderr: '', truncated: false } as T }
        }
        if (cmd.includes('pages deploy')) {
          deployCallCount++
          if (deployCallCount === 1) {
            // First attempt — project not found
            return { ok: true, value: { exitCode: 1, stdout: '', stderr: 'Project not found', truncated: false } as T }
          }
          // Second attempt after create
          return { ok: true, value: { exitCode: 0, stdout: deployOutput, stderr: '', truncated: false } as T }
        }
        return { ok: false, error: `unmocked: ${cmd}` }
      },
      onPtyEvent: () => () => {},
      close: () => {},
    }
    const emitted: unknown[] = []
    const ctx = makeCtx({ rpcClient, emitEvent: (ev) => emitted.push(ev) })
    const result = await deployTool.call({ projectPath: 'dist', projectName: 'new-proj' }, ctx)
    expect(result.ok).toBe(true)
    expect(deployCallCount).toBe(2)
    expect(emitted).toHaveLength(1)
  })

  test('auto-creates project when RPC reports not-found as ok:false (real run_command shape)', async () => {
    // The sandbox RPC handler maps any non-zero exit to { ok: false, error:
    // "Exit code 1: <stderr>" } — the exitCode branch in the mock above never
    // happens in production. This pins the auto-create path for that shape.
    const deployOutput = 'Deployed to: https://real-shape.pages.dev\n'
    let deployCallCount = 0
    const rpcClient: SandboxContext['rpcClient'] = {
      call: async <T>(_tool: string, input: unknown): Promise<ToolResult<T>> => {
        const cmd = (input as { command?: string }).command ?? ''
        if (cmd.includes('CLOUDFLARE_API_TOKEN') || cmd.includes('CLOUDFLARE_ACCOUNT_ID')) {
          return { ok: true, value: { exitCode: 0, stdout: 'x\n', stderr: '', truncated: false } as T }
        }
        if (cmd === 'wrangler --version') {
          return { ok: true, value: { exitCode: 0, stdout: '3.0.0', stderr: '', truncated: false } as T }
        }
        if (cmd.includes('pages project create')) {
          return { ok: true, value: { exitCode: 0, stdout: 'Project created', stderr: '', truncated: false } as T }
        }
        if (cmd.includes('pages deploy')) {
          deployCallCount++
          if (deployCallCount === 1) {
            return {
              ok: false,
              error:
                'Exit code 1: ✘ [ERROR] A request to the Cloudflare API (/accounts/abc/pages/projects/real-shape) failed.\n\n' +
                '  Project not found. The specified project name does not match any of your existing projects. [code: 8000007]',
            }
          }
          return { ok: true, value: { exitCode: 0, stdout: deployOutput, stderr: '', truncated: false } as T }
        }
        return { ok: false, error: `unmocked: ${cmd}` }
      },
      onPtyEvent: () => () => {},
      close: () => {},
    }
    const ctx = makeCtx({ rpcClient, emitEvent: () => {} })
    const result = await deployTool.call({ projectPath: 'out', projectName: 'real-shape' }, ctx)
    expect(result.ok).toBe(true)
    expect(deployCallCount).toBe(2)
    expect((result as { value: { url: string } }).value.url).toBe('https://real-shape.pages.dev')
  })

  test('returns error when deploy fails with non-zero exit', async () => {
    const rpcClient = makeMockRpc({
      CLOUDFLARE_API_TOKEN: { ok: true, value: { exitCode: 0, stdout: 'tok\n', stderr: '', truncated: false } },
      CLOUDFLARE_ACCOUNT_ID: { ok: true, value: { exitCode: 0, stdout: 'acc\n', stderr: '', truncated: false } },
      'wrangler --version': { ok: true, value: { exitCode: 0, stdout: '3.0.0', stderr: '', truncated: false } },
      'wrangler pages deploy': {
        ok: true,
        value: { exitCode: 1, stdout: '', stderr: 'Authentication failed', truncated: false },
      },
    })
    const ctx = makeCtx({ rpcClient })
    const result = await deployTool.call({ projectPath: 'dist', projectName: 'my-app' }, ctx)
    expect(result.ok).toBe(false)
    expect(result.error).toMatch(/authentication failed/i)
  })
})

// ── Production URL, project-create retries ───────────────────────────────────

describe('deployTool URLs and create retries', () => {
  type Reply = ToolResult<unknown>
  const okRun = (stdout = ''): Reply => ({ ok: true, value: { exitCode: 0, stdout, stderr: '', truncated: false } })
  // The real run_command shape for a non-zero exit.
  const failRun = (stderr: string): Reply => ({ ok: false, error: `Exit code 1: ${stderr}` })
  const NOT_FOUND = failRun('Project not found. The specified project name does not match any of your existing projects.')
  const CF_UNKNOWN = failRun(
    '\x1b[31m✘ \x1b[41;31m[\x1b[41;97mERROR\x1b[41;31m]\x1b[0m A request to the Cloudflare API (/accounts/x/pages/projects) failed.\n\n'
    + '  An unknown error occurred. Contact your account team or Cloudflare support. [code: 8000000]',
  )

  function rpc(opts: { deploy: Reply[]; create?: Reply[] }) {
    const counts = { deploy: 0, create: 0 }
    const client: SandboxContext['rpcClient'] = {
      call: async <T>(_tool: string, input: unknown): Promise<ToolResult<T>> => {
        const cmd = (input as { command?: string }).command ?? ''
        if (cmd.startsWith('printenv') || cmd === 'wrangler --version') return okRun('x') as ToolResult<T>
        if (cmd.includes('pages project create')) {
          const r = opts.create?.[Math.min(counts.create, (opts.create?.length ?? 1) - 1)] ?? okRun()
          counts.create++
          return r as ToolResult<T>
        }
        if (cmd.includes('pages deploy')) {
          const r = opts.deploy[Math.min(counts.deploy, opts.deploy.length - 1)]!
          counts.deploy++
          return r as ToolResult<T>
        }
        return { ok: false, error: `unmocked: ${cmd}` }
      },
      onPtyEvent: () => () => {},
      close: () => {},
    }
    return { client, counts }
  }

  const delays = deployTiming.createRetryDelaysMs
  beforeAll(() => { deployTiming.createRetryDelaysMs = [0, 0] })
  afterAll(() => { deployTiming.createRetryDelaysMs = delays })

  const HASH = okRun('✨ Deployment complete! Take a peek over at https://4f2a9c1e.shop.pages.dev')

  test('returns the project address as url and keeps the deployment hash URL', async () => {
    const emitted: unknown[] = []
    const { client } = rpc({ deploy: [HASH] })
    const result = await deployTool.call({ projectPath: 'dist', projectName: 'shop' }, makeCtx({ rpcClient: client, emitEvent: (e) => emitted.push(e) }))
    expect(result).toEqual({ ok: true, value: { url: 'https://shop.pages.dev', deploymentUrl: 'https://4f2a9c1e.shop.pages.dev', projectName: 'shop' } })
    expect(emitted).toEqual([{ type: 'deploy:done', url: 'https://shop.pages.dev', projectName: 'shop' }])
  })

  test('uses the branch alias when main is not the production branch', async () => {
    const out = okRun('✨ Deployment complete! Take a peek over at https://4f2a9c1e.shop.pages.dev\n✨ Deployment alias URL: https://main.shop.pages.dev')
    const { client } = rpc({ deploy: [out] })
    const result = await deployTool.call({ projectPath: 'dist', projectName: 'shop' }, makeCtx({ rpcClient: client }))
    expect((result as { value: { url: string } }).value.url).toBe('https://main.shop.pages.dev')
  })

  test('retries a transient project-create failure, then deploys', async () => {
    const { client, counts } = rpc({ deploy: [NOT_FOUND, HASH], create: [CF_UNKNOWN, okRun('created')] })
    const result = await deployTool.call({ projectPath: 'dist', projectName: 'shop' }, makeCtx({ rpcClient: client }))
    expect(result.ok).toBe(true)
    expect(counts).toEqual({ deploy: 2, create: 2 })
  })

  test('treats "already exists" on a retry as created (the failed attempt went through)', async () => {
    const exists = failRun('A project with this name already exists. Choose a different project name. [code: 8000002]')
    const { client, counts } = rpc({ deploy: [NOT_FOUND, HASH], create: [CF_UNKNOWN, exists] })
    const result = await deployTool.call({ projectPath: 'dist', projectName: 'shop' }, makeCtx({ rpcClient: client }))
    expect(result.ok).toBe(true)
    expect(counts.create).toBe(2)
  })

  test('gives up after three transient failures, with a clean message', async () => {
    const { client, counts } = rpc({ deploy: [NOT_FOUND], create: [CF_UNKNOWN] })
    const result = await deployTool.call({ projectPath: 'dist', projectName: 'shop' }, makeCtx({ rpcClient: client }))
    expect(result.ok).toBe(false)
    expect(counts.create).toBe(3)
    expect(result.error).toContain('(after 3 attempts)')
    expect(result.error).toContain('[code: 8000000]')
    expect(result.error).not.toContain('\x1b')
  })

  test('does not retry a permanent failure', async () => {
    const { client, counts } = rpc({ deploy: [NOT_FOUND], create: [failRun('Authentication error [code: 10000]')] })
    const result = await deployTool.call({ projectPath: 'dist', projectName: 'shop' }, makeCtx({ rpcClient: client }))
    expect(result.ok).toBe(false)
    expect(counts.create).toBe(1)
    expect(result.error).toContain('Authentication error')
  })
})

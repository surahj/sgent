import { z } from 'zod'
import type { Tool } from '../types.js'

const BLOCKED_PORTS = new Set([2019, 8787, 22, 23, 25, 53, 110, 143])

const RFC1918_PATTERNS: RegExp[] = [
  /^10\./,
  /^172\.(1[6-9]|2\d|3[01])\./,
  /^192\.168\./,
  /^169\.254\./,
]

const schema = z.object({
  url: z.string().describe('URL to fetch (http/https only)'),
  method: z.enum(['GET', 'POST', 'HEAD']).optional().describe('HTTP method (default: GET)'),
  body: z.string().optional().describe('Request body (for POST)'),
  headers: z.record(z.string(), z.string()).optional().describe('Additional request headers'),
  maxBytes: z.number().int().positive().optional().describe('Max response body in bytes (default 500000)'),
})

type Input = z.infer<typeof schema>
type Output = { status: number; headers: Record<string, string>; body: string; truncated: boolean }

const DESCRIPTION = `Fetch a URL from inside the sandbox.

Supports GET, POST, and HEAD. The response body is size-budgeted at 500 KB by
default. RFC 1918 private IP ranges and sensitive ports (Caddy admin 2019, Hono
8787, etc.) are blocked to prevent SSRF.

Useful for verifying a dev server is up, downloading external data, or calling
an API from within the workspace.`

export function validateUrl(rawUrl: string): { ok: true; url: URL } | { ok: false; error: string } {
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    return { ok: false, error: 'Invalid URL' }
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, error: `Unsupported protocol: ${url.protocol} (only http/https allowed)` }
  }

  const port = url.port
    ? parseInt(url.port, 10)
    : url.protocol === 'https:'
      ? 443
      : 80
  if (BLOCKED_PORTS.has(port)) {
    return { ok: false, error: `Port ${port} is blocked` }
  }

  const hostname = url.hostname
  for (const pattern of RFC1918_PATTERNS) {
    if (pattern.test(hostname)) {
      return { ok: false, error: `Blocked: private IP address (${hostname})` }
    }
  }

  return { ok: true, url }
}

export const webFetchTool: Tool<Input, Output> = {
  name: 'web_fetch',
  description: DESCRIPTION,
  inputSchema: schema,

  call: (input, ctx) => {
    if (!ctx.rpcClient) {
      return Promise.resolve({ ok: false, error: 'No RPC client available' })
    }

    const validation = validateUrl(input.url)
    if (!validation.ok) {
      return Promise.resolve({ ok: false, error: validation.error })
    }

    return ctx.rpcClient.call<Output>('web_fetch', {
      url: input.url,
      method: input.method ?? 'GET',
      body: input.body,
      headers: input.headers,
      maxBytes: input.maxBytes ?? 500_000,
    })
  },

  isConcurrencySafe: () => true,
  isReadOnly: () => true,
  checkPermissions: () => 'allow',
}

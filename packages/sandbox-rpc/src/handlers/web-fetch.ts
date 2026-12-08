import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import type { Handler, HandlerResult } from '../protocol.js'

// web_fetch runs here, inside the sandbox. In Docker Compose the sandbox's
// only way out is the egress proxy (HTTP(S)_PROXY + NODE_USE_ENV_PROXY=1 make
// Node's fetch use it), which refuses private destinations itself. These
// checks are the second line, and the only one in `make dev`.

const DEFAULT_MAX_BYTES = 500_000
const TIMEOUT_MS = 20_000 // under the backend's 30 s call timeout
const MAX_REDIRECTS = 5

/** Private, loopback, link-local (cloud metadata), CGNAT, multicast and reserved addresses. */
export function isPrivateAddress(ip: string): boolean {
  const v = isIP(ip)
  if (v === 4) {
    const [a, b] = ip.split('.').map(Number) as [number, number]
    return a === 0 || a === 10 || a === 127 || a >= 224
      || (a === 100 && b >= 64 && b <= 127)
      || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168)
  }
  if (v === 6) {
    const x = ip.toLowerCase()
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(x)
    if (mapped) return isPrivateAddress(mapped[1]!)
    return x === '::' || x === '::1' || /^f[cd]/.test(x) || /^fe[89ab]/.test(x) || /^ff/.test(x)
  }
  return false
}

/** The sandbox itself: its own dev servers are fair game. */
const isOwnLoopback = (host: string): boolean =>
  host === 'localhost' || host === '::1' || /^127\.\d+\.\d+\.\d+$/.test(host)

const proxied = (): boolean =>
  Boolean(process.env['HTTPS_PROXY'] || process.env['https_proxy'] || process.env['HTTP_PROXY'] || process.env['http_proxy'])

type Resolve = (host: string) => Promise<string[]>
const resolveAll: Resolve = async (host) => (await lookup(host, { all: true })).map((r) => r.address)

/** Why this URL may not be fetched, or null. */
export async function blockedReason(url: URL, resolve: Resolve = resolveAll, viaProxy = proxied()): Promise<string | null> {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return `Unsupported protocol: ${url.protocol}`
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (isOwnLoopback(host)) return null
  if (isIP(host)) return isPrivateAddress(host) ? `Blocked: private address (${host})` : null
  // Behind the proxy, external names don't resolve here (no DNS on the
  // sandbox network); the proxy checks the address it actually connects to.
  if (viaProxy) return null
  let addrs: string[]
  try {
    addrs = await resolve(host)
  } catch (err) {
    return `Could not resolve ${host}: ${err instanceof Error ? err.message : String(err)}`
  }
  const bad = addrs.find(isPrivateAddress)
  return bad ? `Blocked: ${host} resolves to a private address (${bad})` : null
}

async function readCapped(res: Response, maxBytes: number): Promise<{ body: string; truncated: boolean }> {
  if (!res.body) return { body: '', truncated: false }
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  let truncated = false
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    if (size + value.byteLength > maxBytes) {
      chunks.push(value.subarray(0, maxBytes - size))
      truncated = true
      await reader.cancel().catch(() => undefined)
      break
    }
    chunks.push(value)
    size += value.byteLength
  }
  return { body: Buffer.concat(chunks).toString('utf8'), truncated }
}

export function makeWebFetchHandler(opts: { resolve?: Resolve; viaProxy?: boolean } = {}): Handler {
  return async function webFetchHandler(input: unknown): Promise<HandlerResult> {
    if (typeof input !== 'object' || input === null) return { ok: false, error: 'Invalid input: expected object' }
    const o = input as Record<string, unknown>
    if (typeof o['url'] !== 'string') return { ok: false, error: 'url (string) required' }
    const method = typeof o['method'] === 'string' ? o['method'].toUpperCase() : 'GET'
    if (!['GET', 'POST', 'HEAD'].includes(method)) return { ok: false, error: `Unsupported method: ${method}` }
    const headers = o['headers'] && typeof o['headers'] === 'object' ? (o['headers'] as Record<string, string>) : undefined
    const body = method === 'POST' && typeof o['body'] === 'string' ? o['body'] : undefined
    const maxBytes = typeof o['maxBytes'] === 'number' && o['maxBytes'] > 0 ? o['maxBytes'] : DEFAULT_MAX_BYTES

    let url: URL
    try {
      url = new URL(o['url'])
    } catch {
      return { ok: false, error: 'Invalid URL' }
    }
    const signal = AbortSignal.timeout(TIMEOUT_MS)
    try {
      // Follow redirects by hand so every hop is checked.
      for (let hop = 0; ; hop++) {
        const reason = await blockedReason(url, opts.resolve, opts.viaProxy)
        if (reason) return { ok: false, error: reason }
        const res = await fetch(url, {
          method: hop === 0 ? method : 'GET',
          ...(headers ? { headers } : {}),
          ...(hop === 0 && body !== undefined ? { body } : {}),
          redirect: 'manual',
          signal,
        })
        const location = res.headers.get('location')
        if (res.status >= 300 && res.status < 400 && location) {
          if (hop >= MAX_REDIRECTS) return { ok: false, error: `Too many redirects (> ${MAX_REDIRECTS})` }
          await res.body?.cancel().catch(() => undefined)
          url = new URL(location, url)
          continue
        }
        const out = method === 'HEAD' ? { body: '', truncated: false } : await readCapped(res, maxBytes)
        return { ok: true, value: { status: res.status, headers: Object.fromEntries(res.headers), ...out } }
      }
    } catch (err) {
      const e = err as Error & { cause?: { code?: string; message?: string } }
      const detail = e.name === 'TimeoutError' ? `timed out after ${TIMEOUT_MS / 1000} s` : (e.cause?.code ?? e.cause?.message ?? e.message)
      return { ok: false, error: `Fetch failed: ${detail}` }
    }
  }
}

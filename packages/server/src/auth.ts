import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { Context, MiddlewareHandler } from 'hono'

const COOKIE_NAME = 'sgent_session'
const COOKIE_MAX_AGE_SECONDS = 7 * 24 * 60 * 60
const RATE_LIMIT_WINDOW_MS = 60_000
const RATE_LIMIT_MAX = 5

export type AuthMode =
  | { kind: 'none' }
  | { kind: 'password'; passwordHash: Buffer; secret: Buffer }

/**
 * Load or generate the HMAC secret used to mint session tokens. Persisted to
 * `data/auth.key` so cookies survive a restart. 32 bytes is overkill for HMAC-
 * SHA256 but cheap.
 */
async function loadOrCreateSecret(path: string): Promise<Buffer> {
  try {
    const hex = (await readFile(path, 'utf8')).trim()
    if (hex.length === 64) return Buffer.from(hex, 'hex')
  } catch {
    // file missing — generate
  }
  const fresh = randomBytes(32)
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, fresh.toString('hex') + '\n', { mode: 0o600 })
  return fresh
}

/**
 * Hash a password with HMAC-SHA256(password, secret). Not bcrypt — single-user
 * mode, secret-key derivation is sufficient and avoids a native dep.
 * Constant-time compare on verify.
 */
function hashPassword(password: string, secret: Buffer): Buffer {
  return createHmac('sha256', secret).update(password, 'utf8').digest()
}

/** Startup refused: the auth settings would expose an instance without a password. */
export class AuthConfigError extends Error {}

const isLoopbackHost = (h: string): boolean => {
  const host = h.replace(/^\[|\]$/g, '').toLowerCase()
  return host === 'localhost' || host.endsWith('.localhost') || host === '::1' || /^127(\.\d{1,3}){3}$/.test(host)
}

/**
 * Why this instance can be reached from other machines, or null. Checked:
 * SGENT_PUBLIC_URL (the address users open) and SGENT_BIND (the host address
 * Compose publishes the port on). Not HOST: in Compose the server binds
 * 0.0.0.0 inside its container and is only published via Caddy.
 */
function exposure(env: NodeJS.ProcessEnv): string | null {
  const raw = env['SGENT_PUBLIC_URL']?.trim()
  if (raw) {
    let url: URL
    try {
      url = new URL(raw)
    } catch {
      throw new AuthConfigError(`SGENT_PUBLIC_URL=${raw} is not a URL (expected e.g. http://localhost:3000).`)
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new AuthConfigError(`SGENT_PUBLIC_URL=${raw} must be an http:// or https:// URL.`)
    }
    if (!isLoopbackHost(url.hostname)) return `SGENT_PUBLIC_URL=${raw}`
  }
  const bind = env['SGENT_BIND']?.trim()
  if (bind && !isLoopbackHost(bind)) return `SGENT_BIND=${bind}`
  return null
}

export async function resolveAuth(env: NodeJS.ProcessEnv, dataDir: string): Promise<AuthMode> {
  const explicit = env['SGENT_AUTH']
  const password = env['SGENT_PASSWORD']

  if (explicit === 'none') return { kind: 'none' }
  if (!password) {
    // No password: fine on this machine only. Anyone who can reach the app
    // can run commands in its sandboxes, so refuse to start when it's
    // reachable from elsewhere, unless no-auth was asked for explicitly.
    const reason = exposure(env)
    if (reason) {
      throw new AuthConfigError(
        `${reason} makes Sgent reachable from other machines, and no password is set. `
        + 'Set SGENT_PASSWORD in .env to require one, or set SGENT_AUTH=none to run without a password anyway '
        + '(only on a network you trust).',
      )
    }
    return { kind: 'none' }
  }

  const secret = await loadOrCreateSecret(`${dataDir}/auth.key`)
  return { kind: 'password', passwordHash: hashPassword(password, secret), secret }
}

/** Mark the session cookie Secure when the app is served over https. */
export function cookieSecure(env: NodeJS.ProcessEnv): boolean {
  if (env['SGENT_TLS'] === '1') return true
  try {
    return new URL(env['SGENT_PUBLIC_URL']?.trim() ?? '').protocol === 'https:'
  } catch {
    return false
  }
}

/**
 * Mint a token: HMAC(random || expiry, secret). The token carries its own
 * expiry so we don't need server-side session storage. Verification uses
 * constant-time compare.
 */
export function mintToken(secret: Buffer, ttlSeconds = COOKIE_MAX_AGE_SECONDS): string {
  const nonce = randomBytes(16)
  const expiry = Math.floor(Date.now() / 1000) + ttlSeconds
  const expiryBuf = Buffer.alloc(8)
  expiryBuf.writeBigInt64BE(BigInt(expiry))
  const payload = Buffer.concat([nonce, expiryBuf])
  const sig = createHmac('sha256', secret).update(payload).digest()
  return Buffer.concat([payload, sig]).toString('base64url')
}

export function verifyToken(secret: Buffer, token: string): boolean {
  let buf: Buffer
  try {
    buf = Buffer.from(token, 'base64url')
  } catch {
    return false
  }
  if (buf.length !== 16 + 8 + 32) return false
  const payload = buf.subarray(0, 24)
  const sig = buf.subarray(24)
  const expected = createHmac('sha256', secret).update(payload).digest()
  if (sig.length !== expected.length) return false
  if (!timingSafeEqual(sig, expected)) return false
  const expiry = Number(payload.readBigInt64BE(16))
  return Math.floor(Date.now() / 1000) < expiry
}

// ── Login rate limiting ───────────────────────────────────────────────────────
// In-memory token bucket per IP. Multi-instance behind a load balancer would
// need an external store; v0.3 ships single-instance.
const loginAttempts = new Map<string, { count: number; windowStart: number }>()

export function checkRateLimit(ip: string, now = Date.now()): boolean {
  const entry = loginAttempts.get(ip)
  if (!entry || now - entry.windowStart >= RATE_LIMIT_WINDOW_MS) {
    loginAttempts.set(ip, { count: 1, windowStart: now })
    return true
  }
  entry.count++
  return entry.count <= RATE_LIMIT_MAX
}

export function _resetRateLimit(): void {
  loginAttempts.clear()
}

// ── Cookie helpers ────────────────────────────────────────────────────────────

function setCookie(c: Context, value: string, isSecure: boolean): void {
  const parts = [
    `${COOKIE_NAME}=${value}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${COOKIE_MAX_AGE_SECONDS}`,
  ]
  if (isSecure) parts.push('Secure')
  c.header('Set-Cookie', parts.join('; '))
}

function clearCookie(c: Context, isSecure: boolean): void {
  const parts = [`${COOKIE_NAME}=`, 'Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=0']
  if (isSecure) parts.push('Secure')
  c.header('Set-Cookie', parts.join('; '))
}

export function readCookieToken(cookieHeader: string | undefined): string | undefined {
  if (!cookieHeader) return undefined
  for (const part of cookieHeader.split(';')) {
    const [k, v] = part.trim().split('=')
    if (k === COOKIE_NAME && v) return v
  }
  return undefined
}

// ── Hono middleware + handlers ────────────────────────────────────────────────

export interface AuthDeps {
  mode: AuthMode
  isSecure: boolean
  /** Origin of SGENT_PUBLIC_URL (e.g. `https://sgent.example.com`), if set. */
  publicOrigin?: string | undefined
}

// ── Origin check ──────────────────────────────────────────────────────────────
// Browsers attach cookies (SameSite=Lax) to requests from any page on the same
// site, and with no password there is no cookie at all. Without this check a
// preview (code the agent wrote, served from <id>-<port>.preview.<host>) or any
// other website could open /ws or call the API and drive the agent. Browsers
// always send Origin on WebSocket handshakes and cross-origin requests and
// pages can't forge it, so only Sgent's own pages are let through.

const isLocalHostname = (h: string): boolean => {
  const host = h.replace(/^\[|\]$/g, '').toLowerCase()
  // Exact names only: *.localhost are preview hosts.
  return host === 'localhost' || host === '::1' || /^127(\.\d{1,3}){3}$/.test(host)
}

/**
 * May a request carrying this Origin use the API or the WebSocket?
 * - No Origin: not sent by a browser page (curl, scripts) → allowed.
 * - The public URL's origin → allowed (also covers proxies that rewrite Host).
 * - Same host as the request (the page was served by this server) → allowed,
 *   but without a password only for local or public host names, so a
 *   DNS-rebinding page (evil.example resolving to 127.0.0.1) is refused.
 * - Anything else (previews, other sites, `null`) → refused.
 */
export function isAllowedOrigin(deps: AuthDeps, origin: string | undefined, host: string | undefined): boolean {
  if (origin === undefined) return true
  let o: URL
  try {
    o = new URL(origin)
  } catch {
    return false
  }
  if (o.protocol !== 'http:' && o.protocol !== 'https:') return false
  if (deps.publicOrigin && o.origin === deps.publicOrigin) return true
  if (!host || o.host.toLowerCase() !== host.trim().toLowerCase()) return false
  if (deps.mode.kind === 'password') return true
  const publicHost = deps.publicOrigin ? new URL(deps.publicOrigin).hostname : undefined
  return isLocalHostname(o.hostname) || o.hostname === publicHost
}

/** Middleware: refuse /api/* requests from pages that aren't Sgent's own. */
export function originMiddleware(deps: AuthDeps): MiddlewareHandler {
  return async (c, next) => {
    if (!isAllowedOrigin(deps, c.req.header('Origin'), c.req.header('Host'))) {
      return c.json({ error: 'forbidden origin' }, 403)
    }
    return next()
  }
}

/** Middleware: reject /api/* without a valid cookie when in password mode.
 *  Open paths bypass: `/api/login`, `/api/me`, `/api/health`. */
export function authMiddleware(deps: AuthDeps): MiddlewareHandler {
  const open = new Set(['/api/login', '/api/me', '/api/health'])
  return async (c, next) => {
    if (deps.mode.kind === 'none') return next()
    const path = new URL(c.req.url).pathname
    if (!path.startsWith('/api/')) return next()
    if (open.has(path)) return next()

    const token = readCookieToken(c.req.header('Cookie'))
    if (!token || !verifyToken(deps.mode.secret, token)) {
      return c.json({ error: 'unauthorized' }, 401)
    }
    return next()
  }
}

export function loginHandler(deps: AuthDeps): (c: Context) => Promise<Response> {
  return async (c) => {
    const ip = c.req.header('X-Forwarded-For')?.split(',')[0]?.trim() ?? '127.0.0.1'
    if (!checkRateLimit(ip)) {
      return c.json({ error: 'too many attempts' }, 429)
    }

    let body: unknown
    try {
      body = await c.req.json()
    } catch {
      return c.json({ error: 'invalid json' }, 400)
    }
    const password = (body as { password?: unknown })?.password
    if (typeof password !== 'string') {
      return c.json({ error: 'password required' }, 400)
    }

    if (deps.mode.kind === 'none') {
      // login is meaningless in `none` mode; respond OK without setting a cookie
      return c.json({ ok: true, authMode: 'none' })
    }

    const candidate = hashPassword(password, deps.mode.secret)
    if (
      candidate.length !== deps.mode.passwordHash.length ||
      !timingSafeEqual(candidate, deps.mode.passwordHash)
    ) {
      return c.json({ error: 'invalid password' }, 401)
    }

    const token = mintToken(deps.mode.secret)
    setCookie(c, token, deps.isSecure)
    return c.json({ ok: true, authMode: 'password' })
  }
}

export function logoutHandler(deps: AuthDeps): (c: Context) => Response {
  return (c) => {
    clearCookie(c, deps.isSecure)
    return c.json({ ok: true })
  }
}

export function meHandler(deps: AuthDeps): (c: Context) => Response {
  return (c) => {
    if (deps.mode.kind === 'none') {
      return c.json({ authenticated: true, kind: 'none' })
    }
    const token = readCookieToken(c.req.header('Cookie'))
    const authenticated = !!token && verifyToken(deps.mode.secret, token)
    return c.json({ authenticated, kind: 'password' })
  }
}

/** WebSocket upgrade auth: returns true if the cookie is valid (or auth=none). */
export function isAuthorizedForWs(deps: AuthDeps, cookieHeader: string | undefined): boolean {
  if (deps.mode.kind === 'none') return true
  const token = readCookieToken(cookieHeader)
  return !!token && verifyToken(deps.mode.secret, token)
}

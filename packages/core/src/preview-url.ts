// Every preview is served from its own origin: `<session>-<port>.<base host>`.
// Path-based URLs (`/preview/<session>/<port>/`) can't host frameworks that
// load assets from root-relative paths (Next.js `/_next/*`, Vite `/@vite/*`):
// those requests escape the prefix. A dedicated host keeps them in scope.
//
// SGENT_PREVIEW_BASE_URL sets the scheme, base host and port. Without it the
// base is `preview.<host of SGENT_PUBLIC_URL>` (Compose: previews on the app's
// own port), else `preview.localhost:<CADDY_HTTP_PORT>`. Both defaults work
// locally with no DNS setup because browsers resolve `*.localhost` to
// loopback; a hosted install points it at a wildcard domain, e.g.
// https://preview.example.com.

/** SGENT_PUBLIC_URL — the address users open the app at — or null if unset or not a URL. */
export function publicUrlFromEnv(env: NodeJS.ProcessEnv = process.env): URL | null {
  const raw = env['SGENT_PUBLIC_URL']?.trim()
  if (!raw) return null
  try {
    const u = new URL(raw)
    return u.protocol === 'http:' || u.protocol === 'https:' ? u : null
  } catch {
    return null
  }
}

function previewBase(): URL {
  const explicit = process.env['SGENT_PREVIEW_BASE_URL']?.trim()
  if (explicit) return new URL(explicit)
  const pub = publicUrlFromEnv()
  if (pub) return new URL(`${pub.protocol}//preview.${pub.hostname}${pub.port ? `:${pub.port}` : ''}`)
  // Follows CADDY_HTTP_PORT so moving the preview listener doesn't also
  // require setting SGENT_PREVIEW_BASE_URL.
  const port = process.env['CADDY_HTTP_PORT']?.trim() || '8080'
  return new URL(`http://preview.localhost:${port}`)
}

/** Hostname a preview is served on (what the reverse proxy matches). */
export function previewHostname(sessionId: string, port: number): string {
  return `${sessionId}-${port}.${previewBase().hostname}`
}

/** Absolute URL the user opens to see a preview. */
export function previewUrl(sessionId: string, port: number): string {
  const base = previewBase()
  return `${base.protocol}//${previewHostname(sessionId, port)}${base.port ? `:${base.port}` : ''}/`
}

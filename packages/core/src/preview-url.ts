// Every preview is served from its own origin: `<session>-<port>.<base host>`.
// Path-based URLs (`/preview/<session>/<port>/`) can't host frameworks that
// load assets from root-relative paths (Next.js `/_next/*`, Vite `/@vite/*`):
// those requests escape the prefix. A dedicated host keeps them in scope.
//
// SGENT_PREVIEW_BASE_URL sets the scheme, base host and port. The default works
// locally with no DNS setup because browsers resolve `*.localhost` to loopback;
// a hosted install points it at a wildcard domain, e.g. https://preview.example.com.

const DEFAULT_BASE_URL = 'http://preview.localhost:8080'

function previewBase(): URL {
  return new URL(process.env['SGENT_PREVIEW_BASE_URL'] || DEFAULT_BASE_URL)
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

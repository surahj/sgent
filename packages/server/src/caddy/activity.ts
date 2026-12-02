// Preview traffic goes browser → Caddy → container and never touches the
// backend, so on its own it doesn't count as session activity: someone using
// their app in the preview for 10 minutes had the container hibernated under
// them. Caddy's per-host request counters (admin /metrics) fill the gap.

const SESSION_HOST = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})-\d+\./
const REQUESTS_LINE = /^caddy_http_requests_total\{([^}]*)\}\s+([0-9.e+]+)\s*$/

/** Total preview requests per session id, from Prometheus text. */
export function previewRequestsBySession(metrics: string): Map<string, number> {
  const totals = new Map<string, number>()
  for (const line of metrics.split('\n')) {
    const m = REQUESTS_LINE.exec(line)
    if (!m) continue
    const host = /(?:^|,)host="([^"]*)"/.exec(m[1]!)?.[1]
    const sessionId = host ? SESSION_HOST.exec(host)?.[1] : undefined
    if (!sessionId) continue
    totals.set(sessionId, (totals.get(sessionId) ?? 0) + Number(m[2]))
  }
  return totals
}

/**
 * Poll Caddy's request counters and report sessions whose previews got
 * requests since the last poll. Returns a stop function.
 */
export function watchPreviewActivity(opts: {
  fetchMetrics: () => Promise<string | null>
  onActive: (sessionId: string) => void
  intervalMs?: number
}): { stop: () => void; poll: () => Promise<void> } {
  const seen = new Map<string, number>()
  const poll = async () => {
    const text = await opts.fetchMetrics().catch(() => null)
    if (text === null) return
    for (const [sessionId, total] of previewRequestsBySession(text)) {
      // Any change is new traffic: a rise, or a reset (Caddy restarted)
      // followed by requests.
      if (total > 0 && total !== (seen.get(sessionId) ?? 0)) opts.onActive(sessionId)
      seen.set(sessionId, total)
    }
  }
  const timer = setInterval(() => { void poll() }, opts.intervalMs ?? 30_000)
  timer.unref?.()
  return { stop: () => clearInterval(timer), poll }
}

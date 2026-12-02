import { describe, expect, it } from 'bun:test'
import { previewRequestsBySession, watchPreviewActivity } from '../activity.js'

const A = '11111111-2222-3333-4444-555555555555'
const B = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'

// Shape copied from Caddy 2.11's /metrics with per_host + observe_catchall_hosts.
function metrics(counts: Record<string, number>): string {
  return [
    '# HELP caddy_http_requests_total Counter of HTTP(S) requests made.',
    '# TYPE caddy_http_requests_total counter',
    ...Object.entries(counts).map(([host, n]) => `caddy_http_requests_total{handler="reverse_proxy",host="${host}",server="sgent_previews"} ${n}`),
    'caddy_http_request_duration_seconds_count{handler="reverse_proxy",host="x"} 99',
  ].join('\n')
}

describe('previewRequestsBySession', () => {
  it('sums requests per session across ports and handlers, ignoring other hosts', () => {
    const text = metrics({
      [`${A}-3000.preview.localhost:8080`]: 4,
      [`${A}-5173.preview.localhost:8080`]: 2,
      [`${B}-3000.preview.example.com`]: 1,
      '_other': 7,
      'localhost:8080': 3,
    }) + `\ncaddy_http_requests_total{handler="static_response",host="${A}-3000.preview.localhost:8080",server="sgent_previews"} 1`
    expect([...previewRequestsBySession(text)]).toEqual([[A, 7], [B, 1]])
  })

  it('returns nothing for empty or unrelated text', () => {
    expect(previewRequestsBySession('').size).toBe(0)
    expect(previewRequestsBySession('not prometheus at all').size).toBe(0)
  })
})

describe('watchPreviewActivity', () => {
  function watcher(responses: Array<string | null | Error>) {
    const active: string[] = []
    let i = 0
    const w = watchPreviewActivity({
      fetchMetrics: async () => {
        const r = responses[Math.min(i++, responses.length - 1)]!
        if (r instanceof Error) throw r
        return r
      },
      onActive: (id) => active.push(id),
      intervalMs: 60_000,
    })
    return { w, active }
  }

  it('reports a session only when its request count changes', async () => {
    const host = `${A}-3000.preview.localhost:8080`
    const { w, active } = watcher([metrics({ [host]: 3 }), metrics({ [host]: 3 }), metrics({ [host]: 5 })])
    await w.poll()
    await w.poll()
    await w.poll()
    w.stop()
    expect(active).toEqual([A, A])
  })

  it('treats a counter reset (Caddy restarted) followed by traffic as activity', async () => {
    const host = `${A}-3000.preview.localhost:8080`
    const { w, active } = watcher([metrics({ [host]: 9 }), metrics({ [host]: 2 })])
    await w.poll()
    await w.poll()
    w.stop()
    expect(active).toEqual([A, A])
  })

  it('survives Caddy being down or erroring', async () => {
    const { w, active } = watcher([null, new Error('ECONNREFUSED'), metrics({ [`${A}-3000.preview.localhost:8080`]: 1 })])
    await w.poll()
    await w.poll()
    await w.poll()
    w.stop()
    expect(active).toEqual([A])
  })
})

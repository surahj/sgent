import { z } from 'zod'
import type { AgentEvent } from '@sgent/core'

// Server → client envelope. `agent` wraps the loop's AgentEvent so the
// browser sees a single discriminated union for everything that streams.
//
// Event ordering on the wire: every event published via the fanout is sent as
// `{ ...event, eventId }`. The eventId is monotonic per-session; clients use
// it for `?since=<n>` reconnect replay. `hello` and `pong` are not fanout
// events (they're per-connection control), so they don't carry an eventId.
export type ServerEvent =
  | { type: 'agent'; event: AgentEvent }
  | { type: 'permission:prompt'; promptId: string; tool: string; input: unknown; reason: string; serverStartedAt: number }
  | { type: 'file:changed'; path: string; mtime: number }
  | { type: 'pty:opened'; ptyId: string; pid: number }
  | { type: 'pty:output'; ptyId: string; data: string }
  | { type: 'pty:exit'; ptyId: string; exitCode: number | null }
  | { type: 'pty:error'; ptyId: string; message: string }
  | { type: 'error'; message: string; recoverable: boolean }
  | { type: 'session:renamed'; sessionId: string; title: string }
  | { type: 'session:cleared'; sessionId: string }

// Per-connection control messages — sent directly on the socket, not via fanout.
export type ControlEvent =
  | { type: 'hello'; sessionId: string; lastEventId: number; serverStartedAt: number }
  | { type: 'pong' }

// What clients see on the wire: a fanout event with assigned eventId, OR a
// control event with no eventId. The discriminator `type` is sufficient.
export type WireEvent = (ServerEvent & { eventId: number }) | ControlEvent

// Client → server commands. Validated with Zod on every message — unknown
// shapes drop with a recoverable error reply.
export const clientCommandSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('user:message'), content: z.string().min(1).max(50_000) }),
  z.object({ type: z.literal('agent:abort') }),
  z.object({
    type: z.literal('permission:decision'),
    promptId: z.string().min(1),
    decision: z.enum(['once', 'session', 'always', 'deny']),
    pattern: z.string().optional(),
  }),
  z.object({
    type: z.literal('pty:open'),
    ptyId: z.string().min(1).max(64),
    cols: z.number().int().positive().max(1000),
    rows: z.number().int().positive().max(1000),
    cwd: z.string().optional(),
  }),
  z.object({ type: z.literal('pty:input'), ptyId: z.string().min(1), data: z.string() }),
  z.object({
    type: z.literal('pty:resize'),
    ptyId: z.string().min(1),
    cols: z.number().int().positive().max(1000),
    rows: z.number().int().positive().max(1000),
  }),
  z.object({ type: z.literal('pty:close'), ptyId: z.string().min(1) }),
  z.object({ type: z.literal('ping') }),
])

export type ClientCommand = z.infer<typeof clientCommandSchema>

export function parseClientCommand(raw: string): { ok: true; cmd: ClientCommand } | { ok: false; error: string } {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { ok: false, error: 'malformed JSON' }
  }
  const result = clientCommandSchema.safeParse(parsed)
  if (!result.success) {
    return { ok: false, error: result.error.issues[0]?.message ?? 'invalid command shape' }
  }
  return { ok: true, cmd: result.data }
}

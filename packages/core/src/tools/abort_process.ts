import { z } from 'zod'
import type { Tool } from '../types.js'

const schema = z.object({
  name: z.string().min(1).describe('Name of the process to stop (as supplied to start_dev_server)'),
})

type Input = z.infer<typeof schema>
type Output = { name: string; wasRunning: boolean }

const DESCRIPTION = `Stop a named process that was started by start_dev_server or run_command.

Sends SIGTERM to the process. Idempotent — safe to call even if the process
has already exited (ESRCH is treated as success).`

export const abortProcessTool: Tool<Input, Output> = {
  name: 'abort_process',
  description: DESCRIPTION,
  inputSchema: schema,

  call: async (input, ctx) => {
    if (!ctx.rpcClient) return { ok: false, error: 'No RPC client available' }

    const proc = ctx.processManager?.get(input.name)
    const wasRunning = proc ? (proc.status === 'running' || proc.status === 'starting') : false

    if (proc) {
      ctx.processManager!.updateStatus(input.name, 'stopped')
      if (wasRunning && proc.port !== undefined) {
        ctx.emitEvent?.({ type: 'preview:unavailable', sessionId: ctx.sessionId ?? '', port: proc.port, reason: 'stopped' })
      }
    }

    // Nothing to kill if we never started it. Treat as idempotent success.
    if (!proc) return { ok: true, value: { name: input.name, wasRunning: false } }

    const result = await ctx.rpcClient.call<{ killed: boolean }>('abort_process', {
      pid: proc.pid,
      ptyId: proc.ptyId,
    })

    // ESRCH = process already gone — idempotent success
    if (!result.ok && (result.error?.includes('ESRCH') ?? false)) {
      return { ok: true, value: { name: input.name, wasRunning } }
    }

    return result.ok
      ? { ok: true, value: { name: input.name, wasRunning } }
      : { ok: false, error: result.error ?? 'abort_process RPC failed' }
  },

  isConcurrencySafe: () => false,
  isReadOnly: () => false,
  checkPermissions: () => 'allow',
}

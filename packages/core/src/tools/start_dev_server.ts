import { z } from 'zod'
import { previewUrl } from '../preview-url.js'
import type { SandboxContext, Tool } from '../types.js'

const PORT_PATTERNS: RegExp[] = [
  /:(\d{4,5})\b/,
  /listening on.*?:(\d{4,5})/i,
  /ready\s+(?:on|at)\s+.*?:(\d{4,5})/i,
  /started.*?:(\d{4,5})/i,
  /port\s+(\d{4,5})/i,
  /localhost:(\d{4,5})/i,
]

const PORT_DETECT_TIMEOUT_MS = 30_000
const MAX_CRASH_RESTARTS = 3

const schema = z.object({
  name: z.string().min(1).describe('Unique name for this process (reference with abort_process)'),
  command: z.string().min(1).describe('Command to run (e.g. "npm run dev")'),
  cwd: z.string().optional().describe('Working directory inside sandbox (default: /workspace)'),
  port: z.number().int().min(1024).max(65535).optional().describe('Expected port — skips stdout detection if provided'),
})

type Input = z.infer<typeof schema>
type Output = { name: string; port: number; url: string }

const DESCRIPTION = `Start a long-lived development server inside the sandbox.

Waits up to 30 s for the server to open a port (detected from stdout patterns
such as ":3000", "listening on 8080", "ready at http://localhost:5173"). Stdout
is streamed to the terminal while waiting so framework errors appear immediately.

Emits a preview:available event that opens the preview pane in the UI.

Use abort_process to stop the server by name.`

export const startDevServerTool: Tool<Input, Output> = {
  name: 'start_dev_server',
  description: DESCRIPTION,
  inputSchema: schema,

  call: async (input, ctx) => {
    if (!ctx.rpcClient) return { ok: false, error: 'No RPC client available' }
    if (!ctx.processManager) return { ok: false, error: 'No process manager available' }

    const existing = ctx.processManager.get(input.name)
    if (existing && (existing.status === 'starting' || existing.status === 'running')) {
      return {
        ok: false,
        error: `Process "${input.name}" is already running on port ${existing.port ?? 'unknown'}`,
      }
    }

    const startResult = await ctx.rpcClient.call<{ ptyId: string; pid: number }>('start_dev_server', {
      name: input.name,
      command: input.command,
      cwd: input.cwd ?? '/workspace',
    })
    if (!startResult.ok || !startResult.value) {
      return { ok: false, error: startResult.error ?? 'Failed to start process' }
    }

    const { ptyId, pid } = startResult.value
    ctx.processManager.register(input.name, pid, { ptyId })

    const portResult = await waitForPort(ctx, ptyId, input.name, input.port)
    if (!portResult.ok) {
      ctx.processManager.updateStatus(input.name, 'crashed')
      return { ok: false, error: portResult.error }
    }

    const { port } = portResult
    ctx.processManager.updatePort(input.name, port)
    ctx.processManager.updateStatus(input.name, 'running')

    const url = buildPreviewUrl(ctx.sessionId, port)
    ctx.emitEvent?.({ type: 'preview:available', sessionId: ctx.sessionId ?? '', port, url })

    setupCrashHandler(ctx, input, ptyId)

    return { ok: true, value: { name: input.name, port, url } }
  },

  isConcurrencySafe: () => false,
  isReadOnly: () => false,
  checkPermissions: () => 'allow',
}

function buildPreviewUrl(sessionId: string | undefined, port: number): string {
  return sessionId ? previewUrl(sessionId, port) : `http://localhost:${port}/`
}

export function detectPortFromLine(line: string): number | undefined {
  for (const pattern of PORT_PATTERNS) {
    const m = pattern.exec(line)
    if (m?.[1] !== undefined) {
      const port = parseInt(m[1], 10)
      if (port >= 1024 && port <= 65535) return port
    }
  }
}

function waitForPort(
  ctx: SandboxContext,
  ptyId: string,
  processName: string,
  hintPort?: number,
): Promise<{ ok: true; port: number } | { ok: false; error: string }> {
  if (hintPort !== undefined) {
    return Promise.resolve({ ok: true, port: hintPort })
  }

  return new Promise((resolve) => {
    let done = false
    let unsub: () => void = () => {}

    const timer = setTimeout(() => {
      if (done) return
      done = true
      unsub()
      resolve({ ok: false, error: `Timed out waiting for "${processName}" to open a port (30 s)` })
    }, PORT_DETECT_TIMEOUT_MS)

    unsub = ctx.rpcClient!.onPtyEvent((ev) => {
      if (done || ev.ptyId !== ptyId) return

      if (ev.kind === 'pty:exit') {
        done = true
        clearTimeout(timer)
        unsub()
        resolve({
          ok: false,
          error: `"${processName}" exited (code ${ev.exitCode ?? ev.signal}) before opening a port`,
        })
        return
      }

      if (ev.kind === 'pty:output') {
        const port = detectPortFromLine(ev.data)
        if (port !== undefined) {
          done = true
          clearTimeout(timer)
          unsub()
          resolve({ ok: true, port })
        }
      }
    })
  })
}

function setupCrashHandler(ctx: SandboxContext, input: Input, initialPtyId: string): void {
  if (!ctx.rpcClient || !ctx.processManager) return

  let currentPtyId = initialPtyId
  let unsub: () => void = () => {}
  // register() on restart drops the entry's port until it's re-detected, so
  // remember the last one we announced for the give-up event.
  let lastPort = ctx.processManager.get(input.name)?.port

  const restart = async () => {
    const proc = ctx.processManager!.get(input.name)
    if (!proc || proc.status === 'stopped') {
      unsub()
      return
    }

    ctx.processManager!.updateStatus(input.name, 'crashed')

    // Giving up: tell the UI and Caddy, or the preview URL silently 502s.
    const giveUp = () => {
      unsub()
      if (lastPort !== undefined) {
        ctx.emitEvent?.({ type: 'preview:unavailable', sessionId: ctx.sessionId ?? '', port: lastPort, reason: 'crashed' })
      }
    }

    if (proc.crashCount >= MAX_CRASH_RESTARTS) {
      giveUp()
      return
    }

    const startResult = await ctx.rpcClient!.call<{ ptyId: string; pid: number }>('start_dev_server', {
      name: input.name,
      command: input.command,
      cwd: input.cwd ?? '/workspace',
    })
    if (!startResult.ok || !startResult.value) {
      giveUp()
      return
    }

    currentPtyId = startResult.value.ptyId
    ctx.processManager!.register(input.name, startResult.value.pid, { ptyId: currentPtyId })

    const portResult = await waitForPort(ctx, currentPtyId, input.name, input.port)
    if (portResult.ok) {
      lastPort = portResult.port
      ctx.processManager!.updatePort(input.name, portResult.port)
      ctx.processManager!.updateStatus(input.name, 'running')
      const url = buildPreviewUrl(ctx.sessionId, portResult.port)
      ctx.emitEvent?.({ type: 'preview:available', sessionId: ctx.sessionId ?? '', port: portResult.port, url })
    }
  }

  unsub = ctx.rpcClient.onPtyEvent((ev) => {
    if (ev.kind !== 'pty:exit' || ev.ptyId !== currentPtyId) return
    restart().catch(() => {})
  })
}

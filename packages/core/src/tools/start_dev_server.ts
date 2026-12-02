import { z } from 'zod'
import { previewUrl } from '../preview-url.js'
import type { DevServerSpec, SandboxContext, Tool } from '../types.js'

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
const PROBE_INTERVAL_MS = 300
/** Output kept for failure messages — enough for a stack trace's head. */
const OUTPUT_TAIL_CHARS = 2_000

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
such as ":3000", "listening on 8080", "ready at http://localhost:5173", or —
when \`port\` is given — until that port accepts connections). Stdout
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
    ctx.processManager.register(input.name, pid, { ptyId, spec: specOf(input) })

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

function specOf(input: Input): DevServerSpec {
  const spec: DevServerSpec = { command: input.command }
  if (input.cwd !== undefined) spec.cwd = input.cwd
  if (input.port !== undefined) spec.port = input.port
  return spec
}

/**
 * Take over a dev server that is already running — after a backend restart,
 * the sandbox keeps its PTY alive and streams its events to the new RPC
 * connection. Registers it, announces its preview, and resumes crash restarts.
 */
export function adoptDevServer(
  ctx: SandboxContext,
  name: string,
  spec: DevServerSpec,
  live: { pid: number; ptyId: string; port: number },
): void {
  if (!ctx.processManager) return
  ctx.processManager.register(name, live.pid, { ptyId: live.ptyId, port: live.port, spec })
  ctx.processManager.updateStatus(name, 'running')
  const url = buildPreviewUrl(ctx.sessionId, live.port)
  ctx.emitEvent?.({ type: 'preview:available', sessionId: ctx.sessionId ?? '', port: live.port, url })
  setupCrashHandler(ctx, { name, ...spec }, live.ptyId)
}

/** Last lines of PTY output, without terminal escape codes. */
function tailOf(output: string): string {
  // eslint-disable-next-line no-control-regex
  const clean = output.replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]/g, '').replace(/\r/g, '').trim()
  return clean.length > OUTPUT_TAIL_CHARS ? `…${clean.slice(-OUTPUT_TAIL_CHARS)}` : clean
}

function withOutput(message: string, output: string): string {
  const tail = tailOf(output)
  return tail ? `${message}. Last output:\n${tail}` : `${message} (no output)`
}

/** Does something accept connections on `port` inside the sandbox? */
async function isListening(ctx: SandboxContext, port: number): Promise<boolean> {
  const res = await ctx.rpcClient!.call<{ exitCode: number | null }>('run_command', {
    command: `(exec 3<>/dev/tcp/127.0.0.1/${port}) 2>/dev/null`,
    timeout: 5_000,
  })
  return res.ok && res.value?.exitCode === 0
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
  return new Promise((resolve) => {
    let done = false
    let unsub: () => void = () => {}
    // Failures used to report only the exit code, so the agent couldn't see
    // why (missing dependency, syntax error, port in use).
    let output = ''

    // With a port hint, don't trust it blindly: announcing the preview before
    // the server listens loads the pane into a 502 (most visible when servers
    // are restarted automatically as a session wakes). Probe until it accepts.
    if (hintPort !== undefined) {
      const probe = async () => {
        while (!done) {
          if (await isListening(ctx, hintPort)) {
            if (done) return
            done = true
            clearTimeout(timer)
            unsub()
            resolve({ ok: true, port: hintPort })
            return
          }
          await new Promise((r) => setTimeout(r, PROBE_INTERVAL_MS))
        }
      }
      setTimeout(() => { void probe() }, 0)
    }

    const timer = setTimeout(() => {
      if (done) return
      done = true
      unsub()
      resolve({
        ok: false,
        error: withOutput(`Timed out waiting for "${processName}" to open a port (30 s)`, output),
      })
    }, PORT_DETECT_TIMEOUT_MS)

    unsub = ctx.rpcClient!.onPtyEvent((ev) => {
      if (done || ev.ptyId !== ptyId) return

      if (ev.kind === 'pty:exit') {
        done = true
        clearTimeout(timer)
        unsub()
        resolve({
          ok: false,
          error: withOutput(`"${processName}" exited (code ${ev.exitCode ?? ev.signal}) before opening a port`, output),
        })
        return
      }

      if (ev.kind === 'pty:output') {
        output = (output + ev.data).slice(-OUTPUT_TAIL_CHARS * 4)
        if (hintPort !== undefined) return // the probe decides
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
    // 'stopped' also drops it from the servers restarted after a restore.
    const giveUp = () => {
      unsub()
      ctx.processManager!.updateStatus(input.name, 'stopped')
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
    ctx.processManager!.register(input.name, startResult.value.pid, { ptyId: currentPtyId, spec: specOf(input) })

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

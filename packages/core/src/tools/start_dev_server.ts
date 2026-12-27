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

/**
 * Waiting for a dev server's port. Silence, not total time, is the failure:
 * `npx -y <pkg>` can spend a minute downloading while printing progress.
 * Tests shrink these.
 */
export const devServerTiming = {
  /** Give up after this long without any output. */
  idleMs: 30_000,
  /** And after this long in all, output or not. */
  maxMs: 180_000,
}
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

Waits for the server to open a port (detected from stdout patterns such as
":3000", "listening on 8080", "ready at http://localhost:5173", or — when
\`port\` is given — until that port accepts connections): as long as it keeps
printing, up to 3 minutes; 30 s of silence counts as a hang. A server that
times out is stopped, so its port is free for the next attempt. Stdout is
streamed to the terminal while waiting so framework errors appear immediately.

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
      if (portResult.timedOut) {
        // Still running: stop it, or it keeps the port with no preview and the
        // next attempt on that port fails (seen with a slow `npx` download).
        await stopProcess(ctx, pid, ptyId)
        ctx.processManager.updateStatus(input.name, 'stopped')
        return { ok: false, error: `${portResult.error}\nStopped "${input.name}" so it doesn't hold the port; start it again, or pass \`port\` if it prints none.` }
      }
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
  // Runs a command: asks in Ask first / Auto-edit like run_command does.
  checkPermissions: () => 'passthrough',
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

// CSI (colors, cursor moves) and OSC (titles, links) escape sequences.
// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b[@-_]/g

/** Text as a terminal shows it: without escape sequences. */
export function stripAnsi(text: string): string {
  return text.replace(ANSI, '')
}

/**
 * Port from one line of output. Dev servers run in a PTY, so most color it:
 * http-server prints `http://127.0.0.1:` ESC[32m `3000`, Vite bolds the port;
 * matching the raw text missed both (v1.0 acceptance).
 */
export function detectPortFromLine(line: string): number | undefined {
  const plain = stripAnsi(line)
  for (const pattern of PORT_PATTERNS) {
    const m = pattern.exec(plain)
    if (m?.[1] !== undefined) {
      const port = parseInt(m[1], 10)
      if (port >= 1024 && port <= 65535) return port
    }
  }
}

type PortResult = { ok: true; port: number } | { ok: false; error: string; timedOut?: boolean }

function waitForPort(
  ctx: SandboxContext,
  ptyId: string,
  processName: string,
  hintPort?: number,
): Promise<PortResult> {
  return new Promise((resolve) => {
    let done = false
    let unsub: () => void = () => {}
    let idleTimer: ReturnType<typeof setTimeout> | undefined
    let capTimer: ReturnType<typeof setTimeout> | undefined
    // Failures used to report only the exit code, so the agent couldn't see
    // why (missing dependency, syntax error, port in use).
    let output = ''
    let partial = '' // output after the last line break
    const startedAt = Date.now()

    const finish = (result: PortResult) => {
      if (done) return
      done = true
      clearTimeout(idleTimer)
      clearTimeout(capTimer)
      unsub()
      resolve(result)
    }
    const timeOut = (why: string) =>
      finish({ ok: false, timedOut: true, error: withOutput(`Timed out waiting for "${processName}" to open a port (${why})`, output) })
    // Restarted by every chunk of output: a slow but busy start is fine.
    const armIdle = () => {
      clearTimeout(idleTimer)
      idleTimer = setTimeout(() => timeOut(`no output for ${Math.round(devServerTiming.idleMs / 1000)} s`), devServerTiming.idleMs)
    }
    armIdle()
    capTimer = setTimeout(() => timeOut(`no port after ${Math.round((Date.now() - startedAt) / 1000)} s`), devServerTiming.maxMs)

    // With a port hint, don't trust it blindly: announcing the preview before
    // the server listens loads the pane into a 502 (most visible when servers
    // are restarted automatically as a session wakes). Probe until it accepts.
    if (hintPort !== undefined) {
      const probe = async () => {
        while (!done) {
          if (await isListening(ctx, hintPort)) {
            finish({ ok: true, port: hintPort })
            return
          }
          await new Promise((r) => setTimeout(r, PROBE_INTERVAL_MS))
        }
      }
      setTimeout(() => { void probe() }, 0)
    }

    unsub = ctx.rpcClient!.onPtyEvent((ev) => {
      if (done || ev.ptyId !== ptyId) return

      if (ev.kind === 'pty:exit') {
        finish({
          ok: false,
          error: withOutput(`"${processName}" exited (code ${ev.exitCode ?? ev.signal}) before opening a port`, output),
        })
        return
      }

      if (ev.kind === 'pty:output') {
        output = (output + ev.data).slice(-OUTPUT_TAIL_CHARS * 4)
        armIdle()
        if (hintPort !== undefined) return // the probe decides
        // A chunk can end mid-number ("…:300" + "0"): read whole lines, and
        // the unfinished one only once it doesn't end in a digit.
        const lines = (partial + ev.data).split(/\r\n|\n|\r/)
        partial = (lines.pop() ?? '').slice(-OUTPUT_TAIL_CHARS)
        if (!/\d$/.test(stripAnsi(partial))) lines.push(partial)
        for (const line of lines) {
          const port = detectPortFromLine(line)
          if (port !== undefined) { finish({ ok: true, port }); return }
        }
      }
    })
    // An event delivered synchronously during subscribe finished us before
    // `unsub` was assigned: drop the subscription now.
    if (done) unsub()
  })
}

/** Stop a dev server that never opened its port. Best effort: it may be gone. */
async function stopProcess(ctx: SandboxContext, pid: number, ptyId: string): Promise<void> {
  try {
    await ctx.rpcClient?.call('abort_process', { pid, ptyId })
  } catch {
    // already exited
  }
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
    if (!portResult.ok && portResult.timedOut) {
      // Running but never opened its port: give up (unsubscribing first, so
      // the kill below isn't taken for another crash), then stop it.
      giveUp()
      await stopProcess(ctx, startResult.value.pid, currentPtyId)
      return
    }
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

import { spawn } from 'node:child_process'
import type { Handler, HandlerResult } from '../protocol.js'
import type { Workspace } from '../workspace.js'

export interface RunCommandConfig {
  defaultTimeoutMs: number
  maxOutputBytes: number
  /** Grace period between SIGTERM and SIGKILL on timeout. */
  killGraceMs: number
}

const DEFAULTS: RunCommandConfig = {
  defaultTimeoutMs: 120_000,
  maxOutputBytes: 1_048_576, // 1 MB cap to keep the RPC server's memory bounded
  killGraceMs: 5_000,
}

export function makeRunCommandHandler(
  ws: Workspace,
  config: Partial<RunCommandConfig> = {},
): Handler {
  const cfg: RunCommandConfig = { ...DEFAULTS, ...config }

  return async function runCommandHandler(input: unknown): Promise<HandlerResult> {
    if (typeof input !== 'object' || input === null) {
      return { ok: false, error: 'Invalid input: expected object' }
    }
    const o = input as Record<string, unknown>
    if (typeof o['command'] !== 'string') {
      return { ok: false, error: 'Invalid input: command must be string' }
    }
    const command = o['command']
    const timeout =
      typeof o['timeout'] === 'number' && o['timeout'] > 0 ? o['timeout'] : cfg.defaultTimeoutMs

    return new Promise((resolveResult) => {
      let child: ReturnType<typeof spawn>
      try {
        // detached: own process group, so timeout signals reach the whole
        // tree (bash AND whatever it spawned — npm, node, cargo), not just
        // the wrapping shell.
        child = spawn('bash', ['-c', command], {
          cwd: ws.root,
          stdio: ['ignore', 'pipe', 'pipe'],
          detached: true,
        })
      } catch (err) {
        resolveResult({ ok: false, error: err instanceof Error ? err.message : String(err) })
        return
      }

      const killTree = (sig: NodeJS.Signals) => {
        if (child.pid === undefined) return
        try {
          process.kill(-child.pid, sig) // negative pid = process group
        } catch {
          child.kill(sig) // group already gone; try the direct child
        }
      }

      let stdoutLen = 0
      let stderrLen = 0
      let truncated = false
      const stdoutChunks: Buffer[] = []
      const stderrChunks: Buffer[] = []

      const captureChunk = (chunks: Buffer[], lenRef: 'stdout' | 'stderr', d: Buffer) => {
        const currentLen = lenRef === 'stdout' ? stdoutLen : stderrLen
        const remaining = cfg.maxOutputBytes - (stdoutLen + stderrLen)
        if (remaining <= 0) {
          truncated = true
          return
        }
        if (d.byteLength > remaining) {
          chunks.push(d.subarray(0, remaining))
          truncated = true
        } else {
          chunks.push(d)
        }
        const added = Math.min(d.byteLength, remaining)
        if (lenRef === 'stdout') stdoutLen = currentLen + added
        else stderrLen = currentLen + added
      }

      child.stdout?.on('data', (d: Buffer) => captureChunk(stdoutChunks, 'stdout', d))
      child.stderr?.on('data', (d: Buffer) => captureChunk(stderrChunks, 'stderr', d))

      let timedOut = false
      let killTimer: NodeJS.Timeout | undefined
      const timer = setTimeout(() => {
        timedOut = true
        // SIGTERM first: gives npm/tar/compilers a chance to finish the file
        // they are writing. An immediate SIGKILL mid-extraction leaves
        // truncated native binaries that later crash with SIGBUS.
        killTree('SIGTERM')
        killTimer = setTimeout(() => killTree('SIGKILL'), cfg.killGraceMs)
      }, timeout)

      child.on('close', (code, signal) => {
        clearTimeout(timer)
        if (killTimer) clearTimeout(killTimer)
        const stdout = Buffer.concat(stdoutChunks).toString('utf8')
        const stderr = Buffer.concat(stderrChunks).toString('utf8')

        if (timedOut) {
          resolveResult({
            ok: false,
            error:
              `Command timed out after ${timeout}ms and was killed. ` +
              `If it was installing packages or writing files, the output may be ` +
              `incomplete — re-run it with a larger timeout before relying on the results.`,
          })
          return
        }
        if (signal) {
          resolveResult({ ok: false, error: `Command killed by signal ${signal}` })
          return
        }

        const value = {
          exitCode: code ?? null,
          stdout,
          stderr,
          truncated,
        }
        if (code === 0) {
          resolveResult({ ok: true, value })
        } else {
          resolveResult({
            ok: false,
            error: `Exit code ${code}${stderr ? `: ${stderr.trim()}` : ''}`,
          })
        }
      })

      child.on('error', (err) => {
        clearTimeout(timer)
        if (killTimer) clearTimeout(killTimer)
        resolveResult({ ok: false, error: err.message })
      })
    })
  }
}

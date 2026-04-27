import { spawn } from 'node:child_process'
import type { Handler, HandlerResult } from '../protocol.js'
import type { Workspace } from '../workspace.js'

export interface RunCommandConfig {
  defaultTimeoutMs: number
  maxOutputBytes: number
}

const DEFAULTS: RunCommandConfig = {
  defaultTimeoutMs: 30_000,
  maxOutputBytes: 1_048_576, // 1 MB cap to keep the RPC server's memory bounded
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
        child = spawn('bash', ['-c', command], {
          cwd: ws.root,
          stdio: ['ignore', 'pipe', 'pipe'],
        })
      } catch (err) {
        resolveResult({ ok: false, error: err instanceof Error ? err.message : String(err) })
        return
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
      const timer = setTimeout(() => {
        timedOut = true
        child.kill('SIGKILL')
      }, timeout)

      child.on('close', (code, signal) => {
        clearTimeout(timer)
        const stdout = Buffer.concat(stdoutChunks).toString('utf8')
        const stderr = Buffer.concat(stderrChunks).toString('utf8')

        if (timedOut) {
          resolveResult({ ok: false, error: `Command timed out after ${timeout}ms` })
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
        resolveResult({ ok: false, error: err.message })
      })
    })
  }
}

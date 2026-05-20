import { spawn } from 'node:child_process'
import type { Handler, HandlerResult } from '../protocol.js'
import type { Workspace } from '../workspace.js'

// Whitelist must stay in lockstep with the core tool's allowlist. The core
// tool validates first; this is defence in depth.
const ALLOWED_FLAGS = new Set([
  '--type', '-t',
  '--glob', '-g',
  '--max-count', '-m',
  '--case-sensitive', '-s',
  '--ignore-case', '-i',
  '--fixed-strings', '-F',
  '--word-regexp', '-w',
  // --no-follow + --null are hardcoded by the tool; we accept them here too.
  '--no-follow',
  '--null',
])

const DEFAULT_MAX_BYTES = 500_000

export function makeSearchTextHandler(ws: Workspace): Handler {
  return async function searchTextHandler(input: unknown): Promise<HandlerResult> {
    if (typeof input !== 'object' || input === null) {
      return { ok: false, error: 'Invalid input: expected object' }
    }
    const o = input as Record<string, unknown>

    const pattern = o['pattern']
    if (typeof pattern !== 'string' || pattern.length === 0) {
      return { ok: false, error: 'Invalid input: pattern must be non-empty string' }
    }

    const path = typeof o['path'] === 'string' && o['path'].length > 0 ? o['path'] : ws.root
    // Resolve into the workspace and refuse anything outside it.
    let resolved: string
    try {
      resolved = ws.resolve(path)
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }

    const rawFlags = Array.isArray(o['flags']) ? (o['flags'] as unknown[]) : []
    const flags: string[] = []
    for (let i = 0; i < rawFlags.length; i++) {
      const f = rawFlags[i]
      if (typeof f !== 'string') {
        return { ok: false, error: 'Invalid input: flags must be strings' }
      }
      if (f.startsWith('-') && !ALLOWED_FLAGS.has(f)) {
        return { ok: false, error: `Disallowed ripgrep flag: ${f}` }
      }
      flags.push(f)
    }

    const maxBytes =
      typeof o['maxBytes'] === 'number' && o['maxBytes'] > 0
        ? (o['maxBytes'] as number)
        : DEFAULT_MAX_BYTES

    // Always end with `--` separator before the pattern + path so user-supplied
    // values starting with `-` aren't reinterpreted as flags.
    const args = [...flags, '--', pattern, resolved]

    return new Promise<HandlerResult>((resolve) => {
      const child = spawn('rg', args, { stdio: ['ignore', 'pipe', 'pipe'] })

      const chunks: Buffer[] = []
      let total = 0
      let truncated = false
      let stderr = ''

      child.stdout.on('data', (chunk: Buffer) => {
        if (truncated) return
        total += chunk.length
        if (total > maxBytes) {
          truncated = true
          // Keep only up to the budget, then drop the rest.
          const remaining = maxBytes - (total - chunk.length)
          if (remaining > 0) chunks.push(chunk.subarray(0, remaining))
          try { child.kill('SIGTERM') } catch { /* already dead */ }
          return
        }
        chunks.push(chunk)
      })

      child.stderr.on('data', (chunk: Buffer) => {
        // Cap stderr to avoid OOM if ripgrep complains a lot. Surface the
        // first ~4 KB so the agent has a chance to fix its invocation.
        if (stderr.length < 4096) stderr += chunk.toString('utf8')
      })

      child.on('error', (err) => {
        resolve({
          ok: false,
          error: `ripgrep failed to start: ${err instanceof Error ? err.message : String(err)}`,
        })
      })

      child.on('close', (code, signal) => {
        // Exit code semantics (rg): 0 = matches, 1 = no matches, 2 = error.
        if (code === 2) {
          resolve({ ok: false, error: stderr.trim() || `ripgrep exited with code 2` })
          return
        }
        if (signal === 'SIGTERM' && truncated) {
          // We killed it because results exceeded budget — that's a successful
          // truncation, not an error.
        }
        const out = Buffer.concat(chunks).toString('utf8')
        resolve({
          ok: true,
          value: truncated ? `${out}\n[truncated at ${maxBytes} bytes]` : out,
        })
      })
    })
  }
}

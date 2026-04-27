import { stdin as input, stdout as output } from 'node:process'
import * as readline from 'node:readline/promises'
import {
  agentLoop,
  appendUserMessage,
  createProvider,
  createSandboxRegistry,
  createSession,
  SandboxOrchestrator,
  type AgentEvent,
  type Message,
  type SandboxContext,
  type Session,
} from '@sgent/core'

const rl = readline.createInterface({ input, output })

// Set during an agent run; rl.on('SIGINT') aborts via this when present.
let currentAbort: AbortController | null = null
// Set when the orchestrator is ready; rl.on('close') awaits its teardown.
let orchestrator: SandboxOrchestrator | null = null
let sessionId: string | null = null
let shuttingDown = false

rl.on('SIGINT', () => {
  if (currentAbort) {
    output.write('\n[abort signal sent]\n')
    currentAbort.abort()
  } else {
    rl.close()
  }
})

rl.on('close', async () => {
  if (shuttingDown) return
  shuttingDown = true
  output.write('\nshutting down container...\n')
  try {
    if (orchestrator && sessionId) await orchestrator.endSession(sessionId)
  } catch (err) {
    console.error('[cleanup error]', err instanceof Error ? err.message : err)
  }
  output.write('bye.\n')
  process.exit(0)
})

async function main() {
  const provider = createProvider()
  const registry = createSandboxRegistry()
  orchestrator = new SandboxOrchestrator()

  // Sweep any leaked containers from prior crashed runs
  try {
    const swept = await orchestrator.cleanupStale()
    if (swept > 0) console.log(`(swept ${swept} stale container${swept > 1 ? 's' : ''})`)
  } catch (err) {
    console.error('[startup] cleanupStale failed (Docker may be down):', err instanceof Error ? err.message : err)
    process.exit(1)
  }

  console.log('Sgent v0.2 — booting sandbox container...')
  sessionId = `cli-${Date.now()}-${process.pid}`
  let ctx: SandboxContext
  try {
    ctx = await orchestrator.startSession(sessionId)
  } catch (err) {
    console.error('[startup] failed to start session:', err instanceof Error ? err.message : err)
    console.error('Is the image built? Try: docker build -f docker/sandbox/Dockerfile -t sgent-sandbox:local .')
    process.exit(1)
  }

  console.log(
    `sandbox ready (port ${orchestrator.getHostPort(sessionId)}). Ctrl+C aborts current turn; Ctrl+D exits.\n`,
  )

  // Persistent message history across REPL prompts (different from v0.1).
  let history: Message[] = []

  while (true) {
    let promptText: string
    try {
      promptText = await rl.question('you › ')
    } catch {
      break
    }
    const trimmed = promptText.trim()
    if (!trimmed) continue

    // Build a session that carries forward existing history
    const session: Session = (() => {
      if (history.length === 0) return createSession(trimmed)
      const s = createSession('__placeholder__')
      s.messages = [...history]
      appendUserMessage(s, trimmed)
      return s
    })()

    const ac = new AbortController()
    currentAbort = ac
    ctx.abortSignal = ac.signal

    output.write('\nsgent › ')
    try {
      for await (const event of agentLoop({ session, provider, registry, ctx })) {
        renderEvent(event)
      }
      // Persist updated history for the next prompt
      history = session.messages
    } catch (err) {
      console.error('\n[fatal]', err instanceof Error ? err.message : err)
    } finally {
      currentAbort = null
    }
    output.write('\n')
  }
}

function renderEvent(event: AgentEvent): void {
  switch (event.type) {
    case 'text_delta':
      output.write(event.delta)
      return
    case 'tool_call_start':
      output.write(`\n[→ ${event.name}] `)
      return
    case 'tool_call_result': {
      if (!event.result.ok) {
        output.write(`✗ ${event.result.error ?? ''}`)
        return
      }
      // run_command returns a structured object; prettify it
      const v = event.result.value
      if (typeof v === 'string' && event.name === 'run_command') {
        // shouldn't happen with v0.2 sandbox tool, but guard
        output.write(`✓ ${v.trim().slice(0, 200)}`)
        return
      }
      if (event.name === 'run_command' && v && typeof v === 'object') {
        const r = v as { exitCode: number | null; stdout?: string; truncated?: boolean }
        const tail = r.stdout ? ` stdout: ${r.stdout.replace(/\n/g, '\\n').slice(0, 80)}` : ''
        output.write(`✓ exit=${r.exitCode}${tail}`)
        return
      }
      output.write('✓')
      return
    }
    case 'turn_end': {
      const u = event.usage
      const parts = [`in=${u.inputTokens}`, `out=${u.outputTokens}`]
      if (u.cacheCreationInputTokens) parts.push(`cache_write=${u.cacheCreationInputTokens}`)
      if (u.cacheReadInputTokens) parts.push(`cache_read=${u.cacheReadInputTokens}`)
      output.write(`\n  [turn ${event.turn}: ${parts.join(' ')}]`)
      return
    }
    case 'terminal':
      output.write(`\n[${event.reason.type}]\n`)
      return
    case 'turn_start':
    case 'tool_use_delta' as never:
      return
  }
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})

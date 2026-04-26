import * as readline from 'node:readline/promises'
import { stdin as input, stdout as output } from 'node:process'
import {
  agentLoop,
  createFakeFsRegistry,
  createProvider,
  createSession,
  type AgentEvent,
  type SandboxContext,
} from '@sgent/core'

const rl = readline.createInterface({ input, output })

// Tracks whether an agent is currently running. SIGINT during a run aborts
// the agent; SIGINT at an idle prompt exits.
let currentAbort: AbortController | null = null

// readline (with terminal: true) absorbs SIGINT and emits it here, so a
// process-level SIGINT listener would never fire. This is the right layer.
rl.on('SIGINT', () => {
  if (currentAbort) {
    output.write('\n[abort signal sent]\n')
    currentAbort.abort()
  } else {
    rl.close()
  }
})

// Triggered by Ctrl+D at an empty prompt (EOF) or by rl.close() above.
rl.on('close', () => {
  output.write('\nbye.\n')
  process.exit(0)
})

async function main() {
  const provider = createProvider()
  const registry = createFakeFsRegistry()
  const fakeFs = new Map<string, string>()

  console.log('Sgent v0.1 — type a prompt; Ctrl+C aborts current turn; Ctrl+D to exit\n')

  while (true) {
    let promptText: string
    try {
      promptText = await rl.question('you › ')
    } catch {
      // rl was closed (Ctrl+D, or our SIGINT-at-idle path)
      break
    }
    const trimmed = promptText.trim()
    if (!trimmed) continue

    const session = createSession(trimmed)
    const ac = new AbortController()
    currentAbort = ac

    const ctx: SandboxContext = {
      type: 'fake-fs',
      fakeFs,
      abortSignal: ac.signal,
    }

    output.write('\nsgent › ')
    try {
      for await (const event of agentLoop({ session, provider, registry, ctx })) {
        renderEvent(event)
      }
    } catch (err) {
      console.error('\n[fatal]', err instanceof Error ? err.message : err)
    } finally {
      currentAbort = null
    }

    if (fakeFs.size > 0) {
      console.log('\n── fake fs ──')
      for (const [path, content] of fakeFs) {
        const preview = content.length > 80 ? content.slice(0, 80) + '…' : content
        console.log(`  ${path}  (${content.length} bytes)\n    ${preview}`)
      }
      console.log('─────────────\n')
    } else {
      console.log()
    }
  }
}

function renderEvent(event: AgentEvent): void {
  switch (event.type) {
    case 'text_delta':
      output.write(event.delta)
      return
    case 'tool_call_start':
      output.write(`\n[${event.name}] `)
      return
    case 'tool_call_result':
      output.write(event.result.ok ? '✓' : `✗ ${event.result.error ?? ''}`)
      return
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

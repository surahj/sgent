import { describe, expect, it } from 'bun:test'
import { agentLoop } from '../loop.js'
import { createSession } from '../session.js'
import { createFakeFsRegistry } from '../../tools/fake-fs/index.js'
import type { AgentEvent, LLMProvider, ModelEvent, SandboxContext } from '../../types.js'

// Regression: tool cards showed `Input {}` for every call that didn't need a
// permission prompt — no event carried a call's arguments to the browser.

function scripted(turns: ModelEvent[][]): LLMProvider {
  let i = 0
  return {
    defaultModel: 'scripted',
    async *stream() {
      for (const ev of turns[i++] ?? []) yield ev
    },
  }
}

const stop: ModelEvent = { type: 'message_stop', usage: { inputTokens: 1, outputTokens: 1 } }

async function run(provider: LLMProvider): Promise<AgentEvent[]> {
  const ctx: SandboxContext = { type: 'fake-fs', fakeFs: new Map(), abortSignal: new AbortController().signal }
  const events: AgentEvent[] = []
  const loop = agentLoop({ session: createSession('go'), provider, registry: createFakeFsRegistry(), ctx })
  for (let r = await loop.next(); !r.done; r = await loop.next()) events.push(r.value)
  return events
}

describe('tool_call_input', () => {
  it('carries the parsed arguments between start and result', async () => {
    const events = await run(scripted([
      [
        { type: 'tool_use_start', id: 't1', name: 'write_file' },
        { type: 'tool_use_delta', id: 't1', jsonDelta: '{"path":"/a.txt",' },
        { type: 'tool_use_delta', id: 't1', jsonDelta: '"content":"hi"}' },
        { type: 'tool_use_stop', id: 't1' },
        stop,
      ],
      [{ type: 'text_delta', delta: 'done' }, stop],
    ]))

    const tool = events.filter((e) => e.type.startsWith('tool_call_'))
    expect(tool.map((e) => e.type)).toEqual(['tool_call_start', 'tool_call_input', 'tool_call_result'])
    expect(tool[1]).toEqual({ type: 'tool_call_input', id: 't1', name: 'write_file', input: { path: '/a.txt', content: 'hi' } })
  })

  it('is sent for every call in a parallel batch', async () => {
    const call = (id: string, path: string): ModelEvent[] => [
      { type: 'tool_use_start', id, name: 'read_file' },
      { type: 'tool_use_delta', id, jsonDelta: JSON.stringify({ path }) },
      { type: 'tool_use_stop', id },
    ]
    const events = await run(scripted([[...call('a', '/x'), ...call('b', '/y'), stop], [stop]]))
    const inputs = events.filter((e) => e.type === 'tool_call_input')
    expect(inputs.map((e) => (e as { input: unknown }).input)).toEqual([{ path: '/x' }, { path: '/y' }])
  })
})

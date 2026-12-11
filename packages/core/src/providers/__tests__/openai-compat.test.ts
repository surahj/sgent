import { describe, expect, it } from 'bun:test'
import type { Message, ModelEvent } from '../../types.js'
import {
  chunksToEvents,
  convertMessagesToOpenAI,
  type OpenAIChunk,
} from '../openai-compat.js'

// ── Helpers ───────────────────────────────────────────────────────────────────

async function collect(it: AsyncIterable<ModelEvent>): Promise<ModelEvent[]> {
  const out: ModelEvent[] = []
  for await (const ev of it) out.push(ev)
  return out
}

async function* fromArray(chunks: OpenAIChunk[]): AsyncIterable<OpenAIChunk> {
  for (const c of chunks) yield c
}

function textChunk(content: string, finish: string | null = null): OpenAIChunk {
  return {
    choices: [{ index: 0, delta: { content }, finish_reason: finish }],
  }
}

function toolCallChunk(
  idx: number,
  fields: { id?: string; name?: string; args?: string },
  finish: string | null = null,
): OpenAIChunk {
  const tc: {
    index: number
    id?: string
    type?: 'function'
    function?: { name?: string; arguments?: string }
  } = { index: idx }
  if (fields.id !== undefined) tc.id = fields.id
  if (fields.name !== undefined || fields.args !== undefined) {
    tc.function = {}
    if (fields.name !== undefined) tc.function.name = fields.name
    if (fields.args !== undefined) tc.function.arguments = fields.args
  }
  return {
    choices: [{ index: 0, delta: { tool_calls: [tc] }, finish_reason: finish }],
  }
}

// ── chunksToEvents ────────────────────────────────────────────────────────────

describe('chunksToEvents — text streaming', () => {
  it('emits text_delta for each chunk and a final message_stop', async () => {
    const events = await collect(
      chunksToEvents(
        fromArray([
          textChunk('Hel'),
          textChunk('lo'),
          textChunk(' world', 'stop'),
          { usage: { prompt_tokens: 10, completion_tokens: 3 } },
        ]),
      ),
    )
    expect(events).toEqual([
      { type: 'text_delta', delta: 'Hel' },
      { type: 'text_delta', delta: 'lo' },
      { type: 'text_delta', delta: ' world' },
      { type: 'message_stop', usage: { inputTokens: 10, outputTokens: 3 } },
    ])
  })

  it('skips empty content deltas', async () => {
    const events = await collect(
      chunksToEvents(
        fromArray([
          textChunk(''),
          textChunk('only this'),
          { usage: { prompt_tokens: 1, completion_tokens: 2 } },
        ]),
      ),
    )
    const texts = events.filter((e) => e.type === 'text_delta')
    expect(texts).toEqual([{ type: 'text_delta', delta: 'only this' }])
  })

  it('emits zero-usage message_stop when usage chunk is missing', async () => {
    const events = await collect(chunksToEvents(fromArray([textChunk('hi', 'stop')])))
    const stop = events[events.length - 1]
    expect(stop).toEqual({
      type: 'message_stop',
      usage: { inputTokens: 0, outputTokens: 0 },
    })
  })

  it('surfaces cached_tokens as cacheReadInputTokens', async () => {
    const events = await collect(
      chunksToEvents(
        fromArray([
          textChunk('x', 'stop'),
          {
            usage: {
              prompt_tokens: 100,
              completion_tokens: 1,
              prompt_tokens_details: { cached_tokens: 80 },
            },
          },
        ]),
      ),
    )
    const stop = events[events.length - 1] as Extract<ModelEvent, { type: 'message_stop' }>
    // inputTokens is the uncached part, as with Anthropic's input_tokens.
    expect(stop.usage).toEqual({
      inputTokens: 20,
      outputTokens: 1,
      cacheReadInputTokens: 80,
    })
  })
})

describe('chunksToEvents — tool calls', () => {
  it('emits start/delta/stop for a single tool call', async () => {
    const events = await collect(
      chunksToEvents(
        fromArray([
          toolCallChunk(0, { id: 'call_1', name: 'read_file' }),
          toolCallChunk(0, { args: '{"pa' }),
          toolCallChunk(0, { args: 'th":"/a.ts"}' }, 'tool_calls'),
          { usage: { prompt_tokens: 5, completion_tokens: 7 } },
        ]),
      ),
    )
    expect(events).toEqual([
      { type: 'tool_use_start', id: 'call_1', name: 'read_file' },
      { type: 'tool_use_delta', id: 'call_1', jsonDelta: '{"pa' },
      { type: 'tool_use_delta', id: 'call_1', jsonDelta: 'th":"/a.ts"}' },
      { type: 'tool_use_stop', id: 'call_1' },
      { type: 'message_stop', usage: { inputTokens: 5, outputTokens: 7 } },
    ])
  })

  it('handles parallel tool calls keyed by index', async () => {
    const events = await collect(
      chunksToEvents(
        fromArray([
          toolCallChunk(0, { id: 'call_a', name: 'read_file' }),
          toolCallChunk(1, { id: 'call_b', name: 'list_dir' }),
          toolCallChunk(0, { args: '{"path":"a"}' }),
          toolCallChunk(1, { args: '{"path":"."}' }, 'tool_calls'),
        ]),
      ),
    )
    const starts = events.filter((e) => e.type === 'tool_use_start')
    const stops = events.filter((e) => e.type === 'tool_use_stop')
    expect(starts).toEqual([
      { type: 'tool_use_start', id: 'call_a', name: 'read_file' },
      { type: 'tool_use_start', id: 'call_b', name: 'list_dir' },
    ])
    expect(stops.length).toBe(2)
    const stopIds = new Set(stops.map((s) => (s as Extract<ModelEvent, { type: 'tool_use_stop' }>).id))
    expect(stopIds).toEqual(new Set(['call_a', 'call_b']))
  })

  it('does not double-emit tool_use_start when id appears in only first chunk', async () => {
    const events = await collect(
      chunksToEvents(
        fromArray([
          toolCallChunk(0, { id: 'call_1', name: 'foo' }),
          toolCallChunk(0, { args: '{}' }, 'tool_calls'),
        ]),
      ),
    )
    const starts = events.filter((e) => e.type === 'tool_use_start')
    expect(starts.length).toBe(1)
  })

  it('emits tool_use_stop on finish_reason even without explicit stop chunk', async () => {
    const events = await collect(
      chunksToEvents(
        fromArray([
          toolCallChunk(0, { id: 'call_1', name: 'foo' }),
          toolCallChunk(0, { args: '{}' }, 'tool_calls'),
        ]),
      ),
    )
    expect(events.some((e) => e.type === 'tool_use_stop')).toBe(true)
  })
})

// ── convertMessagesToOpenAI ───────────────────────────────────────────────────

describe('convertMessagesToOpenAI', () => {
  it('prepends a system message when systemPrompt is provided', () => {
    const out = convertMessagesToOpenAI([], 'You are helpful')
    expect(out[0]).toEqual({ role: 'system', content: 'You are helpful' })
  })

  it('omits the system message when systemPrompt is empty', () => {
    const out = convertMessagesToOpenAI([], '')
    expect(out.length).toBe(0)
  })

  it('converts a plain user/assistant text exchange', () => {
    const messages: Message[] = [
      { role: 'user', content: [{ type: 'text', text: 'hi' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'hello' }] },
    ]
    const out = convertMessagesToOpenAI(messages, '')
    expect(out).toEqual([
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'hello' },
    ])
  })

  it('serialises assistant tool_use as tool_calls with stringified arguments', () => {
    const messages: Message[] = [
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'reading' },
          { type: 'tool_use', id: 'tc1', name: 'read_file', input: { path: '/a.ts' } },
        ],
      },
    ]
    const out = convertMessagesToOpenAI(messages, '') as Array<Record<string, unknown>>
    expect(out[0]).toEqual({
      role: 'assistant',
      content: 'reading',
      tool_calls: [
        {
          id: 'tc1',
          type: 'function',
          function: { name: 'read_file', arguments: JSON.stringify({ path: '/a.ts' }) },
        },
      ],
    })
  })

  it('emits empty assistant content when the turn is tool_use only', () => {
    const messages: Message[] = [
      {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'tc1', name: 'list_dir', input: {} }],
      },
    ]
    const out = convertMessagesToOpenAI(messages, '') as Array<Record<string, unknown>>
    expect(out[0]?.['content']).toBe('')
    expect(out[0]?.['tool_calls']).toBeDefined()
  })

  it('splits a tool_result user message into role:tool messages', () => {
    const messages: Message[] = [
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'tc1', content: 'file contents' },
          { type: 'tool_result', tool_use_id: 'tc2', content: 'oops', is_error: true },
        ],
      },
    ]
    const out = convertMessagesToOpenAI(messages, '')
    expect(out).toEqual([
      { role: 'tool', tool_call_id: 'tc1', content: 'file contents' },
      { role: 'tool', tool_call_id: 'tc2', content: '[error] oops' },
    ])
  })

  it('emits tool results BEFORE any user text in a mixed user message', () => {
    const messages: Message[] = [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'follow up' },
          { type: 'tool_result', tool_use_id: 'tc1', content: 'ok' },
        ],
      },
    ]
    const out = convertMessagesToOpenAI(messages, '') as Array<Record<string, unknown>>
    expect(out[0]?.['role']).toBe('tool')
    expect(out[1]?.['role']).toBe('user')
  })
})

import { describe, expect, it } from 'bun:test'
import type { CallModelOptions, LLMProvider, Message, ModelEvent } from '../../types.js'
import {
  COMPRESSION_HEADROOM_TOKENS,
  compress,
  estimateTokens,
  findSafeSplit,
  shouldCompress,
} from '../compressor.js'

// ── Mock provider helpers ─────────────────────────────────────────────────────

function fixedSummaryProvider(summary: string): LLMProvider {
  return {
    defaultModel: 'test-model',
    stream(_opts: CallModelOptions): AsyncIterable<ModelEvent> {
      return (async function* () {
        yield { type: 'text_delta', delta: summary } satisfies ModelEvent
        yield { type: 'message_stop', usage: { inputTokens: 0, outputTokens: 0 } } satisfies ModelEvent
      })()
    },
  }
}

function failingProvider(error: Error): LLMProvider {
  return {
    defaultModel: 'test-model',
    stream(_opts: CallModelOptions): AsyncIterable<ModelEvent> {
      return (async function* () {
        yield { type: 'error', error } satisfies ModelEvent
      })()
    },
  }
}

function emptyProvider(): LLMProvider {
  return {
    defaultModel: 'test-model',
    stream(_opts: CallModelOptions): AsyncIterable<ModelEvent> {
      return (async function* () {
        yield { type: 'message_stop', usage: { inputTokens: 0, outputTokens: 0 } } satisfies ModelEvent
      })()
    },
  }
}

function textMsg(role: 'user' | 'assistant', text: string): Message {
  return { role, content: [{ type: 'text', text }] }
}

function toolUseMsg(id: string, name: string, input: unknown): Message {
  return { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] }
}

function toolResultMsg(id: string, content: string): Message {
  return { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content }] }
}

const signal = new AbortController().signal
const baseOpts = (provider: LLMProvider) => ({
  provider,
  model: 'claude-sonnet-4-6',
  signal,
})

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('estimateTokens', () => {
  it('approximates chars/4 with 10 % safety margin', () => {
    const msgs = [textMsg('user', 'x'.repeat(400))]
    // 400 chars / 4 = 100, × 1.1 = 110.00…1 → ceil → 111 (we round up
    // for safety: better to over-estimate tokens than overflow the model).
    expect(estimateTokens(msgs)).toBe(111)
  })

  it('counts tool_use input JSON and tool_result content', () => {
    const msgs: Message[] = [
      toolUseMsg('a', 'read_file', { path: '/x'.repeat(50) }),
      toolResultMsg('a', 'y'.repeat(400)),
    ]
    expect(estimateTokens(msgs)).toBeGreaterThan(110)
  })

  it('is zero for an empty list', () => {
    expect(estimateTokens([])).toBe(0)
  })
})

describe('shouldCompress', () => {
  it('returns false well below the budget', () => {
    expect(shouldCompress([textMsg('user', 'hi')], 200_000)).toBe(false)
  })

  it('returns true when estimate exceeds contextWindow − headroom', () => {
    const huge = textMsg('user', 'x'.repeat(800_000)) // ~220k tokens
    expect(shouldCompress([huge], 200_000)).toBe(true)
  })

  it('threshold is contextWindow minus COMPRESSION_HEADROOM_TOKENS exactly', () => {
    // Construct messages whose estimate is 1 over the threshold.
    const window = 50_000
    const threshold = window - COMPRESSION_HEADROOM_TOKENS // 37000
    // chars needed: threshold tokens / 1.1 * 4 ≈ threshold * 3.636…
    const chars = Math.ceil((threshold + 1) / 1.1) * 4
    const msgs = [textMsg('user', 'x'.repeat(chars))]
    expect(shouldCompress(msgs, window)).toBe(true)
  })
})

describe('findSafeSplit', () => {
  it('returns 0 when conversation is shorter than the keep count', () => {
    const msgs = [textMsg('user', 'a'), textMsg('assistant', 'b')]
    expect(findSafeSplit(msgs, 4)).toBe(0)
  })

  it('aligns the split to a user-text message boundary', () => {
    const msgs: Message[] = [
      textMsg('user', 'one'),
      textMsg('assistant', 'two'),
      textMsg('user', 'three'),
      textMsg('assistant', 'four'),
      textMsg('user', 'five'),
      textMsg('assistant', 'six'),
    ]
    const split = findSafeSplit(msgs, 4)
    // Walking back from index 2 we land on a user text msg first.
    expect(msgs[split]?.role).toBe('user')
    expect(split).toBe(2)
  })

  it('refuses to start the suffix with a tool_result-only message', () => {
    const msgs: Message[] = [
      textMsg('user', 'do thing'),
      toolUseMsg('a', 'read_file', { path: '/x' }),
      toolResultMsg('a', 'file contents'),
      textMsg('assistant', 'done'),
      textMsg('user', 'next thing'),
    ]
    const split = findSafeSplit(msgs, 4)
    // Suffix must not begin at the tool_result; it walks back to the user text.
    expect(msgs[split]?.role).toBe('user')
    expect(msgs[split]?.content.every((c) => c.type !== 'tool_result')).toBe(true)
  })
})

describe('compress (happy path)', () => {
  it('summarises the prefix and keeps the tail when budget is comfortable', async () => {
    const msgs: Message[] = [
      textMsg('user', 'a'.repeat(200)),
      textMsg('assistant', 'b'.repeat(200)),
      textMsg('user', 'c'.repeat(200)),
      textMsg('assistant', 'd'.repeat(200)),
      textMsg('user', 'tail-user'),
      textMsg('assistant', 'tail-assistant'),
    ]
    const result = await compress(msgs, {
      ...baseOpts(fixedSummaryProvider('short summary')),
      contextWindow: 50_000,
    })
    expect(result.compressedCount).toBeGreaterThan(0)
    // Compressed message is first and is a user text containing the summary.
    expect(result.messages[0]?.role).toBe('user')
    const firstBlock = result.messages[0]?.content[0]
    expect(firstBlock?.type).toBe('text')
    if (firstBlock?.type === 'text') {
      expect(firstBlock.text).toContain('short summary')
      expect(firstBlock.text).toContain('<context_summary>')
    }
    // Tail is preserved verbatim.
    const tail = result.messages.slice(1)
    expect(tail.some((m) => m.content.some((b) => b.type === 'text' && b.text === 'tail-user'))).toBe(true)
  })

  it('returns the original messages untouched when nothing is safe to compress', async () => {
    const msgs = [textMsg('user', 'short')]
    const result = await compress(msgs, baseOpts(fixedSummaryProvider('unused')))
    expect(result.compressedCount).toBe(0)
    expect(result.messages).toEqual(msgs)
  })
})

describe('compress (fallback cascade)', () => {
  it('falls back to last-turn-only when the 4-msg tail does not fit', async () => {
    // window = 17 000 → budget = 4 000 tokens (≈ 14 545 chars).
    // The middle of the tail is huge; the LAST 2 messages are tiny. So:
    //   step 1 (summary + 4-msg tail) overflows
    //   step 2 (strip tool_results — none present) identical, overflows
    //   step 3 (summary + last 2 messages) fits
    const window = 17_000
    const msgs: Message[] = [
      textMsg('user', 'prefix1'.padEnd(500, 'a')),
      textMsg('assistant', 'prefix2'.padEnd(500, 'b')),
      textMsg('user', 'y'.repeat(8000)),
      textMsg('assistant', 'z'.repeat(8000)),
      textMsg('user', 'last-user'),
      textMsg('assistant', 'last-assistant'),
    ]
    const result = await compress(msgs, {
      ...baseOpts(fixedSummaryProvider('x')),
      contextWindow: window,
    })
    expect(result.compressedCount).toBe(4) // dropped 4 messages
    expect(result.messages).toHaveLength(3) // 1 summary + 2 last-turn
    const lastUser = result.messages[1]?.content[0]
    expect(lastUser?.type).toBe('text')
    if (lastUser?.type === 'text') expect(lastUser.text).toBe('last-user')
  })

  it('throws when even the last-turn-only attempt overflows', async () => {
    // Every message is enormous; nothing fits regardless of slicing.
    const huge = (label: string) => textMsg('user', `${label}-${'y'.repeat(10_000)}`)
    const msgs: Message[] = [
      huge('a'),
      textMsg('assistant', 'a' + 'y'.repeat(10_000)),
      huge('b'),
      textMsg('assistant', 'b' + 'y'.repeat(10_000)),
      huge('c'),
      textMsg('assistant', 'c' + 'y'.repeat(10_000)),
    ]
    await expect(
      compress(msgs, {
        ...baseOpts(fixedSummaryProvider('y'.repeat(10_000))),
        contextWindow: 1_000,
      }),
    ).rejects.toThrow(/exceeds budget|empty summary/)
  })
})

describe('compress (error paths)', () => {
  it('propagates provider error so the caller can trip the compression CB', async () => {
    const msgs: Message[] = [
      textMsg('user', 'a'.repeat(200)),
      textMsg('assistant', 'b'.repeat(200)),
      textMsg('user', 'c'),
      textMsg('assistant', 'd'),
      textMsg('user', 'e'),
      textMsg('assistant', 'f'),
    ]
    await expect(
      compress(msgs, baseOpts(failingProvider(new Error('429 rate limit')))),
    ).rejects.toThrow('429 rate limit')
  })

  it('throws on empty summary (provider returned no text)', async () => {
    const msgs: Message[] = [
      textMsg('user', 'a'.repeat(200)),
      textMsg('assistant', 'b'.repeat(200)),
      textMsg('user', 'c'),
      textMsg('assistant', 'd'),
      textMsg('user', 'e'),
      textMsg('assistant', 'f'),
    ]
    await expect(compress(msgs, baseOpts(emptyProvider()))).rejects.toThrow(/empty summary/)
  })
})

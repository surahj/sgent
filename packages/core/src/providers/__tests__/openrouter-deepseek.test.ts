import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import { z } from 'zod'
import type { LLMProvider, ModelEvent, Tool } from '../../types.js'
import {
  AnthropicProvider,
  createProvider,
  DeepSeekProvider,
  FALLBACK_CONTEXT_WINDOW,
  OllamaProvider,
  OpenAIProvider,
  OpenRouterProvider,
  resolveContextWindow,
} from '../index.js'
import { usageFromChunk } from '../openai-compat.js'

// ── Env sandbox ───────────────────────────────────────────────────────────────

const KEYS = [
  'LLM_PROVIDER',
  'OPENROUTER_API_KEY',
  'OPENROUTER_MODEL',
  'OPENROUTER_BASE_URL',
  'DEEPSEEK_API_KEY',
  'DEEPSEEK_MODEL',
  'DEEPSEEK_BASE_URL',
  'OPENAI_BASE_URL',
  'OPENAI_MODEL',
  'SGENT_CONTEXT_WINDOW',
] as const
let saved: Record<string, string | undefined> = {}
beforeEach(() => {
  saved = {}
  for (const k of KEYS) {
    saved[k] = process.env[k]
    delete process.env[k]
  }
})
afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  }
})

// ── Fake OpenAI-compatible server ─────────────────────────────────────────────

interface Captured {
  path: string
  headers: Record<string, string>
  body: Record<string, unknown>
}
let captured: Captured[] = []
let nextChunks: string[] = []
let server: ReturnType<typeof Bun.serve>
let base = ''

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url)
      captured.push({
        path: url.pathname,
        headers: Object.fromEntries(req.headers.entries()),
        body: (await req.json()) as Record<string, unknown>,
      })
      // SSE as these APIs send it, including OpenRouter's keep-alive comment.
      const sse = [': OPENROUTER PROCESSING', ...nextChunks.map((c) => `data: ${c}`), 'data: [DONE]']
        .map((l) => `${l}\n\n`)
        .join('')
      return new Response(sse, { headers: { 'content-type': 'text/event-stream' } })
    },
  })
  base = `http://127.0.0.1:${server.port}/v1`
})
afterAll(() => server.stop(true))
beforeEach(() => {
  captured = []
  nextChunks = []
})

const echoTool = {
  name: 'echo',
  description: 'Echo the input',
  inputSchema: z.object({ text: z.string() }),
} as unknown as Tool

async function run(p: LLMProvider, tools: Tool[] = [echoTool]): Promise<ModelEvent[]> {
  const out: ModelEvent[] = []
  for await (const ev of p.stream({
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    systemPrompt: 'sys',
    tools,
    signal: new AbortController().signal,
    model: p.defaultModel,
  })) {
    out.push(ev)
  }
  return out
}

const chunk = (o: unknown) => JSON.stringify(o)
const stopOf = (evs: ModelEvent[]) =>
  evs.at(-1) as Extract<ModelEvent, { type: 'message_stop' }>

// ── usageFromChunk ────────────────────────────────────────────────────────────

describe('usageFromChunk', () => {
  it('reads DeepSeek prompt_cache_hit_tokens when cached_tokens is absent', () => {
    expect(
      usageFromChunk({ prompt_tokens: 1000, completion_tokens: 5, prompt_cache_hit_tokens: 900 }),
    ).toEqual({ inputTokens: 100, outputTokens: 5, cacheReadInputTokens: 900 })
  })

  it('prefers prompt_tokens_details.cached_tokens and never goes negative', () => {
    expect(
      usageFromChunk({
        prompt_tokens: 10,
        completion_tokens: 1,
        prompt_tokens_details: { cached_tokens: 50 },
        prompt_cache_hit_tokens: 3,
      }),
    ).toEqual({ inputTokens: 0, outputTokens: 1, cacheReadInputTokens: 10 })
  })

  it('keeps a reported cost (OpenRouter), including a free 0', () => {
    expect(usageFromChunk({ prompt_tokens: 1, completion_tokens: 1, cost: 0.0042 }).costUsd).toBe(0.0042)
    expect(usageFromChunk({ prompt_tokens: 1, completion_tokens: 1, cost: 0 }).costUsd).toBe(0)
    expect('costUsd' in usageFromChunk({ prompt_tokens: 1, completion_tokens: 1 })).toBe(false)
  })

  it('tolerates prompt_tokens_details: null', () => {
    expect(usageFromChunk({ prompt_tokens: 7, completion_tokens: 2, prompt_tokens_details: null })).toEqual({
      inputTokens: 7,
      outputTokens: 2,
    })
  })
})

// ── OpenRouter ────────────────────────────────────────────────────────────────

describe('OpenRouterProvider', () => {
  it('defaults: Sonnet 4.6 on openrouter.ai, env overrides model and base URL', () => {
    const p = new OpenRouterProvider('k')
    expect(p.defaultModel).toBe('anthropic/claude-sonnet-4.6')
    expect(p.name).toBe('openrouter')
    process.env['OPENROUTER_MODEL'] = 'google/gemma-4-31b-it:free'
    expect(new OpenRouterProvider('k').defaultModel).toBe('google/gemma-4-31b-it:free')
  })

  it('sends attribution headers, require_parameters and usage accounting; parses cost and cache', async () => {
    process.env['OPENROUTER_BASE_URL'] = base
    nextChunks = [
      chunk({ choices: [{ index: 0, delta: { role: 'assistant', content: 'Hel' }, finish_reason: null }] }),
      chunk({
        choices: [
          {
            index: 0,
            delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'echo', arguments: '{"text":' } }] },
            finish_reason: null,
          },
        ],
      }),
      chunk({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"x"}' } }] }, finish_reason: null }] }),
      chunk({
        choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
        usage: {
          prompt_tokens: 3000,
          completion_tokens: 40,
          prompt_tokens_details: { cached_tokens: 2048 },
          cost: 0.00123,
        },
      }),
    ]
    const evs = await run(new OpenRouterProvider('sk-or-test'))

    expect(captured).toHaveLength(1)
    const req = captured[0]!
    expect(req.path).toBe('/v1/chat/completions')
    expect(req.headers['authorization']).toBe('Bearer sk-or-test')
    expect(req.headers['http-referer']).toBe('https://github.com/surahj/sgent')
    expect(req.headers['x-title']).toBe('Sgent')
    expect(req.body['model']).toBe('anthropic/claude-sonnet-4.6')
    expect(req.body['provider']).toEqual({ require_parameters: true })
    expect(req.body['usage']).toEqual({ include: true })
    expect(req.body['stream']).toBe(true)
    expect(req.body['stream_options']).toEqual({ include_usage: true })
    expect((req.body['tools'] as unknown[]).length).toBe(1)

    expect(evs.map((e) => e.type)).toEqual([
      'text_delta',
      'tool_use_start',
      'tool_use_delta',
      'tool_use_delta',
      'tool_use_stop',
      'message_stop',
    ])
    expect(stopOf(evs).usage).toEqual({
      inputTokens: 952,
      outputTokens: 40,
      cacheReadInputTokens: 2048,
      costUsd: 0.00123,
    })
  })

  it('looks up the context window once per model from /models', async () => {
    let calls = 0
    const fakeFetch = (async (url: string) => {
      calls++
      expect(url).toBe('https://or.test/api/v1/models')
      return new Response(
        JSON.stringify({
          data: [
            { id: 'anthropic/claude-sonnet-4.6', context_length: 1_000_000 },
            { id: 'tiny/model', context_length: null },
          ],
        }),
      )
    }) as unknown as typeof fetch
    const p = new OpenRouterProvider('k', { baseURL: 'https://or.test/api/v1/', fetch: fakeFetch })
    expect(await p.contextWindow('anthropic/claude-sonnet-4.6')).toBe(1_000_000)
    expect(await p.contextWindow('anthropic/claude-sonnet-4.6')).toBe(1_000_000)
    expect(calls).toBe(1)
    expect(await p.contextWindow('tiny/model')).toBeUndefined()
    expect(await p.contextWindow('missing/model')).toBeUndefined()
  })

  it('context window is undefined when /models fails or is unreachable', async () => {
    const http500 = (async () => new Response('nope', { status: 500 })) as unknown as typeof fetch
    expect(await new OpenRouterProvider('k', { fetch: http500 }).contextWindow('a/b')).toBeUndefined()
    const down = (async () => {
      throw new TypeError('fetch failed')
    }) as unknown as typeof fetch
    expect(await new OpenRouterProvider('k', { fetch: down }).contextWindow('a/b')).toBeUndefined()
    const garbage = (async () => new Response('<html>')) as unknown as typeof fetch
    expect(await new OpenRouterProvider('k', { fetch: garbage }).contextWindow('a/b')).toBeUndefined()
  })
})

// ── DeepSeek ──────────────────────────────────────────────────────────────────

describe('DeepSeekProvider', () => {
  it('defaults to deepseek-flash on api.deepseek.com with a 1M window', async () => {
    const p = new DeepSeekProvider('k')
    expect(p.defaultModel).toBe('deepseek-flash')
    expect(p.name).toBe('deepseek')
    expect(await p.contextWindow('deepseek-flash')).toBe(1_048_576)
    expect(await p.contextWindow('deepseek-v4-pro')).toBe(1_048_576)
    expect(await p.contextWindow('something-else')).toBeUndefined()
  })

  it('rejects deepseek-reasoner with a message naming the alternative', () => {
    process.env['DEEPSEEK_MODEL'] = 'deepseek-reasoner'
    expect(() => new DeepSeekProvider('k')).toThrow(/deepseek-reasoner is not supported.*deepseek-flash/s)
  })

  it('turns thinking off and reads cache hits from the usage chunk', async () => {
    process.env['DEEPSEEK_BASE_URL'] = base
    process.env['DEEPSEEK_MODEL'] = 'deepseek-v4-pro'
    // DeepSeek sends usage on the final content chunk (no separate usage chunk).
    nextChunks = [
      chunk({ choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: null }], usage: null }),
      chunk({
        choices: [{ index: 0, delta: { content: '' }, finish_reason: 'stop' }],
        usage: {
          prompt_tokens: 5000,
          completion_tokens: 12,
          total_tokens: 5012,
          prompt_tokens_details: { cached_tokens: 4864 },
          prompt_cache_hit_tokens: 4864,
          prompt_cache_miss_tokens: 136,
        },
      }),
    ]
    const evs = await run(new DeepSeekProvider('sk-ds-test'))
    const req = captured[0]!
    expect(req.headers['authorization']).toBe('Bearer sk-ds-test')
    expect(req.headers['http-referer']).toBeUndefined()
    expect(req.body['model']).toBe('deepseek-v4-pro')
    expect(req.body['thinking']).toEqual({ type: 'disabled' })
    expect(req.body['provider']).toBeUndefined()
    expect(stopOf(evs).usage).toEqual({ inputTokens: 136, outputTokens: 12, cacheReadInputTokens: 4864 })
  })
})

describe('OpenAI request body', () => {
  it('carries none of the OpenRouter/DeepSeek extras', () => {
    const body = new OpenAIProvider('sk').buildRequest({
      messages: [],
      systemPrompt: 's',
      tools: [],
      model: 'gpt-4o',
    })
    expect(Object.keys(body).sort()).toEqual(['messages', 'model', 'stream', 'stream_options'])
  })

  it('extras cannot override the model, messages or stream flag', () => {
    const p = new OpenRouterProvider('k', { defaultModel: 'a/b' })
    const body = p.buildRequest({ messages: [], systemPrompt: 's', tools: [], model: 'a/b' })
    expect(body['model']).toBe('a/b')
    expect(body['stream']).toBe(true)
  })
})

// ── Factory ───────────────────────────────────────────────────────────────────

describe('createProvider — openrouter / deepseek', () => {
  it('selects OpenRouter and DeepSeek', () => {
    process.env['LLM_PROVIDER'] = 'openrouter'
    process.env['OPENROUTER_API_KEY'] = 'sk-or'
    expect(createProvider()).toBeInstanceOf(OpenRouterProvider)
    process.env['LLM_PROVIDER'] = ' DeepSeek '
    process.env['DEEPSEEK_API_KEY'] = 'sk-ds'
    expect(createProvider()).toBeInstanceOf(DeepSeekProvider)
  })

  it('names the missing variable', () => {
    process.env['LLM_PROVIDER'] = 'openrouter'
    expect(() => createProvider()).toThrow('OPENROUTER_API_KEY is not set (required for LLM_PROVIDER=openrouter)')
    process.env['LLM_PROVIDER'] = 'deepseek'
    expect(() => createProvider()).toThrow(/DEEPSEEK_API_KEY is not set/)
    process.env['DEEPSEEK_API_KEY'] = '   '
    expect(() => createProvider()).toThrow(/DEEPSEEK_API_KEY is not set/)
  })

  it('keys for other providers can sit in the env together', () => {
    process.env['LLM_PROVIDER'] = 'deepseek'
    process.env['DEEPSEEK_API_KEY'] = 'sk-ds'
    process.env['OPENROUTER_API_KEY'] = 'sk-or'
    expect(createProvider()).toBeInstanceOf(DeepSeekProvider)
  })
})

// ── resolveContextWindow ──────────────────────────────────────────────────────

describe('resolveContextWindow', () => {
  const stub = (n: number | undefined | Error): LLMProvider => ({
    name: 'stub',
    defaultModel: 'm',
    stream: async function* () {},
    contextWindow: async () => {
      if (n instanceof Error) throw n
      return n
    },
  })

  it('SGENT_CONTEXT_WINDOW wins over the provider', async () => {
    expect(await resolveContextWindow(stub(1_000_000), 'm', { SGENT_CONTEXT_WINDOW: '64000' })).toEqual({
      tokens: 64_000,
      source: 'env',
    })
  })

  it('rejects a bad or too-small SGENT_CONTEXT_WINDOW', async () => {
    for (const v of ['abc', '1.5', '-1', '1000']) {
      await expect(resolveContextWindow(stub(1), 'm', { SGENT_CONTEXT_WINDOW: v })).rejects.toThrow(
        /SGENT_CONTEXT_WINDOW/,
      )
    }
  })

  it('uses the provider value, else falls back to 128k with a warning', async () => {
    expect(await resolveContextWindow(stub(200_000), 'm', {})).toEqual({ tokens: 200_000, source: 'provider' })
    for (const p of [stub(undefined), stub(new Error('boom')), stub(500)]) {
      const r = await resolveContextWindow(p, 'm', {})
      expect(r.tokens).toBe(FALLBACK_CONTEXT_WINDOW)
      expect(r.source).toBe('fallback')
      expect(r.warning).toMatch(/stub model "m".*SGENT_CONTEXT_WINDOW/)
    }
    const noMethod: LLMProvider = { defaultModel: 'x', stream: async function* () {} }
    expect((await resolveContextWindow(noMethod, 'x', {})).source).toBe('fallback')
  })

  it('built-in providers: Anthropic 200k, OpenAI gpt-4o 128k, custom base URL and Ollama fall back', async () => {
    expect((await resolveContextWindow(new AnthropicProvider('k'), 'claude-sonnet-4-6', {})).tokens).toBe(200_000)
    expect((await resolveContextWindow(new OpenAIProvider('k'), 'gpt-4o', {})).tokens).toBe(128_000)
    process.env['OPENAI_BASE_URL'] = 'https://api.groq.com/openai/v1'
    expect((await resolveContextWindow(new OpenAIProvider('k'), 'gpt-4o', {})).source).toBe('fallback')
    expect((await resolveContextWindow(new OllamaProvider(), 'llama3.1', {})).source).toBe('fallback')
  })
})

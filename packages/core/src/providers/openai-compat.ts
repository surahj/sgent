import OpenAI from 'openai'
import { zodToJsonSchema } from 'zod-to-json-schema'
import type {
  CallModelOptions,
  LLMProvider,
  Message,
  ModelEvent,
  TokenUsage,
} from '../types.js'

// Shared adapter for any OpenAI-compatible Chat Completions endpoint
// (OpenAI proper, Ollama's /v1, Groq, OpenRouter, vLLM, llama.cpp, …).
//
// Concrete providers (OpenAIProvider, OllamaProvider) configure the baseURL,
// API key, and default model; everything else — message conversion, tool
// definitions, SSE chunk parsing, usage extraction — lives here.

export interface OpenAICompatConfig {
  apiKey: string
  baseURL?: string
  defaultModel: string
  /** Human-readable name surfaced in errors. */
  label?: string
  /** Whether to request usage stats in the final stream chunk. */
  includeUsage?: boolean
  /** Short provider name (`openai`, `openrouter`, …). Defaults to `label`. */
  name?: string
  /** Extra HTTP headers sent with every request. */
  extraHeaders?: Record<string, string>
  /** Extra top-level fields merged into every request body. */
  extraBody?: Record<string, unknown>
  /** Known context windows by model id; used by `contextWindow()`. */
  contextWindows?: Record<string, number>
}

interface OpenAIToolCallDelta {
  index: number
  id?: string
  type?: 'function'
  function?: { name?: string; arguments?: string }
}

interface OpenAIChunkChoiceDelta {
  role?: string
  content?: string | null
  tool_calls?: OpenAIToolCallDelta[]
}

interface OpenAIChunkChoice {
  index: number
  delta: OpenAIChunkChoiceDelta
  finish_reason: string | null
}

interface OpenAIChunkUsage {
  prompt_tokens?: number
  completion_tokens?: number
  prompt_tokens_details?: { cached_tokens?: number } | null
  /** DeepSeek: cache hits (same as prompt_tokens_details.cached_tokens). */
  prompt_cache_hit_tokens?: number
  /** OpenRouter usage accounting: cost of the request in USD. */
  cost?: number
}

// Map an OpenAI-style usage object onto TokenUsage. OpenAI-compatible APIs
// count cached tokens inside prompt_tokens; Anthropic's input_tokens excludes
// them. We follow Anthropic's meaning (inputTokens = uncached input) so token
// totals and per-token prices mean the same thing for every provider.
export function usageFromChunk(raw: OpenAIChunkUsage): TokenUsage {
  const prompt = raw.prompt_tokens ?? 0
  const cachedRaw = raw.prompt_tokens_details?.cached_tokens ?? raw.prompt_cache_hit_tokens
  const cached = typeof cachedRaw === 'number' ? Math.min(cachedRaw, prompt) : undefined
  const u: TokenUsage = {
    inputTokens: prompt - (cached ?? 0),
    outputTokens: raw.completion_tokens ?? 0,
  }
  if (cached !== undefined) u.cacheReadInputTokens = cached
  if (typeof raw.cost === 'number' && Number.isFinite(raw.cost)) u.costUsd = raw.cost
  return u
}

export interface OpenAIChunk {
  choices?: OpenAIChunkChoice[]
  usage?: OpenAIChunkUsage | null
}

// Exposed for unit tests: drives the chunk → ModelEvent state machine without
// going through the SDK transport. The real stream() method composes this
// with the SDK's HTTP/SSE layer.
export async function* chunksToEvents(
  chunks: AsyncIterable<OpenAIChunk>,
): AsyncIterable<ModelEvent> {
  const toolIndexToId = new Map<number, string>()
  let usage: TokenUsage | null = null

  for await (const chunk of chunks) {
    const choice = chunk.choices?.[0]
    if (choice) {
      const delta = choice.delta ?? {}

      if (typeof delta.content === 'string' && delta.content.length > 0) {
        yield { type: 'text_delta', delta: delta.content }
      }

      if (delta.tool_calls) {
        for (const tc of delta.tool_calls) {
          const idx = tc.index
          if (tc.id && !toolIndexToId.has(idx)) {
            toolIndexToId.set(idx, tc.id)
            yield {
              type: 'tool_use_start',
              id: tc.id,
              name: tc.function?.name ?? '',
            }
          }
          const argFragment = tc.function?.arguments
          if (argFragment) {
            const id = toolIndexToId.get(idx)
            if (id) {
              yield {
                type: 'tool_use_delta',
                id,
                jsonDelta: argFragment,
              }
            }
          }
        }
      }

      if (choice.finish_reason && toolIndexToId.size > 0) {
        for (const id of toolIndexToId.values()) {
          yield { type: 'tool_use_stop', id }
        }
        toolIndexToId.clear()
      }
    }

    if (chunk.usage) {
      usage = usageFromChunk(chunk.usage)
    }
  }

  yield {
    type: 'message_stop',
    usage: usage ?? { inputTokens: 0, outputTokens: 0 },
  }
}

// Exposed for unit tests: pure conversion from internal Message[] →
// OpenAI Chat Completion message array (with system prompt prepended).
export function convertMessagesToOpenAI(
  messages: Message[],
  systemPrompt: string,
): unknown[] {
  const out: unknown[] = []
  if (systemPrompt) {
    out.push({ role: 'system', content: systemPrompt })
  }

  for (const msg of messages) {
    if (msg.role === 'assistant') {
      const texts: string[] = []
      const toolCalls: Array<{
        id: string
        type: 'function'
        function: { name: string; arguments: string }
      }> = []
      for (const block of msg.content) {
        if (block.type === 'text') {
          texts.push(block.text)
        } else if (block.type === 'tool_use') {
          toolCalls.push({
            id: block.id,
            type: 'function',
            function: {
              name: block.name,
              arguments: JSON.stringify(block.input ?? {}),
            },
          })
        }
      }
      const assistantMsg: Record<string, unknown> = { role: 'assistant' }
      assistantMsg['content'] = texts.length > 0 ? texts.join('') : ''
      if (toolCalls.length > 0) assistantMsg['tool_calls'] = toolCalls
      out.push(assistantMsg)
    } else {
      const texts: string[] = []
      const toolResults: unknown[] = []
      for (const block of msg.content) {
        if (block.type === 'text') {
          texts.push(block.text)
        } else if (block.type === 'tool_result') {
          toolResults.push({
            role: 'tool',
            tool_call_id: block.tool_use_id,
            content: block.is_error ? `[error] ${block.content}` : block.content,
          })
        }
      }
      for (const tr of toolResults) out.push(tr)
      if (texts.length > 0) {
        out.push({ role: 'user', content: texts.join('') })
      }
    }
  }
  return out
}

export class OpenAICompatProvider implements LLMProvider {
  protected client: OpenAI
  protected label: string
  protected includeUsage: boolean
  protected extraBody: Record<string, unknown>
  protected contextWindows: Record<string, number>
  readonly defaultModel: string
  readonly name: string

  constructor(cfg: OpenAICompatConfig) {
    const clientOpts: ConstructorParameters<typeof OpenAI>[0] = { apiKey: cfg.apiKey }
    if (cfg.baseURL) clientOpts.baseURL = cfg.baseURL
    if (cfg.extraHeaders) clientOpts.defaultHeaders = cfg.extraHeaders
    this.client = new OpenAI(clientOpts)
    this.label = cfg.label ?? 'openai-compat'
    this.name = cfg.name ?? this.label
    this.defaultModel = cfg.defaultModel
    this.includeUsage = cfg.includeUsage ?? true
    this.extraBody = cfg.extraBody ?? {}
    this.contextWindows = cfg.contextWindows ?? {}
  }

  async contextWindow(model: string): Promise<number | undefined> {
    return this.contextWindows[model]
  }

  /** The request body sent to /chat/completions; exposed for tests. */
  buildRequest(options: Omit<CallModelOptions, 'signal'>): Record<string, unknown> {
    const { messages, systemPrompt, tools, model } = options
    const oaiTools = tools.map((t) => ({
      type: 'function' as const,
      function: {
        name: t.name,
        description: t.description,
        parameters: zodToJsonSchema(t.inputSchema) as Record<string, unknown>,
      },
    }))
    const body: Record<string, unknown> = {
      ...this.extraBody,
      model,
      messages: convertMessagesToOpenAI(messages, systemPrompt),
      stream: true,
    }
    if (this.includeUsage) body['stream_options'] = { include_usage: true }
    if (oaiTools.length > 0) body['tools'] = oaiTools
    return body
  }

  async *stream(options: CallModelOptions): AsyncIterable<ModelEvent> {
    const { signal } = options
    const requestParams = this.buildRequest(options)

    // The SDK's typed overload is strict about params, but every OpenAI-compat
    // endpoint we target accepts the same payload. Cast through unknown to
    // bypass the overload check without losing type safety on the result.
    const sdkStream = (await this.client.chat.completions.create(
      requestParams as unknown as Parameters<typeof this.client.chat.completions.create>[0],
      { signal },
    )) as AsyncIterable<OpenAIChunk>

    yield* chunksToEvents(sdkStream)
  }
}

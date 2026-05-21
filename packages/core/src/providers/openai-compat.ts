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
  prompt_tokens_details?: { cached_tokens?: number }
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
      const u: TokenUsage = {
        inputTokens: chunk.usage.prompt_tokens ?? 0,
        outputTokens: chunk.usage.completion_tokens ?? 0,
      }
      const cached = chunk.usage.prompt_tokens_details?.cached_tokens
      if (typeof cached === 'number') {
        u.cacheReadInputTokens = cached
      }
      usage = u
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
  readonly defaultModel: string

  constructor(cfg: OpenAICompatConfig) {
    const clientOpts: ConstructorParameters<typeof OpenAI>[0] = { apiKey: cfg.apiKey }
    if (cfg.baseURL) clientOpts.baseURL = cfg.baseURL
    this.client = new OpenAI(clientOpts)
    this.label = cfg.label ?? 'openai-compat'
    this.defaultModel = cfg.defaultModel
    this.includeUsage = cfg.includeUsage ?? true
  }

  async *stream(options: CallModelOptions): AsyncIterable<ModelEvent> {
    const { messages, systemPrompt, tools, signal, model } = options

    const oaiMessages = convertMessagesToOpenAI(messages, systemPrompt)

    const oaiTools = tools.map((t) => ({
      type: 'function' as const,
      function: {
        name: t.name,
        description: t.description,
        parameters: zodToJsonSchema(t.inputSchema) as Record<string, unknown>,
      },
    }))

    const requestParams: Record<string, unknown> = {
      model,
      messages: oaiMessages,
      stream: true,
    }
    if (this.includeUsage) {
      requestParams['stream_options'] = { include_usage: true }
    }
    if (oaiTools.length > 0) {
      requestParams['tools'] = oaiTools
    }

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

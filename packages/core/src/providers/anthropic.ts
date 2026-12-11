import Anthropic from '@anthropic-ai/sdk'
import { zodToJsonSchema } from 'zod-to-json-schema'
import type {
  CallModelOptions,
  ContentBlock,
  LLMProvider,
  Message,
  ModelEvent,
  TokenUsage,
} from '../types.js'

export class AnthropicProvider implements LLMProvider {
  private client: Anthropic
  readonly defaultModel: string
  readonly name = 'anthropic'

  constructor(apiKey: string, opts: { defaultModel?: string } = {}) {
    this.client = new Anthropic({ apiKey })
    this.defaultModel =
      opts.defaultModel ?? process.env['ANTHROPIC_MODEL'] ?? 'claude-sonnet-4-6'
  }

  /** 200k is the standard window for current Claude models (1M is opt-in). */
  async contextWindow(model: string): Promise<number | undefined> {
    return model.startsWith('claude-') ? 200_000 : undefined
  }

  async *stream(options: CallModelOptions): AsyncIterable<ModelEvent> {
    const { messages, systemPrompt, tools, signal, model } = options

    // Convert each Tool → Anthropic.Tool. cache_control on the LAST tool def
    // creates a single cache breakpoint covering the entire tools array.
    const anthropicTools: Anthropic.Tool[] = tools.map((t, i) => {
      const tool: Anthropic.Tool = {
        name: t.name,
        description: t.description,
        input_schema: zodToJsonSchema(t.inputSchema) as Anthropic.Tool.InputSchema,
      }
      if (i === tools.length - 1) {
        tool.cache_control = { type: 'ephemeral' }
      }
      return tool
    })

    const request: Anthropic.MessageStreamParams = {
      model,
      max_tokens: 8096,
      system: [
        {
          type: 'text',
          text: systemPrompt,
          cache_control: { type: 'ephemeral' },
        },
      ],
      tools: anthropicTools,
      messages: this.convertMessages(messages),
    }

    const stream = this.client.messages.stream(request, { signal })

    let currentToolId: string | null = null

    for await (const event of stream) {
      if (event.type === 'content_block_start') {
        if (event.content_block.type === 'tool_use') {
          currentToolId = event.content_block.id
          yield {
            type: 'tool_use_start',
            id: event.content_block.id,
            name: event.content_block.name,
          }
        }
      } else if (event.type === 'content_block_delta') {
        if (event.delta.type === 'text_delta') {
          yield { type: 'text_delta', delta: event.delta.text }
        } else if (event.delta.type === 'input_json_delta' && currentToolId) {
          yield {
            type: 'tool_use_delta',
            id: currentToolId,
            jsonDelta: event.delta.partial_json,
          }
        }
      } else if (event.type === 'content_block_stop') {
        if (currentToolId) {
          yield { type: 'tool_use_stop', id: currentToolId }
          currentToolId = null
        }
      }
    }

    const finalMsg = await stream.finalMessage()
    const u = finalMsg.usage
    const usage: TokenUsage = {
      inputTokens: u.input_tokens,
      outputTokens: u.output_tokens,
    }
    if (u.cache_read_input_tokens != null) {
      usage.cacheReadInputTokens = u.cache_read_input_tokens
    }
    if (u.cache_creation_input_tokens != null) {
      usage.cacheCreationInputTokens = u.cache_creation_input_tokens
    }
    yield { type: 'message_stop', usage }
  }

  private convertMessages(messages: Message[]): Anthropic.MessageParam[] {
    return messages.map((m) => ({
      role: m.role,
      content: m.content.map((b) => this.convertBlock(b)),
    }))
  }

  private convertBlock(block: ContentBlock): Anthropic.ContentBlockParam {
    switch (block.type) {
      case 'text':
        return { type: 'text', text: block.text }
      case 'tool_use':
        return {
          type: 'tool_use',
          id: block.id,
          name: block.name,
          input: block.input as Record<string, unknown>,
        }
      case 'tool_result': {
        const result: Anthropic.ToolResultBlockParam = {
          type: 'tool_result',
          tool_use_id: block.tool_use_id,
          content: block.content,
        }
        if (block.is_error !== undefined) {
          result.is_error = block.is_error
        }
        return result
      }
    }
  }
}

import { OpenAICompatProvider } from './openai-compat.js'

// DeepSeek's own API (OpenAI-compatible). Checked against api-docs.deepseek.com
// on 2026-12-08:
// - Models: `deepseek-flash` (V4.1 Flash) and `deepseek-v4-pro`, 1M context.
//   The legacy `deepseek-chat` / `deepseek-reasoner` names were scheduled for
//   retirement on 2026-07-24.
// - Thinking mode is ON by default. With tools in the request, every later
//   request must send each assistant turn's `reasoning_content` back, or the
//   API answers 400. Sgent's message format doesn't carry reasoning, so we turn
//   thinking off (`thinking: {type: "disabled"}`) rather than half-support it.
// - Cache hits are reported as `prompt_cache_hit_tokens` (and
//   `prompt_tokens_details.cached_tokens`); the shared adapter reads both.

export const DEEPSEEK_DEFAULT_MODEL = 'deepseek-flash'
export const DEEPSEEK_DEFAULT_BASE_URL = 'https://api.deepseek.com'

const CONTEXT_WINDOWS: Record<string, number> = {
  'deepseek-flash': 1_048_576,
  'deepseek-v4-pro': 1_048_576,
  'deepseek-v4-flash': 1_048_576,
}

export interface DeepSeekProviderOptions {
  baseURL?: string
  defaultModel?: string
}

export class DeepSeekProvider extends OpenAICompatProvider {
  constructor(apiKey: string, opts: DeepSeekProviderOptions = {}) {
    const model = opts.defaultModel ?? process.env['DEEPSEEK_MODEL'] ?? DEEPSEEK_DEFAULT_MODEL
    if (model === 'deepseek-reasoner') {
      throw new Error(
        'DEEPSEEK_MODEL=deepseek-reasoner is not supported: it is thinking-only, and thinking ' +
          'mode with tools needs reasoning_content sent back on every request, which Sgent ' +
          `does not do. Use ${DEEPSEEK_DEFAULT_MODEL} (Sgent runs it with thinking off).`,
      )
    }
    super({
      apiKey,
      baseURL: opts.baseURL ?? process.env['DEEPSEEK_BASE_URL'] ?? DEEPSEEK_DEFAULT_BASE_URL,
      defaultModel: model,
      label: 'deepseek',
      extraBody: { thinking: { type: 'disabled' } },
      contextWindows: CONTEXT_WINDOWS,
    })
  }
}

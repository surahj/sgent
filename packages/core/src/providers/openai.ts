import { OpenAICompatProvider } from './openai-compat.js'

// Wraps the shared OpenAI-compatible adapter with OpenAI-specific defaults.
//
// Flexibility: setting OPENAI_BASE_URL switches the endpoint to any
// OpenAI-compatible service (Groq, OpenRouter, Together, vLLM, llama.cpp's
// /v1, etc.) without code changes — the API key and model just need to match
// what that service expects.

export interface OpenAIProviderOptions {
  /** Override OPENAI_BASE_URL / default `https://api.openai.com/v1`. */
  baseURL?: string
  /** Override OPENAI_MODEL / default `gpt-4o`. */
  defaultModel?: string
}

export class OpenAIProvider extends OpenAICompatProvider {
  constructor(apiKey: string, opts: OpenAIProviderOptions = {}) {
    const baseURL = opts.baseURL ?? process.env['OPENAI_BASE_URL']
    const cfg: ConstructorParameters<typeof OpenAICompatProvider>[0] = {
      apiKey,
      defaultModel: opts.defaultModel ?? process.env['OPENAI_MODEL'] ?? 'gpt-4o',
      label: 'openai',
    }
    if (baseURL) cfg.baseURL = baseURL
    super(cfg)
  }
}

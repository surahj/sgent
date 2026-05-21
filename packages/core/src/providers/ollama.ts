import { OpenAICompatProvider } from './openai-compat.js'

// Ollama exposes an OpenAI-compatible chat completions endpoint at
// /v1/chat/completions, which the shared adapter speaks natively. Tool calling
// requires a tool-capable model (llama3.1, mistral, qwen2.5, etc.).
//
// API key: Ollama ignores the value, but the OpenAI SDK requires a non-empty
// string, so we pass the placeholder 'ollama'.
//
// Usage stats: older Ollama builds don't honor stream_options.include_usage,
// in which case the adapter falls back to zero usage and the agent loop's
// token counters simply don't advance for those turns.

export interface OllamaProviderOptions {
  /** Override OLLAMA_BASE_URL / default `http://localhost:11434/v1`. */
  baseURL?: string
  /** Override OLLAMA_MODEL / default `llama3.1`. */
  defaultModel?: string
}

export class OllamaProvider extends OpenAICompatProvider {
  constructor(opts: OllamaProviderOptions = {}) {
    super({
      apiKey: 'ollama',
      baseURL:
        opts.baseURL ?? process.env['OLLAMA_BASE_URL'] ?? 'http://localhost:11434/v1',
      defaultModel: opts.defaultModel ?? process.env['OLLAMA_MODEL'] ?? 'llama3.1',
      label: 'ollama',
    })
  }
}

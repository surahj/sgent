import { OpenAICompatProvider } from './openai-compat.js'

// OpenRouter: one key, hundreds of models behind an OpenAI-compatible API.
//
// - `provider.require_parameters` routes only to upstreams that support every
//   parameter we send — in practice, the ones that do tool calling.
// - `usage.include` asks for usage accounting, so the final chunk carries the
//   request's real cost (`usage.cost`), which differs per upstream.
// - Context windows come from the public /models list, fetched once per model.
// - Claude through OpenRouter doesn't get Sgent's prompt caching (the
//   cache_control breakpoints are Anthropic-API only); use
//   LLM_PROVIDER=anthropic for Claude.

export const OPENROUTER_DEFAULT_MODEL = 'anthropic/claude-sonnet-4.6'
export const OPENROUTER_DEFAULT_BASE_URL = 'https://openrouter.ai/api/v1'

export interface OpenRouterProviderOptions {
  baseURL?: string
  defaultModel?: string
  /** Injected for tests; defaults to global fetch. */
  fetch?: typeof fetch
}

interface OpenRouterModel {
  id: string
  context_length?: number | null
}

export class OpenRouterProvider extends OpenAICompatProvider {
  private readonly baseURL: string
  private readonly fetchImpl: typeof fetch
  private readonly windows = new Map<string, Promise<number | undefined>>()

  constructor(apiKey: string, opts: OpenRouterProviderOptions = {}) {
    const baseURL = (
      opts.baseURL ?? process.env['OPENROUTER_BASE_URL'] ?? OPENROUTER_DEFAULT_BASE_URL
    ).replace(/\/+$/, '')
    super({
      apiKey,
      baseURL,
      defaultModel:
        opts.defaultModel ?? process.env['OPENROUTER_MODEL'] ?? OPENROUTER_DEFAULT_MODEL,
      label: 'openrouter',
      // Generic attribution only: the project, never anything about the user.
      extraHeaders: { 'HTTP-Referer': 'https://github.com/surahj/sgent', 'X-Title': 'Sgent' },
      extraBody: {
        provider: { require_parameters: true },
        usage: { include: true },
      },
    })
    this.baseURL = baseURL
    this.fetchImpl = opts.fetch ?? fetch
  }

  override contextWindow(model: string): Promise<number | undefined> {
    let p = this.windows.get(model)
    if (!p) {
      p = this.lookupContextWindow(model)
      this.windows.set(model, p)
    }
    return p
  }

  private async lookupContextWindow(model: string): Promise<number | undefined> {
    try {
      const res = await this.fetchImpl(`${this.baseURL}/models`, {
        signal: AbortSignal.timeout(10_000),
      })
      if (!res.ok) return undefined
      const body = (await res.json()) as { data?: OpenRouterModel[] }
      const n = body.data?.find((m) => m.id === model)?.context_length
      return typeof n === 'number' && n > 0 ? n : undefined
    } catch {
      return undefined
    }
  }
}

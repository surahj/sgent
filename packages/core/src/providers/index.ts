import type { LLMProvider } from '../types.js'
import { AnthropicProvider } from './anthropic.js'
import { OpenAIProvider } from './openai.js'
import { OllamaProvider } from './ollama.js'
import { OpenRouterProvider } from './openrouter.js'
import { DeepSeekProvider } from './deepseek.js'

export { AnthropicProvider, OpenAIProvider, OllamaProvider, OpenRouterProvider, DeepSeekProvider }
export { OpenAICompatProvider } from './openai-compat.js'
export {
  resolveContextWindow,
  FALLBACK_CONTEXT_WINDOW,
  type ContextWindowResult,
} from './context-window.js'

export const SUPPORTED_PROVIDERS = ['anthropic', 'openai', 'openrouter', 'deepseek', 'ollama'] as const

function requireKey(name: string, provider: string): string {
  const key = process.env[name]?.trim()
  if (!key) throw new Error(`${name} is not set (required for LLM_PROVIDER=${provider})`)
  return key
}

export function createProvider(): LLMProvider {
  const provider = (process.env['LLM_PROVIDER'] ?? 'anthropic').trim().toLowerCase()
  switch (provider) {
    case 'anthropic':
      return new AnthropicProvider(requireKey('ANTHROPIC_API_KEY', provider))
    case 'openai':
      return new OpenAIProvider(requireKey('OPENAI_API_KEY', provider))
    case 'openrouter':
      return new OpenRouterProvider(requireKey('OPENROUTER_API_KEY', provider))
    case 'deepseek':
      return new DeepSeekProvider(requireKey('DEEPSEEK_API_KEY', provider))
    case 'ollama':
      return new OllamaProvider()
    default:
      throw new Error(
        `Unknown LLM_PROVIDER: ${provider} (supported: ${SUPPORTED_PROVIDERS.join('|')})`,
      )
  }
}

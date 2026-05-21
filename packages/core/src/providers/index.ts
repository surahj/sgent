import type { LLMProvider } from '../types.js'
import { AnthropicProvider } from './anthropic.js'
import { OpenAIProvider } from './openai.js'
import { OllamaProvider } from './ollama.js'

export { AnthropicProvider, OpenAIProvider, OllamaProvider }
export { OpenAICompatProvider } from './openai-compat.js'

const SUPPORTED = ['anthropic', 'openai', 'ollama'] as const

export function createProvider(): LLMProvider {
  const provider = (process.env['LLM_PROVIDER'] ?? 'anthropic').toLowerCase()
  switch (provider) {
    case 'anthropic': {
      const key = process.env['ANTHROPIC_API_KEY']
      if (!key) throw new Error('ANTHROPIC_API_KEY is not set')
      return new AnthropicProvider(key)
    }
    case 'openai': {
      const key = process.env['OPENAI_API_KEY']
      if (!key) throw new Error('OPENAI_API_KEY is not set')
      return new OpenAIProvider(key)
    }
    case 'ollama':
      return new OllamaProvider()
    default:
      throw new Error(
        `Unknown LLM_PROVIDER: ${provider} (supported: ${SUPPORTED.join('|')})`,
      )
  }
}

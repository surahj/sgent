import type { LLMProvider } from '../types.js'
import { AnthropicProvider } from './anthropic.js'
import { OllamaProvider } from './ollama.js'

export { AnthropicProvider, OllamaProvider }

export function createProvider(): LLMProvider {
  const provider = process.env['LLM_PROVIDER'] ?? 'anthropic'
  switch (provider) {
    case 'anthropic': {
      const key = process.env['ANTHROPIC_API_KEY']
      if (!key) throw new Error('ANTHROPIC_API_KEY is not set')
      return new AnthropicProvider(key)
    }
    case 'ollama':
      return new OllamaProvider()
    default:
      throw new Error(`Unknown LLM_PROVIDER: ${provider}`)
  }
}

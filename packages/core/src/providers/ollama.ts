import type { CallModelOptions, LLMProvider, ModelEvent } from '../types.js'

// Stub — the namespace is claimed but the implementation lands in v1.1.
export class OllamaProvider implements LLMProvider {
  // eslint-disable-next-line require-yield
  async *stream(_options: CallModelOptions): AsyncIterable<ModelEvent> {
    throw new Error('OllamaProvider is not yet implemented — see v1.1 milestone')
  }
}

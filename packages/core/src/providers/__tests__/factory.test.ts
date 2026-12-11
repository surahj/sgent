import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import {
  AnthropicProvider,
  createProvider,
  OllamaProvider,
  OpenAIProvider,
} from '../index.js'

// ── Env-var sandbox ───────────────────────────────────────────────────────────

const SAVED_KEYS = [
  'LLM_PROVIDER',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_MODEL',
  'OPENAI_API_KEY',
  'OPENAI_MODEL',
  'OPENAI_BASE_URL',
  'OLLAMA_BASE_URL',
  'OLLAMA_MODEL',
] as const

let saved: Partial<Record<(typeof SAVED_KEYS)[number], string | undefined>> = {}

beforeEach(() => {
  saved = {}
  for (const k of SAVED_KEYS) {
    saved[k] = process.env[k]
    delete process.env[k]
  }
})

afterEach(() => {
  for (const k of SAVED_KEYS) {
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  }
})

// ── createProvider() selection ────────────────────────────────────────────────

describe('createProvider', () => {
  it('defaults to AnthropicProvider when LLM_PROVIDER is unset', () => {
    process.env['ANTHROPIC_API_KEY'] = 'sk-ant-test'
    const p = createProvider()
    expect(p).toBeInstanceOf(AnthropicProvider)
  })

  it('returns AnthropicProvider for LLM_PROVIDER=anthropic', () => {
    process.env['LLM_PROVIDER'] = 'anthropic'
    process.env['ANTHROPIC_API_KEY'] = 'sk-ant-test'
    expect(createProvider()).toBeInstanceOf(AnthropicProvider)
  })

  it('throws when LLM_PROVIDER=anthropic and ANTHROPIC_API_KEY is missing', () => {
    process.env['LLM_PROVIDER'] = 'anthropic'
    expect(() => createProvider()).toThrow(/ANTHROPIC_API_KEY/)
  })

  it('returns OpenAIProvider for LLM_PROVIDER=openai', () => {
    process.env['LLM_PROVIDER'] = 'openai'
    process.env['OPENAI_API_KEY'] = 'sk-test'
    expect(createProvider()).toBeInstanceOf(OpenAIProvider)
  })

  it('throws when LLM_PROVIDER=openai and OPENAI_API_KEY is missing', () => {
    process.env['LLM_PROVIDER'] = 'openai'
    expect(() => createProvider()).toThrow(/OPENAI_API_KEY/)
  })

  it('returns OllamaProvider for LLM_PROVIDER=ollama (no API key required)', () => {
    process.env['LLM_PROVIDER'] = 'ollama'
    expect(createProvider()).toBeInstanceOf(OllamaProvider)
  })

  it('is case-insensitive', () => {
    process.env['LLM_PROVIDER'] = 'OpenAI'
    process.env['OPENAI_API_KEY'] = 'sk-test'
    expect(createProvider()).toBeInstanceOf(OpenAIProvider)
  })

  it('throws a descriptive error for an unknown provider', () => {
    process.env['LLM_PROVIDER'] = 'cohere'
    expect(() => createProvider()).toThrow(/anthropic\|openai\|openrouter\|deepseek\|ollama/)
  })
})

// ── Provider construction / defaultModel ──────────────────────────────────────

describe('AnthropicProvider', () => {
  it('uses claude-sonnet-4-6 by default', () => {
    expect(new AnthropicProvider('x').defaultModel).toBe('claude-sonnet-4-6')
  })

  it('respects ANTHROPIC_MODEL', () => {
    process.env['ANTHROPIC_MODEL'] = 'claude-opus-4-7'
    expect(new AnthropicProvider('x').defaultModel).toBe('claude-opus-4-7')
  })

  it('respects explicit constructor override', () => {
    expect(new AnthropicProvider('x', { defaultModel: 'custom' }).defaultModel).toBe('custom')
  })
})

describe('OpenAIProvider', () => {
  it('uses gpt-4o by default', () => {
    expect(new OpenAIProvider('sk').defaultModel).toBe('gpt-4o')
  })

  it('respects OPENAI_MODEL', () => {
    process.env['OPENAI_MODEL'] = 'gpt-4o-mini'
    expect(new OpenAIProvider('sk').defaultModel).toBe('gpt-4o-mini')
  })

  it('respects OPENAI_BASE_URL (no error to construct against a custom endpoint)', () => {
    process.env['OPENAI_BASE_URL'] = 'https://api.groq.com/openai/v1'
    process.env['OPENAI_MODEL'] = 'llama-3.1-70b-versatile'
    const p = new OpenAIProvider('sk')
    expect(p.defaultModel).toBe('llama-3.1-70b-versatile')
  })
})

describe('OllamaProvider', () => {
  it('uses llama3.1 by default', () => {
    expect(new OllamaProvider().defaultModel).toBe('llama3.1')
  })

  it('respects OLLAMA_MODEL', () => {
    process.env['OLLAMA_MODEL'] = 'qwen2.5:32b'
    expect(new OllamaProvider().defaultModel).toBe('qwen2.5:32b')
  })

  it('does not require an API key', () => {
    expect(() => new OllamaProvider()).not.toThrow()
  })
})

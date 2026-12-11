import type { LLMProvider } from '../types.js'

export const FALLBACK_CONTEXT_WINDOW = 128_000
/** Below this the compressor's headroom leaves no room for a conversation. */
export const MIN_CONTEXT_WINDOW = 32_000

export interface ContextWindowResult {
  tokens: number
  source: 'env' | 'provider' | 'fallback'
  warning?: string
}

/**
 * Context window for the session model: `SGENT_CONTEXT_WINDOW` if set, else
 * what the provider knows for the model, else 128k with a warning.
 */
export async function resolveContextWindow(
  provider: LLMProvider,
  model: string,
  env: Record<string, string | undefined> = process.env,
): Promise<ContextWindowResult> {
  const raw = env['SGENT_CONTEXT_WINDOW']?.trim()
  if (raw) {
    const n = Number(raw)
    if (!Number.isInteger(n) || n < MIN_CONTEXT_WINDOW) {
      throw new Error(
        `SGENT_CONTEXT_WINDOW must be a whole number of tokens ≥ ${MIN_CONTEXT_WINDOW} (got "${raw}")`,
      )
    }
    return { tokens: n, source: 'env' }
  }
  let known: number | undefined
  try {
    known = await provider.contextWindow?.(model)
  } catch {
    known = undefined
  }
  if (typeof known === 'number' && known >= MIN_CONTEXT_WINDOW) {
    return { tokens: known, source: 'provider' }
  }
  return {
    tokens: FALLBACK_CONTEXT_WINDOW,
    source: 'fallback',
    warning:
      `context window for ${provider.name ?? 'provider'} model "${model}" is unknown; ` +
      `using ${FALLBACK_CONTEXT_WINDOW} tokens (set SGENT_CONTEXT_WINDOW to override)`,
  }
}

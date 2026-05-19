import { createHash } from 'node:crypto'
import type { CircuitBreakerState } from '../types.js'

// Thresholds match the v0.4 plan (docs/plans/140526-sgent-v04/SUMMARY.md §39):
//   compression: 3 consecutive failures → open
//   retry:       3 consecutive tool errors → surface error to agent (no terminate)
//   loop:        5 same calls (name + hash(input)) in one turn → terminate
export const COMPRESSION_CB_THRESHOLD = 3
export const RETRY_CB_THRESHOLD = 3
export const LOOP_CB_THRESHOLD = 5

export function freshCircuitBreakers(): CircuitBreakerState {
  return { compressionFailures: 0, retryFailures: {}, loopHashes: {} }
}

// ── Compression CB ────────────────────────────────────────────────────────────

export function recordCompressionFailure(state: CircuitBreakerState): void {
  state.compressionFailures++
}

export function recordCompressionSuccess(state: CircuitBreakerState): void {
  state.compressionFailures = 0
}

export function isCompressionCircuitOpen(state: CircuitBreakerState): boolean {
  return state.compressionFailures >= COMPRESSION_CB_THRESHOLD
}

// ── Retry CB (per tool name) ──────────────────────────────────────────────────

export function recordToolFailure(state: CircuitBreakerState, toolName: string): void {
  state.retryFailures[toolName] = (state.retryFailures[toolName] ?? 0) + 1
}

export function recordToolSuccess(state: CircuitBreakerState, toolName: string): void {
  if (state.retryFailures[toolName]) delete state.retryFailures[toolName]
}

export function isRetryCircuitOpen(state: CircuitBreakerState, toolName: string): boolean {
  return (state.retryFailures[toolName] ?? 0) >= RETRY_CB_THRESHOLD
}

// ── Loop CB (per-turn; name + hash(input)) ────────────────────────────────────

export function loopKey(toolName: string, input: unknown): string {
  // Stable JSON of input. JSON.stringify ordering is insertion-order so the
  // same parsed input from the model will hash consistently across turns.
  let serialized: string
  try {
    serialized = JSON.stringify(input ?? null)
  } catch {
    serialized = String(input)
  }
  const h = createHash('sha1').update(serialized).digest('hex').slice(0, 16)
  return `${toolName}:${h}`
}

export function recordToolCall(state: CircuitBreakerState, toolName: string, input: unknown): number {
  const key = loopKey(toolName, input)
  const next = (state.loopHashes[key] ?? 0) + 1
  state.loopHashes[key] = next
  return next
}

export function isLoopCircuitOpen(state: CircuitBreakerState, toolName: string, input: unknown): boolean {
  return (state.loopHashes[loopKey(toolName, input)] ?? 0) >= LOOP_CB_THRESHOLD
}

export function resetLoopHashes(state: CircuitBreakerState): void {
  state.loopHashes = {}
}

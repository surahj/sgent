import { describe, expect, it } from 'bun:test'
import {
  COMPRESSION_CB_THRESHOLD,
  LOOP_CB_THRESHOLD,
  RETRY_CB_THRESHOLD,
  freshCircuitBreakers,
  isCompressionCircuitOpen,
  isLoopCircuitOpen,
  isRetryCircuitOpen,
  loopKey,
  recordCompressionFailure,
  recordCompressionSuccess,
  recordToolCall,
  recordToolFailure,
  recordToolSuccess,
  resetLoopHashes,
} from '../circuit.js'

describe('circuit breakers', () => {
  describe('compression CB', () => {
    it('opens at exactly the threshold and not before', () => {
      const s = freshCircuitBreakers()
      expect(isCompressionCircuitOpen(s)).toBe(false)
      for (let i = 0; i < COMPRESSION_CB_THRESHOLD - 1; i++) {
        recordCompressionFailure(s)
        expect(isCompressionCircuitOpen(s)).toBe(false)
      }
      recordCompressionFailure(s)
      expect(isCompressionCircuitOpen(s)).toBe(true)
    })

    it('a success resets the counter to zero', () => {
      const s = freshCircuitBreakers()
      recordCompressionFailure(s)
      recordCompressionFailure(s)
      expect(s.compressionFailures).toBe(2)
      recordCompressionSuccess(s)
      expect(s.compressionFailures).toBe(0)
      expect(isCompressionCircuitOpen(s)).toBe(false)
    })

    it('three failures then one success then three failures opens twice', () => {
      const s = freshCircuitBreakers()
      for (let i = 0; i < 3; i++) recordCompressionFailure(s)
      expect(isCompressionCircuitOpen(s)).toBe(true)
      recordCompressionSuccess(s)
      expect(isCompressionCircuitOpen(s)).toBe(false)
      for (let i = 0; i < 3; i++) recordCompressionFailure(s)
      expect(isCompressionCircuitOpen(s)).toBe(true)
    })
  })

  describe('retry CB (per tool)', () => {
    it('per-tool isolation: one tool failing does not trip another', () => {
      const s = freshCircuitBreakers()
      for (let i = 0; i < RETRY_CB_THRESHOLD; i++) recordToolFailure(s, 'web_fetch')
      expect(isRetryCircuitOpen(s, 'web_fetch')).toBe(true)
      expect(isRetryCircuitOpen(s, 'edit_file')).toBe(false)
    })

    it('a success on the same tool clears its counter', () => {
      const s = freshCircuitBreakers()
      recordToolFailure(s, 'edit_file')
      recordToolFailure(s, 'edit_file')
      recordToolSuccess(s, 'edit_file')
      expect(s.retryFailures['edit_file']).toBeUndefined()
      expect(isRetryCircuitOpen(s, 'edit_file')).toBe(false)
    })

    it('success on a different tool does not clear the offender', () => {
      const s = freshCircuitBreakers()
      for (let i = 0; i < RETRY_CB_THRESHOLD; i++) recordToolFailure(s, 'web_fetch')
      recordToolSuccess(s, 'edit_file')
      expect(isRetryCircuitOpen(s, 'web_fetch')).toBe(true)
    })
  })

  describe('loop CB (per turn)', () => {
    it('opens when same (name, input) repeats LOOP_CB_THRESHOLD times', () => {
      const s = freshCircuitBreakers()
      const input = { path: 'src/a.ts' }
      for (let i = 0; i < LOOP_CB_THRESHOLD - 1; i++) {
        recordToolCall(s, 'read_file', input)
        expect(isLoopCircuitOpen(s, 'read_file', input)).toBe(false)
      }
      recordToolCall(s, 'read_file', input)
      expect(isLoopCircuitOpen(s, 'read_file', input)).toBe(true)
    })

    it('different inputs to the same tool do not collide', () => {
      const s = freshCircuitBreakers()
      for (let i = 0; i < LOOP_CB_THRESHOLD; i++) {
        recordToolCall(s, 'read_file', { path: `src/${i}.ts` })
      }
      expect(isLoopCircuitOpen(s, 'read_file', { path: 'src/0.ts' })).toBe(false)
    })

    it('resetLoopHashes clears all per-turn counters', () => {
      const s = freshCircuitBreakers()
      const input = { path: 'a' }
      for (let i = 0; i < LOOP_CB_THRESHOLD; i++) recordToolCall(s, 'read_file', input)
      expect(isLoopCircuitOpen(s, 'read_file', input)).toBe(true)
      resetLoopHashes(s)
      expect(isLoopCircuitOpen(s, 'read_file', input)).toBe(false)
    })

    it('loopKey is stable for structurally-equal inputs', () => {
      expect(loopKey('t', { a: 1, b: 2 })).toBe(loopKey('t', { a: 1, b: 2 }))
    })

    it('loopKey is order-sensitive (acceptable — model usually emits consistent shape)', () => {
      // Documents current behaviour: JSON.stringify preserves insertion order,
      // so {a,b} and {b,a} produce different keys. Models tend to emit the
      // same key order across repeated calls, so this is fine in practice.
      const k1 = loopKey('t', { a: 1, b: 2 })
      const k2 = loopKey('t', { b: 2, a: 1 })
      expect(k1).not.toBe(k2)
    })

    it('handles unserializable inputs without throwing', () => {
      const cyclic: Record<string, unknown> = { a: 1 }
      cyclic.self = cyclic
      expect(() => loopKey('t', cyclic)).not.toThrow()
    })
  })
})

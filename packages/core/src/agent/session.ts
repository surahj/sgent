import { randomUUID } from 'node:crypto'
import type { Session } from '../types.js'

export function createSession(userMessage: string): Session {
  return {
    id: randomUUID(),
    messages: [{ role: 'user', content: [{ type: 'text', text: userMessage }] }],
    abortController: new AbortController(),
    totalInputTokens: 0,
    totalOutputTokens: 0,
    totalCacheReadTokens: 0,
    permissionMode: 'bypassPermissions',
    circuitBreakers: { compressionFailures: 0, retryFailures: {}, loopHashes: {} },
  }
}

export function appendUserMessage(session: Session, text: string): void {
  session.messages.push({ role: 'user', content: [{ type: 'text', text }] })
}

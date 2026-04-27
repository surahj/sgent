import { createHash } from 'node:crypto'
import { LRUCache } from 'lru-cache'

export interface FileState {
  contentHash: string
  readAt: number
}

export function createReadFileStateCache(opts?: {
  max?: number
  ttl?: number
}): LRUCache<string, FileState> {
  return new LRUCache<string, FileState>({
    max: opts?.max ?? 500,
    ttl: opts?.ttl ?? 60 * 60 * 1000, // 1 hour
  })
}

export function hashContent(content: string): string {
  return createHash('sha256').update(content).digest('hex')
}

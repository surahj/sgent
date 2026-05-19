import type { ContentBlock, LLMProvider, Message } from '../types.js'

// Per PRD: trigger compression when estimated input tokens exceed
// contextWindow − COMPRESSION_HEADROOM. 13k matches Claude Sonnet 4 headroom
// for the model's own output budget plus a safety margin.
export const COMPRESSION_HEADROOM_TOKENS = 13_000

// Claude Sonnet 4 context window; provider-agnostic default. Override per call
// if a smaller-window model is in use.
export const DEFAULT_CONTEXT_WINDOW = 200_000

// How many tail messages to keep verbatim after compression. 4 messages =
// 2 user/assistant turns, enough to keep the model oriented post-summary.
const TAIL_KEEP = 4

const COMPRESS_SYSTEM_PROMPT = `You are compressing an in-progress coding-agent conversation so that it fits inside the model's context window. Produce a single dense summary that preserves only what the agent needs to continue the task.

Required content (preserve verbatim where possible):
- The user's overall goal and any explicit constraints they stated.
- Files the agent has created, edited, or read, with their current intended purpose. Include paths.
- Decisions made and approaches rejected, with the reason.
- Open questions, blockers, and anything the agent is mid-way through.
- Important values: API endpoints, ports, env vars, exact identifiers.

Strip:
- Conversational filler, restatements, and acknowledgements.
- Raw tool output that is no longer needed (keep the conclusion, drop the bytes).
- Step-by-step reasoning the agent does not need to recall.

Format the output as plain text, organised under short headings. Be terse — every sentence must carry information. Do not address the user; you are writing a note to your future self.`

// ─── Token estimation ─────────────────────────────────────────────────────────

// chars/4 is the documented cl100k approximation. The 10 % margin keeps us from
// tripping the model's hard ceiling because of CJK / code-heavy content.
export function estimateTokens(messages: Message[]): number {
  let chars = 0
  for (const m of messages) {
    for (const block of m.content) {
      if (block.type === 'text') chars += block.text.length
      else if (block.type === 'tool_use') chars += JSON.stringify(block.input ?? {}).length + block.name.length
      else if (block.type === 'tool_result') chars += block.content.length
    }
  }
  return Math.ceil((chars / 4) * 1.1)
}

export function shouldCompress(
  messages: Message[],
  contextWindow: number = DEFAULT_CONTEXT_WINDOW,
): boolean {
  return estimateTokens(messages) > contextWindow - COMPRESSION_HEADROOM_TOKENS
}

// ─── Compression ──────────────────────────────────────────────────────────────

export interface CompressOptions {
  provider: LLMProvider
  model: string
  signal: AbortSignal
  contextWindow?: number
}

export interface CompressResult {
  messages: Message[]
  compressedCount: number
}

/**
 * Compress an oversized conversation using a 4-step fallback cascade:
 *
 *   1. Summarise the prefix (everything before the last ~2 turns).
 *   2. If still over budget: strip tool_result bodies from the kept tail.
 *   3. If still over budget: keep only the last 1 user/assistant turn.
 *   4. If even that overflows: throw — caller increments the compression CB.
 *
 * The split point is always chosen so we never orphan a tool_use from its
 * tool_result. The compressed prefix is rendered as a single `user` message.
 */
export async function compress(
  messages: Message[],
  opts: CompressOptions,
): Promise<CompressResult> {
  const contextWindow = opts.contextWindow ?? DEFAULT_CONTEXT_WINDOW
  const budget = contextWindow - COMPRESSION_HEADROOM_TOKENS

  // Step 1: standard compression
  const split = findSafeSplit(messages, TAIL_KEEP)
  if (split <= 0) {
    // Nothing safe to compress (tail already covers everything).
    return { messages, compressedCount: 0 }
  }

  const prefix = messages.slice(0, split)
  const tail = messages.slice(split)
  const summary = await summarisePrefix(prefix, opts)
  let attempt = [summaryMessage(summary), ...tail]
  if (estimateTokens(attempt) <= budget) {
    return { messages: attempt, compressedCount: prefix.length }
  }

  // Step 2: strip tool_result bodies from the tail
  const strippedTail = stripToolResultBodies(tail)
  attempt = [summaryMessage(summary), ...strippedTail]
  if (estimateTokens(attempt) <= budget) {
    return { messages: attempt, compressedCount: prefix.length }
  }

  // Step 3: keep only the last single turn
  const lastTurnSplit = findSafeSplit(messages, 2)
  if (lastTurnSplit > 0) {
    const lastTurn = messages.slice(lastTurnSplit)
    const lastTurnStripped = stripToolResultBodies(lastTurn)
    attempt = [summaryMessage(summary), ...lastTurnStripped]
    if (estimateTokens(attempt) <= budget) {
      return { messages: attempt, compressedCount: messages.length - lastTurn.length }
    }
  }

  // Step 4: still too large → caller trips the compression circuit
  throw new Error('compress: summary still exceeds budget after fallback cascade')
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

async function summarisePrefix(prefix: Message[], opts: CompressOptions): Promise<string> {
  let text = ''
  for await (const event of opts.provider.stream({
    messages: prefix,
    systemPrompt: COMPRESS_SYSTEM_PROMPT,
    tools: [],
    signal: opts.signal,
    model: opts.model,
  })) {
    if (event.type === 'text_delta') text += event.delta
    else if (event.type === 'error') throw event.error
  }
  if (!text.trim()) {
    throw new Error('compress: provider returned empty summary')
  }
  return text.trim()
}

function summaryMessage(summary: string): Message {
  return {
    role: 'user',
    content: [{ type: 'text', text: `<context_summary>\n${summary}\n</context_summary>` }],
  }
}

/**
 * Find the largest split index `s` such that `messages.slice(s)` keeps
 * approximately `keepCount` tail messages AND does not start mid-tool-pair.
 *
 * A clean suffix begins with a `user` message that is NOT a tool_result-only
 * message (because that implies a tool_use was orphaned in the compressed
 * prefix). We walk backwards from the desired keepCount until we find a
 * suffix that begins with a fresh user text turn.
 */
export function findSafeSplit(messages: Message[], keepCount: number): number {
  if (messages.length <= keepCount) return 0
  let split = messages.length - keepCount
  while (split > 0) {
    const head = messages[split]
    if (head && head.role === 'user' && !isToolResultOnly(head)) return split
    split--
  }
  return 0
}

function isToolResultOnly(m: Message): boolean {
  return m.content.length > 0 && m.content.every((b) => b.type === 'tool_result')
}

function stripToolResultBodies(messages: Message[]): Message[] {
  return messages.map((m) => ({
    role: m.role,
    content: m.content.map((b): ContentBlock => {
      if (b.type === 'tool_result') {
        return { ...b, content: '[truncated by compression]' }
      }
      return b
    }),
  }))
}

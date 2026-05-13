import { useState } from 'react'
import type { ChatItemStatus } from './chatItems.js'

const STATUS_COLORS: Record<ChatItemStatus, string> = {
  pending:  'text-yellow-400',
  allowed:  'text-blue-400',
  denied:   'text-red-400',
  running:  'text-neutral-400',
  done:     'text-green-400',
  error:    'text-red-400',
}

const STATUS_LABELS: Record<ChatItemStatus, string> = {
  pending:  'needs approval',
  allowed:  'allowed',
  denied:   'denied',
  running:  'running',
  done:     'done',
  error:    'error',
}

function inputSummary(tool: string, input: unknown): string {
  if (typeof input !== 'object' || input === null) return String(input)
  const obj = input as Record<string, unknown>
  if (tool === 'write_file' || tool === 'read_file' || tool === 'edit_file' || tool === 'list_dir') {
    return String(obj['path'] ?? obj['file_path'] ?? '')
  }
  if (tool === 'run_command') return String(obj['command'] ?? '')
  // generic: first string value
  const first = Object.values(obj).find(v => typeof v === 'string')
  return first ? String(first).slice(0, 60) : ''
}

const RESULT_PREVIEW_LIMIT = 2048

function resultPreview(result: unknown): string {
  const str = typeof result === 'string' ? result : JSON.stringify(result, null, 2)
  if (str.length <= RESULT_PREVIEW_LIMIT) return str
  return str.slice(0, RESULT_PREVIEW_LIMIT) + '\n… (truncated)'
}

interface Props {
  tool: string
  input: unknown
  status: ChatItemStatus
  result?: unknown
}

export function ToolUseCard({ tool, input, status, result }: Props) {
  const [expanded, setExpanded] = useState(false)

  return (
    <div className="mb-2 border border-neutral-800 rounded-lg overflow-hidden text-sm">
      {/* Header */}
      <button
        onClick={() => setExpanded(e => !e)}
        className="w-full flex items-center gap-2 px-3 py-2 bg-neutral-800 hover:bg-neutral-750 text-left"
      >
        <span className="text-neutral-500 font-mono text-xs">{tool}</span>
        <span className="text-neutral-400 text-xs flex-1 truncate">{inputSummary(tool, input)}</span>
        <span className={`text-xs font-medium ${STATUS_COLORS[status]}`}>
          {STATUS_LABELS[status]}
        </span>
        {status === 'running' && (
          <span className="w-3 h-3 border border-neutral-500 border-t-transparent rounded-full animate-spin" />
        )}
        <span className="text-neutral-600 text-xs">{expanded ? '▲' : '▼'}</span>
      </button>

      {/* Expanded detail */}
      {expanded && (
        <div className="px-3 py-2 bg-neutral-900 space-y-2">
          <div>
            <p className="text-xs text-neutral-500 mb-1 uppercase tracking-wide">Input</p>
            <pre className="text-xs text-neutral-300 font-mono overflow-x-auto whitespace-pre-wrap break-all">
              {JSON.stringify(input, null, 2)}
            </pre>
          </div>
          {result !== undefined && (
            <div>
              <p className="text-xs text-neutral-500 mb-1 uppercase tracking-wide">Result</p>
              <pre className="text-xs text-neutral-300 font-mono overflow-x-auto whitespace-pre-wrap break-all">
                {resultPreview(result)}
              </pre>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

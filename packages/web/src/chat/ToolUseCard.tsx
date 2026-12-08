import { useState } from 'react'
import { Icon, type IconName } from '../components/Icon.js'
import type { ChatItemStatus } from './chatItems.js'

const STATUS: Record<ChatItemStatus, { label: string; tone: string; dot: string }> = {
  pending: { label: 'needs approval', tone: 'text-warn', dot: 'bg-warn animate-breathe' },
  allowed: { label: 'allowed', tone: 'text-info', dot: 'bg-info' },
  denied:  { label: 'denied', tone: 'text-danger', dot: 'bg-danger' },
  running: { label: 'running', tone: 'text-fg-subtle', dot: 'bg-signal animate-breathe' },
  done:    { label: 'done', tone: 'text-fg-faint', dot: 'bg-ok' },
  error:   { label: 'failed', tone: 'text-danger', dot: 'bg-danger' },
}

const TOOL_ICON: Record<string, IconName> = {
  read_file: 'file',
  write_file: 'pencil',
  edit_file: 'pencil',
  delete_file: 'trash',
  move_file: 'file',
  list_dir: 'folder',
  search_text: 'eye',
  run_command: 'terminal',
  start_dev_server: 'globe',
  abort_process: 'stop',
  web_fetch: 'globe',
  deploy: 'rocket',
}

const TOOL_VERB: Record<string, string> = {
  read_file: 'Read',
  write_file: 'Write',
  edit_file: 'Edit',
  delete_file: 'Delete',
  move_file: 'Move',
  list_dir: 'List',
  search_text: 'Search',
  run_command: 'Run',
  start_dev_server: 'Start',
  abort_process: 'Stop',
  web_fetch: 'Fetch',
  deploy: 'Deploy',
}

function inputSummary(tool: string, input: unknown): string {
  if (typeof input !== 'object' || input === null) return String(input ?? '')
  const o = input as Record<string, unknown>
  const path = o['path'] ?? o['file_path']
  if (typeof path === 'string') return path.replace(/^\/workspace\//, '')
  if (tool === 'run_command' || tool === 'start_dev_server') return String(o['command'] ?? o['name'] ?? '')
  if (tool === 'search_text') return String(o['pattern'] ?? o['query'] ?? '')
  if (tool === 'web_fetch') return String(o['url'] ?? '')
  if (tool === 'deploy') return String(o['projectName'] ?? o['projectPath'] ?? '')
  if (tool === 'move_file') return `${String(o['from'] ?? '')} → ${String(o['to'] ?? '')}`
  const first = Object.values(o).find((v) => typeof v === 'string')
  return first ? String(first).slice(0, 80) : ''
}

const RESULT_PREVIEW_LIMIT = 4000

function resultText(result: unknown): string {
  const str = typeof result === 'string' ? result : JSON.stringify(result, null, 2)
  return str.length <= RESULT_PREVIEW_LIMIT ? str : `${str.slice(0, RESULT_PREVIEW_LIMIT)}\n… (truncated)`
}

export function ToolUseCard({ tool, input, status, result }: { tool: string; input: unknown; status: ChatItemStatus; result?: unknown }) {
  const [open, setOpen] = useState(false)
  const st = STATUS[status]
  const summary = inputSummary(tool, input)
  const failed = status === 'error' || status === 'denied'

  return (
    <div className={`mb-1.5 rounded-xl border transition-colors animate-rise ${
      open ? 'border-white/[0.1] bg-ink-850' : failed ? 'border-danger/20 bg-danger/[0.04]' : 'border-white/[0.06] bg-white/[0.015] hover:border-white/[0.1]'
    }`}>
      <button
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="w-full flex items-center gap-2.5 h-9 pl-3 pr-2.5 text-left"
      >
        <Icon name={TOOL_ICON[tool] ?? 'spark'} size={14} className={failed ? 'text-danger/80' : 'text-fg-subtle'} />
        <span className="text-[12.5px] text-fg-muted shrink-0">{TOOL_VERB[tool] ?? tool}</span>
        <span className="flex-1 min-w-0 truncate font-mono text-[12px] text-fg/85" title={summary}>{summary || <span className="text-fg-faint">{tool}</span>}</span>
        <span className={`shrink-0 flex items-center gap-1.5 text-[11px] ${st.tone}`}>
          <span className={`size-1.5 rounded-full ${st.dot}`} />
          {st.label}
        </span>
        <Icon name="chevronRight" size={14} className={`text-fg-faint transition-transform ${open ? 'rotate-90' : ''}`} />
      </button>

      {open && (
        <div className="px-3 pb-3 space-y-3 animate-fade">
          <Field label={`Input · ${tool}`}>{JSON.stringify(input, null, 2)}</Field>
          {result !== undefined && <Field label="Result" danger={failed}>{resultText(result)}</Field>}
        </div>
      )}
    </div>
  )
}

function Field({ label, children, danger }: { label: string; children: string; danger?: boolean }) {
  return (
    <div>
      <p className="mb-1 text-[10.5px] uppercase tracking-[0.12em] text-fg-faint">{label}</p>
      <pre className={`max-h-72 overflow-auto rounded-lg bg-ink-950 border border-white/[0.05] px-3 py-2 font-mono text-[11.5px] leading-relaxed whitespace-pre-wrap break-all ${danger ? 'text-danger/90' : 'text-fg-muted'}`}>
        {children}
      </pre>
    </div>
  )
}

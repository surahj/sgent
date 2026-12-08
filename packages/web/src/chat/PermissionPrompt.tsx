import { useState } from 'react'
import { Icon } from '../components/Icon.js'
import { useStore } from '../store/index.js'
import type { PermissionDecision } from '../lib/types.js'

// Rule patterns match against the tool INPUT (command string, file path,
// or JSON-serialized input for other tools) — never against the tool name.
// For tools without a natural subject, return '' so no pattern is persisted
// and the rule matches any input of that tool. Returning the tool name here
// would create a rule that never matches (the input JSON does not contain
// the tool name), silently re-prompting on every call.
function defaultPattern(tool: string, input: unknown): string {
  if (typeof input !== 'object' || input === null) return ''
  const obj = input as Record<string, unknown>
  if (tool === 'run_command') {
    const cmd = String(obj['command'] ?? '')
    const first = cmd.split(' ')[0]
    return first ? `${first} *` : cmd
  }
  if (tool === 'write_file' || tool === 'edit_file') {
    return String(obj['path'] ?? obj['file_path'] ?? '')
  }
  return ''
}

function subject(input: unknown): string | null {
  if (typeof input !== 'object' || input === null) return null
  const o = input as Record<string, unknown>
  const v = o['command'] ?? o['path'] ?? o['file_path'] ?? o['url'] ?? o['projectName']
  return typeof v === 'string' ? v : null
}

export function PermissionPrompt() {
  const { pendingPrompt, decidePermission } = useStore()
  const [pattern, setPattern] = useState('')
  const [details, setDetails] = useState(false)

  if (!pendingPrompt) return null

  const { tool, input, reason } = pendingPrompt
  const effectivePattern = pattern || defaultPattern(tool, input)
  const what = subject(input)

  function decide(decision: PermissionDecision) {
    // Empty pattern → omit it entirely; the persisted rule then matches any
    // input for this tool.
    const p = decision !== 'once' && effectivePattern ? effectivePattern : undefined
    decidePermission(decision, p)
    setPattern('')
    setDetails(false)
  }

  return (
    <div className="shrink-0 px-4 pt-1">
      <div
        role="alertdialog"
        aria-label={`Permission required for ${tool}`}
        className="mx-auto max-w-[760px] rounded-2xl border border-warn/30 bg-[linear-gradient(180deg,rgb(245_196_81/0.08),rgb(245_196_81/0.02))] p-4 animate-rise"
      >
        <div className="flex items-start gap-3">
          <span className="grid place-items-center size-8 rounded-lg bg-warn/12 text-warn shrink-0"><Icon name="shield" size={16} /></span>
          <div className="min-w-0 flex-1">
            <p className="text-[13.5px] text-fg">
              The agent wants to use <span className="font-mono text-[12.5px] text-warn">{tool}</span>
            </p>
            {what && <p className="mt-1 font-mono text-[12px] text-fg-muted break-all line-clamp-3">{what}</p>}
            {reason && <p className="mt-1 text-[12px] text-fg-subtle">{reason}</p>}
          </div>
          <button
            onClick={() => setDetails((v) => !v)}
            aria-expanded={details}
            className="shrink-0 text-[11.5px] text-fg-subtle hover:text-fg px-2 h-7 rounded-md hover:bg-white/[0.05]"
          >
            {details ? 'Hide' : 'Details'}
          </button>
        </div>

        {details && (
          <div className="mt-3 space-y-2.5 animate-fade">
            {typeof input === 'object' && input !== null && (
              <pre className="max-h-40 overflow-auto rounded-lg bg-ink-950/80 border border-white/[0.05] px-3 py-2 font-mono text-[11.5px] text-fg-muted whitespace-pre-wrap break-all">
                {JSON.stringify(input, null, 2)}
              </pre>
            )}
            <label className="flex items-center gap-2">
              <span className="text-[11.5px] text-fg-subtle shrink-0">Remember for</span>
              <input
                value={pattern || effectivePattern}
                onChange={(e) => setPattern(e.target.value)}
                placeholder="any input"
                className="flex-1 h-7 rounded-md bg-ink-950/80 border border-white/[0.08] px-2 font-mono text-[11.5px] text-fg outline-none focus:border-signal/50 placeholder:text-fg-faint"
              />
            </label>
          </div>
        )}

        <div className="mt-3.5 flex flex-wrap items-center gap-2">
          <button
            onClick={() => decide('once')}
            className="h-8 px-3.5 rounded-lg bg-signal text-signal-ink text-[12.5px] font-semibold hover:bg-signal-strong transition-colors"
          >
            Allow once
          </button>
          <button
            onClick={() => decide('session')}
            title={effectivePattern ? `Allow ${tool} matching “${effectivePattern}” for this session` : `Allow ${tool} for this session`}
            className="h-8 px-3 rounded-lg text-[12.5px] text-fg bg-white/[0.06] hover:bg-white/[0.1] border border-white/[0.08] transition-colors"
          >
            Allow this session
          </button>
          <button
            onClick={() => decide('always')}
            title={effectivePattern ? `Always allow ${tool} matching “${effectivePattern}”` : `Always allow ${tool}`}
            className="h-8 px-3 rounded-lg text-[12.5px] text-fg-muted hover:text-fg hover:bg-white/[0.06] transition-colors"
          >
            Always allow
          </button>
          <span className="flex-1" />
          <button
            onClick={() => decide('deny')}
            className="h-8 px-3 rounded-lg text-[12.5px] text-danger hover:bg-danger/10 transition-colors"
          >
            Deny
          </button>
        </div>
      </div>
    </div>
  )
}

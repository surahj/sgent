import { useState } from 'react'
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

export function PermissionPrompt() {
  const { pendingPrompt, decidePermission } = useStore()
  const [pattern, setPattern] = useState('')

  if (!pendingPrompt) return null

  const { tool, input, reason } = pendingPrompt
  const effectivePattern = pattern || defaultPattern(tool, input)

  function decide(decision: PermissionDecision) {
    // Empty pattern → omit it entirely; the persisted rule then matches any
    // input for this tool.
    const p = decision !== 'once' && effectivePattern ? effectivePattern : undefined
    decidePermission(decision, p)
    setPattern('')
  }

  return (
    <div className="mx-3 mb-3 border border-yellow-600/50 bg-yellow-950/30 rounded-lg p-3 text-sm space-y-2">
      <p className="text-yellow-300 font-medium">
        Permission required: <span className="font-mono">{tool}</span>
      </p>
      <p className="text-neutral-400 text-xs">{reason}</p>

      {typeof input === 'object' && input !== null && (
        <pre className="text-xs text-neutral-300 font-mono bg-neutral-900 rounded p-2 overflow-x-auto whitespace-pre-wrap break-all max-h-24">
          {JSON.stringify(input, null, 2)}
        </pre>
      )}

      <div className="flex items-center gap-2">
        <label className="text-xs text-neutral-500 shrink-0">Pattern:</label>
        <input
          value={pattern || effectivePattern}
          onChange={e => setPattern(e.target.value)}
          placeholder="(any input)"
          className="flex-1 text-xs bg-neutral-800 border border-neutral-700 rounded px-2 py-1 text-neutral-200 font-mono focus:outline-none focus:border-blue-500"
        />
      </div>

      <div className="flex gap-2 flex-wrap">
        <button
          onClick={() => decide('once')}
          className="text-xs px-2 py-1 bg-neutral-700 hover:bg-neutral-600 text-white rounded"
        >
          Allow once
        </button>
        <button
          onClick={() => decide('session')}
          className="text-xs px-2 py-1 bg-blue-700 hover:bg-blue-600 text-white rounded"
        >
          Allow for session
        </button>
        <button
          onClick={() => decide('always')}
          className="text-xs px-2 py-1 bg-green-700 hover:bg-green-600 text-white rounded"
        >
          Allow always
        </button>
        <button
          onClick={() => decide('deny')}
          className="text-xs px-2 py-1 bg-red-800 hover:bg-red-700 text-white rounded"
        >
          Deny
        </button>
      </div>
    </div>
  )
}

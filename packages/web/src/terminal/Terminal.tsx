import { useEffect, useRef } from 'react'
import { Terminal as XTerm } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'
import { useStore } from '../store/index.js'
import { wsClient } from '../lib/ws.js'
import { registerPty } from './ptyRegistry.js'

// ── Single terminal instance ──────────────────────────────────────────────────

function TerminalInstance({ ptyId, active }: { ptyId: string; active: boolean }) {
  const containerRef = useRef<HTMLDivElement>(null)
  const termRef = useRef<XTerm | null>(null)
  const fitRef = useRef<FitAddon | null>(null)

  useEffect(() => {
    const el = containerRef.current
    if (!el) return

    const term = new XTerm({
      theme: {
        background: '#000000',
        foreground: '#d4d4d4',
        cursor: '#d4d4d4',
        selectionBackground: '#264f78',
      },
      fontFamily: 'Menlo, Monaco, "Courier New", monospace',
      fontSize: 13,
      lineHeight: 1.2,
      cursorBlink: true,
      allowProposedApi: true,
    })
    const fitAddon = new FitAddon()
    term.loadAddon(fitAddon)
    term.open(el)
    fitAddon.fit()

    termRef.current = term
    fitRef.current = fitAddon

    // Forward keystrokes to server → sandbox
    const dataDispose = term.onData((data) => {
      wsClient.send({ type: 'pty:input', ptyId, data })
    })

    // Register so the store can write incoming output
    const unregister = registerPty(ptyId, {
      write: (data) => term.write(data),
      dispose: () => term.write('\r\n\x1b[31m[exited]\x1b[0m\r\n'),
    })

    // ResizeObserver → send pty:resize (debounced 100ms)
    let resizeTimer: ReturnType<typeof setTimeout> | null = null
    const ro = new ResizeObserver(() => {
      if (resizeTimer) clearTimeout(resizeTimer)
      resizeTimer = setTimeout(() => {
        fitAddon.fit()
        const { cols, rows } = term
        if (cols > 0 && rows > 0) {
          wsClient.send({ type: 'pty:resize', ptyId, cols, rows })
        }
      }, 100)
    })
    ro.observe(el)

    return () => {
      if (resizeTimer) clearTimeout(resizeTimer)
      ro.disconnect()
      dataDispose.dispose()
      unregister()
      term.dispose()
      termRef.current = null
      fitRef.current = null
    }
  }, [ptyId])

  // Fit when tab becomes active
  useEffect(() => {
    if (active && fitRef.current && termRef.current) {
      fitRef.current.fit()
      const { cols, rows } = termRef.current
      if (cols > 0 && rows > 0) {
        wsClient.send({ type: 'pty:resize', ptyId, cols, rows })
      }
    }
  }, [active, ptyId])

  return (
    <div
      ref={containerRef}
      className="h-full w-full"
      style={{ display: active ? 'block' : 'none' }}
    />
  )
}

// ── Terminal pane (tabs + content) ───────────────────────────────────────────

export function TerminalPane() {
  const { terminals, activePtyId, openTerminal, closeTerminal, setActivePty, current } = useStore()

  return (
    <div className="h-full flex flex-col bg-black text-white min-h-0">
      {/* Tab bar */}
      <div className="flex items-center shrink-0 bg-neutral-900 border-b border-neutral-800 min-h-0 overflow-x-auto">
        {terminals.map((t) => (
          <button
            key={t.ptyId}
            onClick={() => setActivePty(t.ptyId)}
            className={`flex items-center gap-1.5 px-3 py-1.5 text-xs shrink-0 border-r border-neutral-800 hover:bg-neutral-800 transition-colors ${
              t.ptyId === activePtyId ? 'bg-black text-white' : 'bg-neutral-900 text-neutral-400'
            } ${t.exited ? 'opacity-50' : ''}`}
          >
            <span className={t.exited ? 'line-through' : ''}>{t.title}</span>
            <span
              role="button"
              aria-label="close"
              onClick={(e) => { e.stopPropagation(); closeTerminal(t.ptyId) }}
              className="text-neutral-500 hover:text-white leading-none"
            >
              ×
            </span>
          </button>
        ))}
        <button
          onClick={() => current && openTerminal('/workspace')}
          disabled={!current}
          className="px-3 py-1.5 text-xs text-neutral-500 hover:text-white hover:bg-neutral-800 transition-colors shrink-0 disabled:opacity-30 disabled:cursor-not-allowed"
          title="New terminal"
        >
          +
        </button>
      </div>

      {/* Terminal instances */}
      <div className="flex-1 min-h-0 relative">
        {terminals.length === 0 ? (
          <div className="h-full flex items-center justify-center text-neutral-600 text-sm font-mono">
            <button
              onClick={() => current && openTerminal('/workspace')}
              disabled={!current}
              className="px-3 py-1.5 border border-neutral-700 rounded text-neutral-500 hover:text-white hover:border-neutral-500 transition-colors disabled:opacity-30 disabled:cursor-not-allowed"
            >
              + New terminal
            </button>
          </div>
        ) : (
          <div className="h-full p-1">
            {terminals.map((t) => (
              <TerminalInstance
                key={t.ptyId}
                ptyId={t.ptyId}
                active={t.ptyId === activePtyId}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  )
}

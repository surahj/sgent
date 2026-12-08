import { useEffect, useRef } from 'react'
import { Terminal as XTerm } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'
import { useStore } from '../store/index.js'
import { wsClient } from '../lib/ws.js'
import { registerPty } from './ptyRegistry.js'
import { Icon } from '../components/Icon.js'

// ── Single terminal instance ──────────────────────────────────────────────────

function TerminalInstance({ ptyId, active }: { ptyId: string; active: boolean }) {
  const containerRef = useRef<HTMLDivElement>(null)
  const termRef = useRef<XTerm | null>(null)
  const fitRef = useRef<FitAddon | null>(null)

  useEffect(() => {
    const el = containerRef.current
    if (!el) return

    const term = new XTerm({
      // Palette from DESIGN.md; ANSI colours tuned for the near-black background.
      theme: {
        background: '#0a0a0b',
        foreground: '#e4e4e8',
        cursor: '#c8f560',
        cursorAccent: '#0a0a0b',
        selectionBackground: '#c8f56033',
        black: '#26262c', brightBlack: '#5f5f6a',
        red: '#ff6b6b', brightRed: '#ff8f8f',
        green: '#6ee7a0', brightGreen: '#c8f560',
        yellow: '#f5c451', brightYellow: '#ffd97a',
        blue: '#8ab4ff', brightBlue: '#a9c8ff',
        magenta: '#d6a4ff', brightMagenta: '#e5c2ff',
        cyan: '#7dd3c0', brightCyan: '#a5e6d8',
        white: '#d4d4da', brightWhite: '#f4f4f6',
      },
      fontFamily: '"JetBrains Mono Variable", ui-monospace, Menlo, monospace',
      fontSize: 13,
      lineHeight: 1.3,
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
  const open = () => current && openTerminal('/workspace')

  return (
    <div className="h-full flex flex-col bg-ink-950 min-h-0">
      <div className="h-10 flex items-center gap-1 shrink-0 px-2 border-b border-white/[0.06] bg-ink-900 overflow-x-auto" role="tablist" aria-label="Terminals">
        {terminals.map((t) => {
          const active = t.ptyId === activePtyId
          return (
            <div
              key={t.ptyId}
              role="tab"
              aria-selected={active}
              tabIndex={0}
              onClick={() => setActivePty(t.ptyId)}
              onKeyDown={(e) => { if (e.key === 'Enter') setActivePty(t.ptyId) }}
              className={`group h-7 flex items-center gap-2 pl-2.5 pr-1 rounded-md text-[12px] shrink-0 cursor-pointer transition-colors ${
                active ? 'bg-white/[0.07] text-fg' : 'text-fg-subtle hover:text-fg-muted hover:bg-white/[0.03]'
              } ${t.exited ? 'opacity-50' : ''}`}
            >
              <span className={`size-1.5 rounded-full ${t.exited ? 'bg-fg-faint' : 'bg-ok'}`} aria-hidden="true" />
              <span className={`font-mono ${t.exited ? 'line-through' : ''}`}>{t.title}</span>
              <button
                aria-label={`Close ${t.title}`}
                onClick={(e) => { e.stopPropagation(); closeTerminal(t.ptyId) }}
                className="grid place-items-center size-5 rounded text-fg-faint hover:text-fg hover:bg-white/[0.08]"
              >
                <Icon name="x" size={12} />
              </button>
            </div>
          )
        })}
        <button
          onClick={open}
          disabled={!current}
          className="h-7 flex items-center gap-1.5 px-2 rounded-md text-[12px] text-fg-subtle hover:text-fg hover:bg-white/[0.05] transition-colors shrink-0 disabled:opacity-30"
          title="New terminal"
          aria-label="New terminal"
        >
          <Icon name="plus" size={14} />
          {terminals.length === 0 && 'New terminal'}
        </button>
      </div>

      <div className="flex-1 min-h-0 relative">
        {terminals.length === 0 ? (
          <div className="h-full grid place-items-center px-8 text-center">
            <div className="max-w-[300px]">
              <div className="mx-auto mb-4 grid place-items-center size-12 rounded-2xl border border-white/[0.08] bg-ink-850 text-fg-subtle">
                <Icon name="terminal" size={20} />
              </div>
              <p className="text-[13.5px] text-fg-muted">A shell inside this session’s sandbox.</p>
              <button
                onClick={open}
                disabled={!current}
                className="mt-4 h-8 inline-flex items-center gap-1.5 px-3.5 rounded-lg text-[12.5px] text-fg bg-white/[0.06] hover:bg-white/[0.1] border border-white/[0.08] transition-colors disabled:opacity-30"
              >
                <Icon name="plus" size={14} />
                Open a terminal
              </button>
            </div>
          </div>
        ) : (
          <div className="h-full py-2 pl-3 pr-1">
            {terminals.map((t) => (
              <TerminalInstance key={t.ptyId} ptyId={t.ptyId} active={t.ptyId === activePtyId} />
            ))}
          </div>
        )}
      </div>
    </div>
  )
}

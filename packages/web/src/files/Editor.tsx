import MonacoEditor, { type BeforeMount, type OnMount } from '@monaco-editor/react'
import { Icon } from '../components/Icon.js'
import { useStore } from '../store/index.js'

function extToLang(path: string): string {
  const ext = path.split('.').pop()?.toLowerCase() ?? ''
  const map: Record<string, string> = {
    ts: 'typescript', tsx: 'typescript', js: 'javascript', jsx: 'javascript', mjs: 'javascript', cjs: 'javascript',
    json: 'json', md: 'markdown', py: 'python', sh: 'shell',
    html: 'html', css: 'css', scss: 'scss', yml: 'yaml', yaml: 'yaml', toml: 'ini',
    rs: 'rust', go: 'go', java: 'java', cpp: 'cpp', c: 'c', sql: 'sql',
    txt: 'plaintext',
  }
  return map[ext] ?? 'plaintext'
}

/** Monaco theme in the app's palette (see DESIGN.md). */
const defineTheme: BeforeMount = (monaco) => {
  monaco.editor.defineTheme('sgent', {
    base: 'vs-dark',
    inherit: true,
    rules: [
      { token: 'comment', foreground: '5f5f6a', fontStyle: 'italic' },
      { token: 'keyword', foreground: 'c8f560' },
      { token: 'string', foreground: 'f5c98a' },
      { token: 'number', foreground: '8ab4ff' },
      { token: 'type', foreground: '7dd3c0' },
      { token: 'tag', foreground: 'c8f560' },
      { token: 'attribute.name', foreground: '8ab4ff' },
      { token: 'delimiter', foreground: '8a8a95' },
    ],
    colors: {
      'editor.background': '#0a0a0b',
      'editor.foreground': '#e4e4e8',
      'editorLineNumber.foreground': '#3a3a42',
      'editorLineNumber.activeForeground': '#a3a3ad',
      'editor.lineHighlightBackground': '#ffffff06',
      'editor.lineHighlightBorder': '#00000000',
      'editor.selectionBackground': '#c8f56026',
      'editor.inactiveSelectionBackground': '#c8f56014',
      'editorCursor.foreground': '#c8f560',
      'editorIndentGuide.background1': '#ffffff0a',
      'editorIndentGuide.activeBackground1': '#ffffff1f',
      'editorWidget.background': '#151518',
      'editorWidget.border': '#ffffff14',
      'scrollbarSlider.background': '#34343c80',
      'scrollbarSlider.hoverBackground': '#34343cc0',
    },
  })
}

export function EditorPane() {
  const { activeFile, openFiles, updateContent, saveFile, closeFile, setActiveFile } = useStore()
  const file = openFiles.find((f) => f.path === activeFile)

  // Ctrl/Cmd+S saves the active file
  const onMount: OnMount = (editor, monaco) => {
    editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => {
      const { activeFile, openFiles } = useStore.getState()
      if (!activeFile) return
      const f = openFiles.find((x) => x.path === activeFile)
      if (f) void saveFile(f.path, f.content)
    })
  }

  if (!activeFile || !file) {
    return (
      <div className="h-full grid place-items-center bg-ink-950 px-8 text-center">
        <div className="max-w-[280px]">
          <div className="mx-auto mb-4 grid place-items-center size-12 rounded-2xl border border-white/[0.08] bg-ink-850 text-fg-subtle">
            <Icon name="code" size={20} />
          </div>
          <p className="text-[13.5px] text-fg-muted">Pick a file to read or edit it.</p>
          <p className="mt-1 text-[12px] text-fg-faint">⌘S / Ctrl+S saves. The agent sees your edits.</p>
        </div>
      </div>
    )
  }

  return (
    <div className="h-full flex flex-col bg-ink-950">
      <div role="tablist" aria-label="Open files" className="flex shrink-0 h-9 items-stretch bg-ink-900 border-b border-white/[0.06] overflow-x-auto">
        {openFiles.map((f) => {
          const active = f.path === activeFile
          return (
            <div
              key={f.path}
              role="tab"
              aria-selected={active}
              tabIndex={0}
              title={f.path}
              onClick={() => setActiveFile(f.path)}
              onKeyDown={(e) => { if (e.key === 'Enter') setActiveFile(f.path) }}
              className={`group relative flex items-center gap-2 pl-3 pr-1.5 text-[12.5px] border-r border-white/[0.05] cursor-pointer shrink-0 transition-colors ${
                active ? 'bg-ink-950 text-fg' : 'text-fg-subtle hover:text-fg-muted'
              }`}
            >
              {active && <span className="absolute inset-x-0 top-0 h-px bg-signal" aria-hidden="true" />}
              <span>{f.path.split('/').pop()}</span>
              {f.externallyModified && <span title="Changed on disk since you opened it"><Icon name="alert" size={12} className="text-warn" /></span>}
              <button
                aria-label={`Close ${f.path.split('/').pop()}`}
                className="relative grid place-items-center size-5 rounded text-fg-faint hover:text-fg hover:bg-white/[0.08]"
                onClick={(e) => { e.stopPropagation(); closeFile(f.path) }}
              >
                {f.dirty ? (
                  <>
                    <span className="size-1.5 rounded-full bg-warn group-hover:hidden" aria-label="unsaved" />
                    <span className="hidden group-hover:block"><Icon name="x" size={12} /></span>
                  </>
                ) : (
                  <Icon name="x" size={12} />
                )}
              </button>
            </div>
          )
        })}
      </div>

      <div className="flex-1 min-h-0">
        <MonacoEditor
          key={activeFile}
          height="100%"
          language={extToLang(activeFile)}
          value={file.content}
          theme="sgent"
          beforeMount={defineTheme}
          options={{
            fontSize: 13,
            fontFamily: '"JetBrains Mono Variable", ui-monospace, Menlo, monospace',
            fontLigatures: true,
            lineHeight: 21,
            minimap: { enabled: false },
            scrollBeyondLastLine: false,
            wordWrap: 'on',
            tabSize: 2,
            automaticLayout: true,
            padding: { top: 12 },
            renderLineHighlight: 'line',
            smoothScrolling: true,
            cursorBlinking: 'smooth',
          }}
          onChange={(value) => {
            if (value !== undefined) updateContent(activeFile, value)
          }}
          onMount={onMount}
        />
      </div>
    </div>
  )
}

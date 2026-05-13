import { useRef } from 'react'
import MonacoEditor from '@monaco-editor/react'
import type * as Monaco from 'monaco-editor'
import { useStore } from '../store/index.js'

function extToLang(path: string): string {
  const ext = path.split('.').pop()?.toLowerCase() ?? ''
  const map: Record<string, string> = {
    ts: 'typescript', tsx: 'typescript', js: 'javascript', jsx: 'javascript',
    json: 'json', md: 'markdown', py: 'python', sh: 'shell',
    html: 'html', css: 'css', yml: 'yaml', yaml: 'yaml',
    rs: 'rust', go: 'go', java: 'java', cpp: 'cpp', c: 'c',
    txt: 'plaintext',
  }
  return map[ext] ?? 'plaintext'
}

export function EditorPane() {
  const { activeFile, openFiles, updateContent, saveFile } = useStore()
  const monacoRef = useRef<typeof Monaco | null>(null)
  const file = openFiles.find((f) => f.path === activeFile)

  // Ctrl/Cmd+S saves the active file
  function handleEditorMount(_editor: Monaco.editor.IStandaloneCodeEditor, monaco: typeof Monaco) {
    monacoRef.current = monaco
    _editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => {
      const { activeFile, openFiles } = useStore.getState()
      if (!activeFile) return
      const f = openFiles.find((x) => x.path === activeFile)
      if (f) void saveFile(f.path, f.content)
    })
  }

  // Tabs bar
  const { openFiles: tabs, closeFile, setActiveFile } = useStore()

  if (!activeFile || !file) {
    return (
      <div className="h-full flex items-center justify-center bg-neutral-950 text-neutral-600 text-sm">
        Open a file from the tree
      </div>
    )
  }

  return (
    <div className="h-full flex flex-col bg-neutral-950">
      {/* Tabs */}
      <div className="flex shrink-0 bg-neutral-900 border-b border-neutral-800 overflow-x-auto">
        {tabs.map((f) => (
          <div
            key={f.path}
            className={`flex items-center gap-1 px-3 py-1 text-xs border-r border-neutral-800 cursor-pointer shrink-0 ${
              f.path === activeFile ? 'bg-neutral-950 text-white' : 'text-neutral-400 hover:bg-neutral-800'
            }`}
            onClick={() => setActiveFile(f.path)}
          >
            <span>{f.path.split('/').pop()}</span>
            {f.dirty && <span className="text-blue-400">●</span>}
            {f.externallyModified && <span className="text-yellow-400" title="Modified externally">⚠</span>}
            <button
              className="ml-1 text-neutral-500 hover:text-white"
              onClick={(e) => { e.stopPropagation(); closeFile(f.path) }}
            >
              ×
            </button>
          </div>
        ))}
      </div>

      {/* Monaco */}
      <div className="flex-1 min-h-0">
        <MonacoEditor
          key={activeFile}
          height="100%"
          language={extToLang(activeFile)}
          value={file.content}
          theme="vs-dark"
          options={{
            fontSize: 13,
            minimap: { enabled: false },
            scrollBeyondLastLine: false,
            wordWrap: 'on',
            tabSize: 2,
            automaticLayout: true,
          }}
          onChange={(value) => {
            if (value !== undefined) updateContent(activeFile, value)
          }}
          onMount={handleEditorMount}
        />
      </div>
    </div>
  )
}

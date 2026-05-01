import { Panel, PanelGroup, PanelResizeHandle } from 'react-resizable-panels'
import { useStore } from '../store/index.js'
import { Topbar } from './Topbar.js'

function FilesPane() {
  return (
    <div className="h-full flex flex-col bg-neutral-900 text-neutral-400 p-3 text-sm">
      <p className="text-xs font-semibold uppercase tracking-wider text-neutral-500 mb-2">Files</p>
      <p className="italic text-neutral-600">No files yet</p>
    </div>
  )
}

function EditorPane() {
  return (
    <div className="h-full flex items-center justify-center bg-neutral-950 text-neutral-600 text-sm">
      Monaco editor — phase 18
    </div>
  )
}

function TerminalPane() {
  return (
    <div className="h-full flex items-center justify-center bg-black text-neutral-600 text-sm font-mono">
      Terminal — phase 19
    </div>
  )
}

function ChatPane() {
  const { current } = useStore()
  return (
    <div className="h-full flex flex-col bg-neutral-900 text-neutral-300 text-sm">
      <div className="flex-1 overflow-y-auto p-3">
        {current
          ? <p className="italic text-neutral-500">Chat — phase 17</p>
          : <p className="italic text-neutral-600">Select or create a session</p>
        }
      </div>
    </div>
  )
}

export function Shell() {
  return (
    <div className="h-screen flex flex-col bg-neutral-950 text-white overflow-hidden">
      <Topbar />
      <PanelGroup direction="horizontal" autoSaveId="shell-h" className="flex-1 min-h-0">
        {/* Files */}
        <Panel defaultSize={16} minSize={10} maxSize={30} id="files" order={1}>
          <FilesPane />
        </Panel>
        <PanelResizeHandle className="w-px bg-neutral-800 hover:bg-blue-500 transition-colors" />

        {/* Editor + Terminal stacked vertically */}
        <Panel defaultSize={55} minSize={30} id="center" order={2}>
          <PanelGroup direction="vertical" autoSaveId="shell-v">
            <Panel defaultSize={65} minSize={20} id="editor" order={1}>
              <EditorPane />
            </Panel>
            <PanelResizeHandle className="h-px bg-neutral-800 hover:bg-blue-500 transition-colors" />
            <Panel defaultSize={35} minSize={15} id="terminal" order={2}>
              <TerminalPane />
            </Panel>
          </PanelGroup>
        </Panel>
        <PanelResizeHandle className="w-px bg-neutral-800 hover:bg-blue-500 transition-colors" />

        {/* Chat */}
        <Panel defaultSize={29} minSize={20} maxSize={50} id="chat" order={3}>
          <ChatPane />
        </Panel>
      </PanelGroup>
    </div>
  )
}

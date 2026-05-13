import { Panel, PanelGroup, PanelResizeHandle } from 'react-resizable-panels'
import { Topbar } from './Topbar.js'
import { Messages } from '../chat/Messages.js'
import { PermissionPrompt } from '../chat/PermissionPrompt.js'
import { Composer } from '../chat/Composer.js'
import { FileTree } from '../files/Tree.js'
import { EditorPane } from '../files/Editor.js'
import { TerminalPane } from '../terminal/Terminal.js'

function FilesPane() {
  return (
    <div className="h-full flex flex-col bg-neutral-900 text-neutral-400 text-sm overflow-hidden">
      <p className="text-xs font-semibold uppercase tracking-wider text-neutral-500 px-3 pt-3 pb-2 shrink-0">Files</p>
      <FileTree />
    </div>
  )
}

function ChatPane() {
  return (
    <div className="h-full flex flex-col bg-neutral-900 min-h-0">
      <Messages />
      <PermissionPrompt />
      <Composer />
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

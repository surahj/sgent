import { Panel, PanelGroup, PanelResizeHandle } from 'react-resizable-panels'
import { Topbar } from './Topbar.js'
import { Messages } from '../chat/Messages.js'
import { PermissionPrompt } from '../chat/PermissionPrompt.js'
import { Composer } from '../chat/Composer.js'
import { FileTree } from '../files/Tree.js'
import { EditorPane } from '../files/Editor.js'
import { TerminalPane } from '../terminal/Terminal.js'
import { PreviewPane } from '../preview/PreviewPane.js'
import { useStore, type CenterTab } from '../store/index.js'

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

function CenterTabs() {
  const { centerTab, setCenterTab, preview } = useStore()
  const showBlueDot = preview.unread && centerTab !== 'preview'
  const tabs: Array<{ id: CenterTab; label: string; dot?: boolean }> = [
    { id: 'editor', label: 'Editor' },
    { id: 'preview', label: 'Preview', dot: showBlueDot },
    { id: 'split', label: 'Split' },
  ]
  return (
    <div
      role="tablist"
      aria-label="Center panel tabs"
      className="flex items-center gap-1 px-2 pt-1.5 pb-0 bg-neutral-900 border-b border-neutral-800 shrink-0"
    >
      {tabs.map((t) => {
        const active = centerTab === t.id
        return (
          <button
            key={t.id}
            role="tab"
            aria-selected={active}
            onClick={() => setCenterTab(t.id)}
            className={`text-xs px-3 py-1 rounded-t flex items-center gap-1.5 ${
              active
                ? 'bg-neutral-950 text-white border border-neutral-800 border-b-neutral-950 -mb-px'
                : 'text-neutral-400 hover:text-white hover:bg-neutral-800/50'
            }`}
          >
            {t.label}
            {t.dot && <span className="w-1.5 h-1.5 rounded-full bg-blue-500" aria-label="new preview" />}
          </button>
        )
      })}
    </div>
  )
}

function CenterContent() {
  const { centerTab } = useStore()
  if (centerTab === 'editor') {
    return (
      <PanelGroup direction="vertical" autoSaveId="shell-v-editor">
        <Panel defaultSize={65} minSize={20} id="editor" order={1}>
          <EditorPane />
        </Panel>
        <PanelResizeHandle className="h-px bg-neutral-800 hover:bg-blue-500 transition-colors" aria-label="Resize editor/terminal split" />
        <Panel defaultSize={35} minSize={15} id="terminal" order={2}>
          <TerminalPane />
        </Panel>
      </PanelGroup>
    )
  }
  if (centerTab === 'preview') {
    return (
      <PanelGroup direction="vertical" autoSaveId="shell-v-preview">
        <Panel defaultSize={65} minSize={20} id="preview" order={1}>
          <PreviewPane />
        </Panel>
        <PanelResizeHandle className="h-px bg-neutral-800 hover:bg-blue-500 transition-colors" aria-label="Resize preview/terminal split" />
        <Panel defaultSize={35} minSize={15} id="terminal" order={2}>
          <TerminalPane />
        </Panel>
      </PanelGroup>
    )
  }
  // Split: editor + preview side-by-side, terminal below
  return (
    <PanelGroup direction="vertical" autoSaveId="shell-v-split">
      <Panel defaultSize={65} minSize={20} id="topRow" order={1}>
        <PanelGroup direction="horizontal" autoSaveId="shell-h-split">
          <Panel defaultSize={50} minSize={20} id="split-editor" order={1}>
            <EditorPane />
          </Panel>
          <PanelResizeHandle className="w-px bg-neutral-800 hover:bg-blue-500 transition-colors" aria-label="Resize editor/preview split" />
          <Panel defaultSize={50} minSize={20} id="split-preview" order={2}>
            <PreviewPane />
          </Panel>
        </PanelGroup>
      </Panel>
      <PanelResizeHandle className="h-px bg-neutral-800 hover:bg-blue-500 transition-colors" aria-label="Resize split/terminal split" />
      <Panel defaultSize={35} minSize={15} id="terminal" order={2}>
        <TerminalPane />
      </Panel>
    </PanelGroup>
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
        <PanelResizeHandle className="w-px bg-neutral-800 hover:bg-blue-500 transition-colors" aria-label="Resize files panel" />

        {/* Center: tab bar + selected pane */}
        <Panel defaultSize={55} minSize={30} id="center" order={2}>
          <div className="h-full flex flex-col min-h-0">
            <CenterTabs />
            <div className="flex-1 min-h-0">
              <CenterContent />
            </div>
          </div>
        </Panel>
        <PanelResizeHandle className="w-px bg-neutral-800 hover:bg-blue-500 transition-colors" aria-label="Resize center panel" />

        {/* Chat */}
        <Panel defaultSize={29} minSize={20} maxSize={50} id="chat" order={3}>
          <ChatPane />
        </Panel>
      </PanelGroup>
    </div>
  )
}

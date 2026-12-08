import { Panel, PanelGroup, PanelResizeHandle } from 'react-resizable-panels'
import { Icon, type IconName } from '../components/Icon.js'
import { EditorPane } from '../files/Editor.js'
import { FileTree } from '../files/Tree.js'
import { PreviewPane } from '../preview/PreviewPane.js'
import { useStore, type CenterTab } from '../store/index.js'
import { TerminalPane } from '../terminal/Terminal.js'

const TABS: Array<{ id: CenterTab; label: string; icon: IconName }> = [
  { id: 'preview', label: 'Preview', icon: 'eye' },
  { id: 'code', label: 'Code', icon: 'code' },
  { id: 'terminal', label: 'Terminal', icon: 'terminal' },
]

function Tabs() {
  const { centerTab, setCenterTab, preview, openFiles, terminals } = useStore()
  const dirty = openFiles.some((f) => f.dirty)
  const live = preview.status === 'loaded' || preview.status === 'loading'

  return (
    <div role="tablist" aria-label="Workspace" className="flex items-center gap-1 p-1 rounded-xl bg-ink-950/70 border border-white/[0.06]">
      {TABS.map((t) => {
        const active = centerTab === t.id
        const badge =
          t.id === 'preview' && preview.unread && !active ? 'signal'
            : t.id === 'code' && dirty ? 'dirty'
              : null
        return (
          <button
            key={t.id}
            role="tab"
            id={`tab-${t.id}`}
            aria-selected={active}
            aria-controls={`panel-${t.id}`}
            onClick={() => setCenterTab(t.id)}
            aria-label={t.label}
            title={t.label}
            className={`relative h-8 whitespace-nowrap flex items-center gap-2 px-3 rounded-lg text-[13px] transition-all ${
              active
                ? 'bg-ink-800 text-fg shadow-[inset_0_0_0_1px_rgb(255_255_255/0.07)]'
                : 'text-fg-subtle hover:text-fg-muted'
            }`}
          >
            <Icon name={t.icon} size={15} />
            <span className="hidden @[380px]:inline">{t.label}</span>
            {t.id === 'preview' && live && <span className="size-1.5 rounded-full bg-ok" title="A dev server is running" />}
            {t.id === 'terminal' && terminals.length > 0 && <span className="text-[11px] text-fg-faint tabular-nums">{terminals.length}</span>}
            {badge === 'signal' && <span className="absolute top-1 right-1 size-1.5 rounded-full bg-signal animate-breathe" aria-label="new preview" />}
            {badge === 'dirty' && <span className="size-1.5 rounded-full bg-warn" aria-label="unsaved changes" />}
          </button>
        )
      })}
    </div>
  )
}

function CodeView() {
  return (
    <PanelGroup direction="horizontal" autoSaveId="workspace-code">
      <Panel defaultSize={26} minSize={14} maxSize={45} id="tree" order={1}>
        <div className="h-full flex flex-col bg-ink-900 border-r border-white/[0.06] min-h-0">
          <p className="h-9 shrink-0 flex items-center px-3.5 text-[11px] font-medium uppercase tracking-[0.12em] text-fg-faint">Files</p>
          <FileTree />
        </div>
      </Panel>
      <PanelResizeHandle className="w-px bg-transparent hover:bg-signal/50 data-[resize-handle-state=drag]:bg-signal transition-colors" aria-label="Resize file tree" />
      <Panel defaultSize={74} minSize={40} id="editor" order={2}>
        <EditorPane />
      </Panel>
    </PanelGroup>
  )
}

export function Workspace() {
  const { centerTab } = useStore()
  const panel = (id: CenterTab) => ({
    id: `panel-${id}`,
    role: 'tabpanel' as const,
    'aria-labelledby': `tab-${id}`,
    hidden: centerTab !== id,
    className: 'absolute inset-0',
  })

  return (
    <section className="h-full flex flex-col min-h-0 bg-ink-950" aria-label="Workspace">
      <header className="@container h-14 shrink-0 flex items-center px-3 border-b border-white/[0.06] bg-ink-900">
        <Tabs />
      </header>
      <div className="relative flex-1 min-h-0">
        {/* All three stay mounted: switching tabs keeps terminals, editor and preview state. */}
        <div {...panel('preview')}><PreviewPane /></div>
        <div {...panel('code')}><CodeView /></div>
        <div {...panel('terminal')}><TerminalPane /></div>
      </div>
    </section>
  )
}

import {
  adoptDevServer,
  agentLoop,
  appendUserMessage,
  createProcessManager,
  createSession as createCoreSession,
  DEFAULT_PROJECT_ID,
  defaultSessionState,
  previewUrl,
  startDevServerTool,
  type AgentEvent,
  type ContentBlock,
  type Db,
  type LLMProvider,
  type ManagedProcess,
  type Message,
  type MessageRepo,
  type PermissionMode,
  type PersistedDevServer,
  type ProcessManager,
  type ProjectRepo,
  type PromptResponse,
  type ResolverContext,
  type Rule,
  type RuleRow,
  type SandboxContext,
  type SandboxOrchestrator,
  type Session,
  type SessionRepo,
  type SessionState,
  type ToolRegistry,
} from '@sgent/core'
import type { SessionFanout } from '../ws/fanout.js'
import type { CaddyManager } from '../caddy/manager.js'
import type { PromptRequest } from '@sgent/core'

export interface SessionListing {
  id: string
  title: string
  createdAt: number
  lastTurnAt: number
  status: 'idle' | 'running' | 'error' | 'hibernated'
  totalInputTokens: number
  totalOutputTokens: number
  totalCacheReadTokens: number
}

export interface SessionDetail extends SessionListing {
  messages: Session['messages']
  permissionMode: PermissionMode
  /**
   * Last fanout eventId whose content `messages` already includes. A client
   * that replays the WS buffer must not render events up to this id again.
   */
  historyEventId: number
}

interface ManagedSession {
  core: Session
  title: string
  createdAt: number
  lastTurnAt: number
  status: 'idle' | 'running' | 'error' | 'hibernated'
  ctx: SandboxContext | null
  turn: number
  persistedFrom: number
  /**
   * Monotonic ord for persisted message rows. Never resets — hydration order
   * is `ORDER BY turn, ord`, and a per-batch counter restarting at 0 collides
   * with rows persisted earlier under the same turn number (e.g. the user
   * message persisted before runTurn bumps the counter). Colliding keys
   * hydrate in undefined order, splitting tool_use blocks from their
   * tool_results and producing API-rejected message histories.
   */
  persistOrd: number
  /**
   * Messages as of the last turn boundary, paired with the fanout eventId
   * they cover. GET serves this, not core.messages: mid-turn the loop pushes
   * messages whose events are also in the WS buffer, so serving the live
   * array would render the in-flight turn twice on reload.
   */
  history: Session['messages']
  historyEventId: number
  state: SessionState
  // Per-session named-process registry. Tools (start_dev_server, abort_process)
  // read/write this via SandboxContext.processManager; survives turns but is
  // discarded on hibernate (procs die with the container).
  processManager: ProcessManager
}

export type SendMessageResult =
  | { accepted: true }
  | { accepted: false; reason: 'turn_in_flight' | 'not_found' }

export interface PersistenceDeps {
  db: Db
  projects: ProjectRepo
  sessions: SessionRepo
  messages: MessageRepo
  rules: import('@sgent/core').PermissionRuleRepo
}

export interface SessionManagerOptions {
  fanout: SessionFanout
  orchestrator: SandboxOrchestrator
  provider: LLMProvider
  /** Tokens; compression starts near it. Defaults to the agent loop's own. */
  contextWindow?: number
  registry: ToolRegistry
  persistence?: PersistenceDeps
  ctxFactory?: (sessionId: string) => Promise<SandboxContext>
  serverStartedAt?: number
  // Optional: when present, preview:available events trigger Caddy route
  // registration and session deletion cleans up routes. Absent in tests.
  caddy?: CaddyManager
}

/** Longest a preview announcement waits for its Caddy route (Caddy down or slow). */
const PREVIEW_ROUTE_WAIT_MS = 5_000

/** Wait for `p`, but no longer than `ms`; its failure is logged, not thrown. */
async function withTimeout(p: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  await Promise.race([
    p.catch((err: unknown) => console.warn(`[preview] route: ${err instanceof Error ? err.message : String(err)}`)),
    new Promise<void>((r) => { timer = setTimeout(r, ms) }),
  ])
  clearTimeout(timer)
}

function ruleRowToRule(row: RuleRow): Rule {
  return {
    id: row.id,
    scope: row.scope,
    scopeId: row.scopeId,
    tool: row.tool,
    pattern: row.pattern,
    decision: row.decision,
  }
}

export class SessionManager {
  private sessions = new Map<string, ManagedSession>()
  private inFlight = new Set<string>()
  private hydrated = new Set<string>()
  /** promptId → resolve callback */
  private pendingPrompts = new Map<string, (r: PromptResponse) => void>()
  /** Per-session queue of preview events waiting for their Caddy route. */
  private previewChains = new Map<string, Promise<void>>()
  private readonly serverStartedAt: number

  constructor(private readonly opts: SessionManagerOptions) {
    this.serverStartedAt = opts.serverStartedAt ?? Date.now()
    opts.orchestrator.onSessionHibernated((id) => this.onHibernated(id))
    opts.orchestrator.onSessionRestored((id, ctx) => this.onRestored(id, ctx))
  }

  /**
   * The container is gone: its RPC client is closed, its processes are dead,
   * and a restore gets new host ports. Drop everything that pointed at it —
   * otherwise the next message runs tools on a closed client, Caddy keeps
   * proxying to a dead port, and the UI (incl. WS replay) shows a blank 502.
   */
  private onHibernated(id: string): void {
    const p = this.opts.persistence
    const ms = this.sessions.get(id)
    const ports = new Set<number>()
    if (ms) {
      ms.ctx = null
      for (const proc of ms.processManager.all()) {
        const live = proc.status === 'running' || proc.status === 'starting'
        if (live && proc.port !== undefined) ports.add(proc.port)
      }
      // Its processes died with the container. A fresh registry, not
      // reconcile(): crash counts carried over would make restored servers
      // give up after fewer crashes. state.devServers is kept — the restore
      // starts them again.
      ms.processManager = this.newProcessManager(id)
      for (const port of ms.state.previewPorts ?? []) ports.add(port)
      if (ms.state.previewPorts?.length) {
        ms.state.previewPorts = []
        p?.sessions.updateState(id, ms.state, ms.lastTurnAt)
      }
    } else {
      // Not hydrated since boot (e.g. only the file tree touched it).
      const row = p?.sessions.get(id)
      if (row?.state.previewPorts?.length) {
        for (const port of row.state.previewPorts) ports.add(port)
        p!.sessions.updateState(id, { ...row.state, previewPorts: [] }, row.updatedAt)
      }
    }
    // Through the preview queue: an `available` still waiting for its route
    // must not land after this and resurrect a dead preview.
    this.previewQueue(id, async () => {
      for (const port of ports) {
        this.opts.fanout.publish(id, {
          type: 'agent',
          event: { type: 'preview:unavailable', sessionId: id, port, reason: 'hibernated' },
        })
      }
      await this.opts.caddy?.removeSession(id)
    })
  }

  boot(): { resetCount: number } {
    const p = this.opts.persistence
    if (!p) return { resetCount: 0 }
    p.projects.upsert(DEFAULT_PROJECT_ID, 'Default')
    const resetCount = p.sessions.resetRunningToIdle()
    return { resetCount }
  }

  async create(title?: string): Promise<SessionListing> {
    const cleanTitle = title?.trim() || 'Untitled session'
    const p = this.opts.persistence

    let id: string
    let createdAt: number
    let state = defaultSessionState()

    if (p) {
      const row = p.sessions.create({
        projectId: DEFAULT_PROJECT_ID,
        title: cleanTitle,
        state,
      })
      id = row.id
      createdAt = row.createdAt
      state = row.state
    } else {
      const core = createCoreSession('__placeholder__')
      id = core.id
      createdAt = Date.now()
    }

    const core = createCoreSession('__placeholder__')
    core.id = id
    core.messages = []
    core.permissionMode = state.permissionMode
    core.totalInputTokens = state.cost.input
    core.totalOutputTokens = state.cost.output
    core.totalCacheReadTokens = state.cost.cacheRead
    if (state.circuitBreakers) {
      core.circuitBreakers = {
        compressionFailures: state.circuitBreakers.compressionFailures,
        retryFailures: { ...state.circuitBreakers.retryFailures },
        loopHashes: {},
      }
    }

    const ms: ManagedSession = {
      core,
      title: cleanTitle,
      createdAt,
      lastTurnAt: createdAt,
      status: 'idle',
      ctx: null,
      turn: 0,
      persistedFrom: 0,
      persistOrd: 0,
      history: [],
      historyEventId: this.opts.fanout.lastEventId(id),
      state,
      processManager: this.newProcessManager(id),
    }
    this.sessions.set(id, ms)
    this.hydrated.add(id)
    return this.toListing(id, ms)
  }

  async get(id: string): Promise<SessionDetail | undefined> {
    const ms = await this.hydrate(id)
    if (!ms) return undefined
    return {
      ...this.toListing(id, ms),
      messages: ms.history,
      permissionMode: ms.core.permissionMode,
      historyEventId: ms.historyEventId,
    }
  }

  async list(): Promise<SessionListing[]> {
    const p = this.opts.persistence
    if (!p) {
      return [...this.sessions.entries()]
        .map(([id, ms]) => this.toListing(id, ms))
        .sort((a, b) => b.lastTurnAt - a.lastTurnAt)
    }
    return p.sessions.list().map((row) => {
      const inMem = this.sessions.get(row.id)
      const status = inMem?.status ?? (row.status === 'running' ? 'idle' : (row.status as SessionListing['status']))
      return {
        id: row.id,
        title: row.title,
        createdAt: row.createdAt,
        lastTurnAt: row.updatedAt,
        status,
        totalInputTokens: row.state.cost.input,
        totalOutputTokens: row.state.cost.output,
        totalCacheReadTokens: row.state.cost.cacheRead,
      }
    })
  }

  async delete(id: string): Promise<boolean> {
    const p = this.opts.persistence
    let existedInDb = false
    let legacySnapshot: string | null = null
    if (p) {
      legacySnapshot = p.sessions.get(id)?.snapshotPath ?? null
      existedInDb = p.sessions.delete(id)
    }
    const ms = this.sessions.get(id)
    if (ms || existedInDb) {
      // Cancel any pending permission prompts for this session
      this.cancelPendingPromptsForSession(id, ms)
      this.sessions.delete(id)
      this.hydrated.delete(id)
      this.opts.fanout.clear(id)
      // Container, workspace volume and legacy snapshot — also for sessions
      // that are asleep or not loaded since a restart (their volumes leaked).
      try {
        await this.opts.orchestrator.destroySession(id, legacySnapshot)
      } catch {
        // best effort
      }
      // Drop any preview routes Caddy may have for this session.
      void this.opts.caddy?.removeSession(id)
      return true
    }
    return false
  }

  /** Persist which ports have live previews, so routes can be replayed after a backend restart. */
  private setPreviewPort(id: string, ms: ManagedSession, port: number, live: boolean): void {
    const ports = ms.state.previewPorts ?? []
    if (ports.includes(port) === live) return
    ms.state.previewPorts = live ? [...ports, port] : ports.filter((p) => p !== port)
    this.opts.persistence?.sessions.updateState(id, ms.state, ms.lastTurnAt)
  }

  /** Register a Caddy route for a preview server (address: orchestrator.getPreviewUpstream). */
  private async registerPreviewRoute(sessionId: string, port: number): Promise<void> {
    const caddy = this.opts.caddy
    if (!caddy) return
    // No live container: keep a route anyway (loopback), as before; it starts
    // working once the session's container is back and the route is replayed.
    const up = this.opts.orchestrator.getPreviewUpstream(sessionId, port)
      ?? { host: '127.0.0.1', port, hostHeader: `127.0.0.1:${port}` }
    await caddy.addRoute({ sessionId, port, upstreamHost: up.host, upstreamPort: up.port, hostHeader: up.hostHeader })
  }

  abort(id: string): boolean {
    const ms = this.sessions.get(id)
    if (!ms) return false
    if (!this.inFlight.has(id)) return false
    ms.core.abortController.abort()
    return true
  }

  /** Route a permission:decision from the WS client to the waiting resolver. */
  resolvePrompt(promptId: string, response: PromptResponse): boolean {
    const handler = this.pendingPrompts.get(promptId)
    if (!handler) return false
    this.pendingPrompts.delete(promptId)
    handler(response)
    return true
  }

  /** Update the title for a session. */
  async renameSession(id: string, title: string): Promise<boolean> {
    const ms = await this.hydrate(id)
    if (!ms) return false
    const cleanTitle = title.trim() || 'Untitled session'
    ms.title = cleanTitle
    const p = this.opts.persistence
    if (p) p.sessions.setTitle(id, cleanTitle)
    this.opts.fanout.publish(id, { type: 'session:renamed', sessionId: id, title: cleanTitle })
    return true
  }

  /**
   * Clear chat: forget the conversation (stored messages and the agent's
   * context) but keep everything else — files, sandbox, dev servers,
   * previews, title, permission mode and cost totals. Refused while a turn
   * runs. Open pages are told so they empty their chat.
   */
  async clearChat(id: string): Promise<'ok' | 'not_found' | 'in_flight'> {
    const ms = await this.hydrate(id)
    if (!ms) return 'not_found'
    if (this.inFlight.has(id)) return 'in_flight'
    const p = this.opts.persistence
    if (p) p.messages.deleteForSession(id)
    ms.core.messages = []
    ms.persistedFrom = 0
    // A fresh context: compression failures were about the old one.
    ms.core.circuitBreakers = { compressionFailures: 0, retryFailures: {}, loopHashes: {} }
    if (ms.state.circuitBreakers) {
      ms.state.circuitBreakers = { compressionFailures: 0, retryFailures: {} }
      p?.sessions.updateState(id, ms.state, ms.lastTurnAt)
    }
    // Everything published so far belongs to the old conversation: a page
    // that (re)loads must not replay it as chat.
    ms.history = []
    ms.historyEventId = this.opts.fanout.publish(id, { type: 'session:cleared', sessionId: id })
    return 'ok'
  }

  /** Update the permission mode for a session mid-conversation. */
  async setPermissionMode(id: string, mode: PermissionMode): Promise<boolean> {
    const ms = await this.hydrate(id)
    if (!ms) return false
    ms.core.permissionMode = mode
    ms.state.permissionMode = mode
    const p = this.opts.persistence
    if (p) {
      p.sessions.updateState(id, ms.state, ms.lastTurnAt)
    }
    return true
  }

  async sendMessage(id: string, content: string): Promise<SendMessageResult> {
    const ms = await this.hydrate(id)
    if (!ms) return { accepted: false, reason: 'not_found' }
    if (this.inFlight.has(id)) return { accepted: false, reason: 'turn_in_flight' }

    this.inFlight.add(id)
    ms.status = 'running'
    if (this.opts.persistence) this.opts.persistence.sessions.setStatus(id, 'running')

    // Signal activity before starting so the hibernator doesn't race
    this.opts.orchestrator.trackActivity(id)

    if (!ms.ctx) {
      let ctx: SandboxContext
      try {
        ctx = this.opts.ctxFactory
          ? await this.opts.ctxFactory(id)
          : await this.opts.orchestrator.ensureContainer(id)
      } catch (err) {
        this.inFlight.delete(id)
        ms.status = 'error'
        if (this.opts.persistence) this.opts.persistence.sessions.setStatus(id, 'error')
        this.opts.fanout.publish(id, {
          type: 'error',
          message: err instanceof Error ? err.message : String(err),
          recoverable: false,
        })
        return { accepted: true }
      }
      // After a hibernation restore, onRestored has attached this ctx already
      // and is restarting the dev servers. Otherwise the container is either
      // new or survived a backend restart: adopt the servers still running.
      if (ms.ctx !== ctx) {
        void this.attachCtx(id, ms, ctx, 'adopt')
        // Container preserved across a backend restart: re-register routes
        // for every saved preview (addRoute is idempotent).
        for (const port of ms.state.previewPorts ?? []) {
          void this.registerPreviewRoute(id, port)
        }
      }
    }
    const ctx = ms.ctx!

    // Auto-title from first message
    if (ms.title === 'Untitled session' && ms.core.messages.length === 0) {
      const autoTitle = content.replace(/\n/g, ' ').trim().slice(0, 60) || 'Untitled session'
      ms.title = autoTitle
      const p = this.opts.persistence
      if (p) p.sessions.setTitle(id, autoTitle)
      this.opts.fanout.publish(id, { type: 'session:renamed', sessionId: id, title: autoTitle })
    }

    appendUserMessage(ms.core, content)
    this.persistTail(id, ms)
    this.markHistory(id, ms)

    ms.core.abortController = new AbortController()
    ctx.abortSignal = ms.core.abortController.signal

    void this.runTurn(id, ms)
    return { accepted: true }
  }

  isInFlight(id: string): boolean {
    return this.inFlight.has(id)
  }

  private buildResolverCtx(id: string, ms: ManagedSession): ResolverContext {
    const p = this.opts.persistence
    const rules: Rule[] = p
      ? p.rules.list().map(ruleRowToRule)
      : []

    const fanout = this.opts.fanout
    const serverStartedAt = this.serverStartedAt

    const prompt = (req: PromptRequest): Promise<PromptResponse> => {
      // Publish user-facing permission:prompt to the fanout
      fanout.publish(id, {
        type: 'permission:prompt',
        promptId: req.promptId,
        tool: req.tool,
        input: req.input,
        reason: req.reason,
        serverStartedAt,
      })
      // Also emit as an agent event (audit trail in message history)
      fanout.publish(id, {
        type: 'agent',
        event: {
          type: 'permission:requested',
          promptId: req.promptId,
          tool: req.tool,
          input: req.input,
          reason: req.reason,
        } satisfies AgentEvent,
      })

      return new Promise<PromptResponse>((resolve, reject) => {
        const timeoutMs = 300_000 // 5 minutes
        const signal = ms.core.abortController.signal

        const finish = (response: PromptResponse) => {
          clearTimeout(timer)
          signal.removeEventListener('abort', onAbort)
          resolve(response)
        }

        const onAbort = () => {
          this.pendingPrompts.delete(req.promptId)
          fanout.publish(id, {
            type: 'agent',
            event: { type: 'permission:timeout', promptId: req.promptId } satisfies AgentEvent,
          })
          clearTimeout(timer)
          // Reject so the resolver reports via:'timeout' — resolving with
          // decision:'deny' would surface as "user denied", which misleads
          // the agent into thinking the user actively refused.
          reject(new Error('session was aborted while the permission prompt was pending'))
        }

        const timer = setTimeout(() => {
          this.pendingPrompts.delete(req.promptId)
          signal.removeEventListener('abort', onAbort)
          fanout.publish(id, {
            type: 'agent',
            event: { type: 'permission:timeout', promptId: req.promptId } satisfies AgentEvent,
          })
          reject(new Error('the permission prompt got no response within 5 minutes (the user did not deny it)'))
        }, timeoutMs)

        if (signal.aborted) {
          onAbort()
          return
        }
        signal.addEventListener('abort', onAbort, { once: true })
        this.pendingPrompts.set(req.promptId, finish)
      })
    }

    const persistRule: ResolverContext['persistRule'] = (input) => {
      if (!p) return
      // Append the new rule and update the live rules list so subsequent
      // calls in this turn see it immediately.
      const row = p.rules.add({
        scope: input.scope,
        scopeId: input.scopeId ?? null,
        tool: input.tool,
        pattern: input.pattern ?? null,
        decision: input.decision,
      })
      rules.push(ruleRowToRule(row))
    }

    return {
      sessionId: id,
      projectId: DEFAULT_PROJECT_ID,
      mode: ms.core.permissionMode,
      rules,
      prompt,
      persistRule,
      signal: ms.core.abortController.signal,
    }
  }

  private cancelPendingPromptsForSession(id: string, ms: ManagedSession | undefined): void {
    // Abort controller may already be aborted; if not, the prompts will clean
    // themselves up via the abort listener.  For sessions being deleted we
    // forcefully resolve any pending prompts as 'deny'.
    for (const [promptId, handler] of this.pendingPrompts) {
      // We don't know which promptId belongs to which session from the map alone
      // (no session association stored). Best-effort: abort the controller.
      void promptId
      void handler
    }
    if (ms) {
      ms.core.abortController.abort()
    }
  }

  private async hydrate(id: string): Promise<ManagedSession | undefined> {
    const cached = this.sessions.get(id)
    if (cached) return cached
    if (this.hydrated.has(id)) return undefined
    const p = this.opts.persistence
    if (!p) return undefined
    const row = p.sessions.get(id)
    if (!row) {
      this.hydrated.add(id)
      return undefined
    }
    const messages = p.messages.listForSession(id).map<Message>((m) => ({
      role: m.role === 'tool' ? 'user' : (m.role as 'user' | 'assistant'),
      content: m.content,
    }))
    const core = createCoreSession('__placeholder__')
    core.id = id
    core.messages = messages
    core.permissionMode = row.state.permissionMode
    core.totalInputTokens = row.state.cost.input
    core.totalOutputTokens = row.state.cost.output
    core.totalCacheReadTokens = row.state.cost.cacheRead
    if (row.state.circuitBreakers) {
      core.circuitBreakers = {
        compressionFailures: row.state.circuitBreakers.compressionFailures,
        retryFailures: { ...row.state.circuitBreakers.retryFailures },
        loopHashes: {},
      }
    }

    const ms: ManagedSession = {
      core,
      title: row.title,
      createdAt: row.createdAt,
      lastTurnAt: row.updatedAt,
      status: row.status === 'running' ? 'idle' : (row.status as ManagedSession['status']),
      ctx: null,
      turn: p.messages.maxPosition(id).turn,
      persistedFrom: messages.length,
      persistOrd: p.messages.maxPosition(id).ord + 1,
      history: messages.slice(),
      // Anything already buffered (e.g. a hibernation notice) is not chat
      // content, so the snapshot covers it.
      historyEventId: this.opts.fanout.lastEventId(id),
      state: row.state,
      processManager: this.newProcessManager(id),
    }
    this.sessions.set(id, ms)
    this.hydrated.add(id)
    return ms
  }

  private persistTail(id: string, ms: ManagedSession): void {
    const p = this.opts.persistence
    if (!p) return
    const tail = ms.core.messages.slice(ms.persistedFrom)
    if (tail.length === 0) return
    p.db.transaction(() => {
      for (const msg of tail) {
        const role = roleForPersist(msg.role, msg.content)
        p.messages.append({
          sessionId: id,
          turn: ms.turn,
          ord: ms.persistOrd++,
          role,
          content: msg.content,
        })
      }
    })
    ms.persistedFrom = ms.core.messages.length
  }

  /** Attach a sandbox context to a session. */
  private wireCtx(id: string, ms: ManagedSession, ctx: SandboxContext): void {
    // Tools (start_dev_server, abort_process) need processManager + the
    // ability to fan events out mid-turn (preview:available).
    ctx.sessionId = id
    ctx.processManager = ms.processManager
    // Preview events arrive only here, never through the agent loop's
    // event stream — tools emit them directly, also between turns when a
    // crashed dev server is restarted.
    ctx.emitEvent = (event) => {
      if (event.type === 'preview:available') {
        this.setPreviewPort(id, ms, event.port, true)
        // Route first, then tell the browser: a pane that loaded the URL
        // before Caddy had the route got the "No preview is running here"
        // page and stayed on it (v1.0 acceptance).
        this.previewQueue(id, async () => {
          await withTimeout(this.registerPreviewRoute(id, event.port), PREVIEW_ROUTE_WAIT_MS)
          this.opts.fanout.publish(id, { type: 'agent', event })
        })
      } else if (event.type === 'preview:unavailable') {
        this.setPreviewPort(id, ms, event.port, false)
        this.previewQueue(id, async () => {
          this.opts.fanout.publish(id, { type: 'agent', event })
          await this.opts.caddy?.removeRoute(id, event.port)
        })
      } else {
        this.opts.fanout.publish(id, { type: 'agent', event })
      }
    }
  }

  /**
   * Preview events of one session, in order: an `unavailable` must not
   * overtake the `available` before it while that waits for its route.
   */
  private previewQueue(id: string, step: () => Promise<void>): void {
    const prev = this.previewChains.get(id) ?? Promise.resolve()
    const next = prev.then(step).catch((err: unknown) => {
      console.warn(`[preview] ${id}: ${err instanceof Error ? err.message : String(err)}`)
    })
    this.previewChains.set(id, next)
    void next.then(() => { if (this.previewChains.get(id) === next) this.previewChains.delete(id) })
  }

  private newProcessManager(id: string): ProcessManager {
    return createProcessManager((proc) => {
      const ms = this.sessions.get(id)
      if (ms) this.recordDevServer(id, ms, proc)
    })
  }

  /**
   * Keep state.devServers in step with the registry: a server is recorded
   * once it is up and dropped once stopped (abort_process, or crash restarts
   * given up). Transient states (starting, crashed mid-restart) change nothing.
   */
  private recordDevServer(id: string, ms: ManagedSession, proc: ManagedProcess): void {
    if (!proc.spec) return
    const list = ms.state.devServers ?? []
    let next: PersistedDevServer[]
    if (proc.status === 'running' && proc.ptyId !== undefined && proc.port !== undefined) {
      const rec: PersistedDevServer = {
        name: proc.name,
        command: proc.spec.command,
        pid: proc.pid,
        ptyId: proc.ptyId,
        livePort: proc.port,
      }
      if (proc.spec.cwd !== undefined) rec.cwd = proc.spec.cwd
      if (proc.spec.port !== undefined) rec.port = proc.spec.port
      next = [...list.filter((d) => d.name !== proc.name), rec]
    } else if (proc.status === 'stopped' && list.some((d) => d.name === proc.name)) {
      next = list.filter((d) => d.name !== proc.name)
    } else {
      return
    }
    ms.state.devServers = next
    this.opts.persistence?.sessions.updateState(id, ms.state, ms.lastTurnAt)
  }

  /** A hibernated session was restored into a fresh container. */
  private onRestored(id: string, ctx: SandboxContext): void {
    const ms = this.sessions.get(id)
    // Attach synchronously when cached, so a sendMessage awaiting the same
    // ensureContainer sees ms.ctx === ctx and doesn't adopt as well.
    if (ms) {
      void this.attachCtx(id, ms, ctx, 'restart')
      return
    }
    void this.hydrate(id).then((m) => {
      if (m && !m.ctx) return this.attachCtx(id, m, ctx, 'restart')
    })
  }

  /**
   * Make `ctx` the session's sandbox and bring its dev servers back:
   * 'adopt' re-registers ones still running (backend restart) and restarts
   * the rest; 'restart' starts them all (the container is new).
   */
  private attachCtx(id: string, ms: ManagedSession, ctx: SandboxContext, mode: 'adopt' | 'restart'): Promise<void> {
    if (ms.ctx === ctx) return Promise.resolve()
    this.wireCtx(id, ms, ctx)
    ms.ctx = ctx
    return this.resumeDevServers(id, ms, ctx, mode).catch((err) => {
      console.warn(`[dev-servers] resume failed for ${id}:`, err instanceof Error ? err.message : err)
    })
  }

  private async resumeDevServers(id: string, ms: ManagedSession, ctx: SandboxContext, mode: 'adopt' | 'restart'): Promise<void> {
    for (const rec of [...(ms.state.devServers ?? [])]) {
      if (ms.ctx !== ctx) return // hibernated or replaced meanwhile
      const current = ms.processManager.get(rec.name)
      if (current && (current.status === 'running' || current.status === 'starting')) continue // agent got there first
      const spec = { command: rec.command, ...(rec.cwd !== undefined && { cwd: rec.cwd }), ...(rec.port !== undefined && { port: rec.port }) }
      if (mode === 'adopt' && (await isAlive(ctx, rec.pid, rec.livePort))) {
        adoptDevServer(ctx, rec.name, spec, { pid: rec.pid, ptyId: rec.ptyId, port: rec.livePort })
        continue
      }
      const res = await startDevServerTool.call({ name: rec.name, ...spec }, ctx)
      if (res.ok) continue
      console.warn(`[dev-servers] could not restart "${rec.name}" in ${id}: ${res.error}`)
      // Don't retry it on every restore — the agent can start it again.
      ms.state.devServers = (ms.state.devServers ?? []).filter((d) => d.name !== rec.name)
      this.opts.persistence?.sessions.updateState(id, ms.state, ms.lastTurnAt)
      if (ms.state.previewPorts?.includes(rec.livePort)) {
        ctx.emitEvent?.({ type: 'preview:unavailable', sessionId: id, port: rec.livePort, reason: 'crashed' })
      }
    }
  }

  /**
   * After a backend restart, bring back dev servers and previews that kept
   * running in containers that survived it. Without this the agent lost
   * track of them, Caddy (fresh) had no routes and the UI (fresh WS buffer)
   * no preview until the next message. Call once the orchestrator and Caddy
   * have booted.
   */
  async restorePreviews(): Promise<void> {
    const p = this.opts.persistence
    if (!p) return
    for (const row of p.sessions.list()) {
      const { previewPorts, devServers } = row.state
      if (!(previewPorts?.length || devServers?.length) || row.status === 'hibernated') continue
      try {
        await this.restoreSessionPreviews(row.id)
      } catch (err) {
        console.warn(`[previews] restore failed for ${row.id}:`, err instanceof Error ? err.message : err)
      }
    }
    await this.previewsSettled()
  }

  /** Resolves once queued preview events (all sessions, or one) are routed and published. */
  async previewsSettled(id?: string): Promise<void> {
    for (;;) {
      const pending = id === undefined ? [...this.previewChains.values()] : [this.previewChains.get(id)].filter((p) => p !== undefined)
      if (pending.length === 0) return
      await Promise.all(pending)
    }
  }

  private async restoreSessionPreviews(id: string): Promise<void> {
    const ms = await this.hydrate(id)
    if (!ms || ms.ctx || this.inFlight.has(id)) return
    const ports = [...(ms.state.previewPorts ?? [])]
    const recorded = new Set((ms.state.devServers ?? []).map((d) => d.livePort))
    const ctx = await this.opts.orchestrator.reconnectExisting(id)
    // A message attached the container meanwhile; it adopts and replays itself.
    if (ms.ctx || this.inFlight.has(id)) return
    if (!ctx) {
      // The container is gone (Docker restarted, `make down`, a stopped one
      // replaced). The workspace volume normally survives: the session is
      // then asleep, and the next visit wakes it and restarts its dev servers.
      if (await this.opts.orchestrator.markAsleepIfVolume(id)) return
      // Volume gone too: nothing is serving and there is nothing to restart.
      for (const port of ports) this.setPreviewPort(id, ms, port, false)
      if (ms.state.devServers?.length) {
        ms.state.devServers = []
        this.opts.persistence?.sessions.updateState(id, ms.state, ms.lastTurnAt)
      }
      return
    }
    await this.attachCtx(id, ms, ctx, 'adopt')
    // Previews with no dev-server record (started before records existed).
    for (const port of ports) {
      if (recorded.has(port)) continue
      if (!(await isListening(ctx, port))) {
        // Died while the backend was down — nothing watched it then.
        this.setPreviewPort(id, ms, port, false)
        continue
      }
      ctx.emitEvent!({ type: 'preview:available', sessionId: id, port, url: previewUrl(id, port) })
    }
  }

  /**
   * Snapshot history at a turn boundary. Every event for these messages has
   * been published by now (the user message has none; a turn's last event
   * precedes runTurn's finally), so the snapshot covers up to lastEventId.
   */
  private markHistory(id: string, ms: ManagedSession): void {
    ms.history = ms.core.messages.slice()
    ms.historyEventId = this.opts.fanout.lastEventId(id)
  }

  private async runTurn(id: string, ms: ManagedSession): Promise<void> {
    if (!ms.ctx) return
    const fanout = this.opts.fanout
    ms.turn++
    try {
      const resolverCtx = this.buildResolverCtx(id, ms)
      const gen = agentLoop({
        session: ms.core,
        provider: this.opts.provider,
        registry: this.opts.registry,
        ctx: ms.ctx,
        resolverCtx,
        ...(this.opts.contextWindow ? { contextWindow: this.opts.contextWindow } : {}),
      })
      let result: IteratorResult<AgentEvent, unknown>
      while (!(result = await gen.next()).done) {
        const ev = result.value
        // Keep the idle clock fresh for the whole turn, not just its start —
        // a turn longer than the idle timeout would otherwise be hibernated
        // out from under itself.
        this.opts.orchestrator.trackActivity(id)
        fanout.publish(id, { type: 'agent', event: ev })
        if (ev.type === 'tool_call_result') {
          const toolEv = ev as Extract<AgentEvent, { type: 'tool_call_result' }>
          if (toolEv.result.ok && (toolEv.name === 'write_file' || toolEv.name === 'edit_file')) {
            try {
              const val = JSON.parse(toolEv.result.value as string) as { path?: string }
              if (val?.path) fanout.publish(id, { type: 'file:changed', path: val.path, mtime: Date.now() })
            } catch { /* non-JSON result, ignore */ }
          }
        }
      }
      ms.lastTurnAt = Date.now()
      ms.status = 'idle'
    } catch (err) {
      ms.status = 'error'
      fanout.publish(id, {
        type: 'error',
        message: err instanceof Error ? err.message : String(err),
        recoverable: false,
      })
    } finally {
      this.inFlight.delete(id)
      this.persistTail(id, ms)
      this.markHistory(id, ms)
      const p = this.opts.persistence
      if (p) {
        ms.state.cost.input = ms.core.totalInputTokens
        ms.state.cost.output = ms.core.totalOutputTokens
        ms.state.cost.cacheRead = ms.core.totalCacheReadTokens
        ms.state.permissionMode = ms.core.permissionMode
        ms.state.circuitBreakers = {
          compressionFailures: ms.core.circuitBreakers.compressionFailures,
          retryFailures: { ...ms.core.circuitBreakers.retryFailures },
        }
        p.sessions.updateState(id, ms.state, ms.lastTurnAt)
        p.sessions.setStatus(id, ms.status === 'running' ? 'idle' : ms.status, ms.lastTurnAt)
      }
    }
  }

  private toListing(id: string, ms: ManagedSession): SessionListing {
    return {
      id,
      title: ms.title,
      createdAt: ms.createdAt,
      lastTurnAt: ms.lastTurnAt,
      status: ms.status,
      totalInputTokens: ms.core.totalInputTokens,
      totalOutputTokens: ms.core.totalOutputTokens,
      totalCacheReadTokens: ms.core.totalCacheReadTokens,
    }
  }

  async shutdown(): Promise<void> {
    for (const [id, ms] of this.sessions) {
      if (ms.ctx) {
        try {
          await this.opts.orchestrator.endSession(id)
        } catch {
          // best effort
        }
      }
    }
  }
}

function roleForPersist(role: 'user' | 'assistant', content: ContentBlock[]): 'user' | 'assistant' | 'tool' {
  if (role === 'assistant') return 'assistant'
  if (content.length > 0 && content.every((c) => c.type === 'tool_result')) return 'tool'
  return 'user'
}

/**
 * Is something accepting connections on `port` inside the sandbox? Probed
 * from within the container: a host-side probe can't tell, since Docker's
 * port proxy accepts connections even when nothing listens behind it.
 */
async function isAlive(ctx: SandboxContext, pid: number, port: number): Promise<boolean> {
  if (ctx.type !== 'sandbox-rpc' || !ctx.rpcClient) return true
  const res = await ctx.rpcClient.call<{ exitCode: number | null }>('run_command', {
    command: `kill -0 ${pid} 2>/dev/null && (exec 3<>/dev/tcp/127.0.0.1/${port}) 2>/dev/null`,
    timeout: 5_000,
  })
  return res.ok && res.value?.exitCode === 0
}

async function isListening(ctx: SandboxContext, port: number): Promise<boolean> {
  if (ctx.type !== 'sandbox-rpc' || !ctx.rpcClient) return true
  const res = await ctx.rpcClient.call<{ exitCode: number | null }>('run_command', {
    command: `(exec 3<>/dev/tcp/127.0.0.1/${port}) 2>/dev/null`,
    timeout: 5_000,
  })
  return res.ok && res.value?.exitCode === 0
}

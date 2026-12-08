import { timingSafeEqual } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import { WebSocketServer } from 'ws'
import { makeAbortProcessHandler } from './handlers/abort-process.js'
import { makeDeleteFileHandler } from './handlers/delete-file.js'
import { makeListDirHandler } from './handlers/list-dir.js'
import { makeMoveFileHandler } from './handlers/move-file.js'
import { createPtyStore } from './handlers/pty.js'
import { makeReadFileHandler } from './handlers/read-file.js'
import { makeRunCommandHandler } from './handlers/run-command.js'
import { makeSearchTextHandler } from './handlers/search-text.js'
import { makeWebFetchHandler } from './handlers/web-fetch.js'
import { makeWriteFileHandler } from './handlers/write-file.js'
import {
  isRpcRequest,
  isPtyControl,
  type Handler,
  type RpcResponse,
} from './protocol.js'
import { Workspace } from './workspace.js'

export interface ServerOptions {
  workspace: Workspace
  port: number
  host?: string
  /**
   * Shared secret the backend sends as `Authorization: Bearer <token>`.
   * Connections without it are refused before the WebSocket opens, so other
   * sandboxes on the same network (and other local processes in dev mode)
   * can't drive this one. The entry point requires it; only tests omit it.
   */
  token?: string
}

/** Constant-time check of an `Authorization: Bearer <token>` header. */
export function bearerMatches(header: string | undefined, token: string): boolean {
  const m = /^Bearer (.+)$/.exec(header ?? '')
  if (!m) return false
  const got = Buffer.from(m[1]!)
  const want = Buffer.from(token)
  return got.length === want.length && timingSafeEqual(got, want)
}

export function startServer(opts: ServerOptions): { wss: WebSocketServer; close: () => Promise<void> } {
  // Process-level PTY store: PTYs survive individual WS connections so dev
  // servers keep running across backend restarts (tsx --watch). A new backend
  // connection reattaches to the existing PTYs via attachWs().
  const ptyStore = createPtyStore(opts.workspace)

  // Connection-independent handlers. The PTY-dependent ones (start_dev_server,
  // abort_process) reference the process-level ptyStore, not a per-connection
  // object, so they work correctly after a reconnect.
  const staticHandlers: Record<string, Handler> = {
    read_file: makeReadFileHandler(opts.workspace),
    write_file: makeWriteFileHandler(opts.workspace),
    list_dir: makeListDirHandler(opts.workspace),
    run_command: makeRunCommandHandler(opts.workspace),
    delete_file: makeDeleteFileHandler(opts.workspace),
    move_file: makeMoveFileHandler(opts.workspace),
    search_text: makeSearchTextHandler(opts.workspace),
    web_fetch: makeWebFetchHandler(),
  }

  const handlers: Record<string, Handler> = {
    ...staticHandlers,
    start_dev_server: makeStartDevServerHandler(ptyStore),
    abort_process: makeAbortProcessHandler({ closePty: ptyStore.closePty }),
  }

  const token = opts.token
  const wss = new WebSocketServer({
    host: opts.host ?? '127.0.0.1',
    port: opts.port,
    ...(token
      ? { verifyClient: (info: { req: IncomingMessage }) => bearerMatches(info.req.headers['authorization'], token) }
      : {}),
  })

  wss.on('connection', (ws) => {
    // Redirect PTY output to the new socket. Any PTYs that were running while
    // the WS was disconnected resume streaming immediately.
    ptyStore.attachWs(ws)

    ws.on('message', async (raw) => {
      let parsed: unknown
      try {
        parsed = JSON.parse(raw.toString())
      } catch {
        // Malformed JSON — drop silently.
        return
      }

      // PTY channel: messages with `kind: 'pty:*'`
      if (isPtyControl(parsed)) {
        ptyStore.handle(parsed)
        return
      }

      if (!isRpcRequest(parsed)) {
        // Can't reply meaningfully without an `id`. Drop.
        return
      }

      const handler = handlers[parsed.tool]
      let response: RpcResponse
      if (!handler) {
        response = { id: parsed.id, ok: false, error: `Unknown tool: ${parsed.tool}` }
      } else {
        try {
          const result = await handler(parsed.input)
          response = result.ok
            ? { id: parsed.id, ok: true, value: result.value }
            : { id: parsed.id, ok: false, error: result.error }
        } catch (err) {
          response = {
            id: parsed.id,
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          }
        }
      }

      try {
        ws.send(JSON.stringify(response))
      } catch {
        // Connection closed mid-handle. Nothing to do.
      }
    })

    ws.on('close', () => {
      // Don't kill PTYs — just detach the socket so output is silently
      // dropped until the next connection arrives. PTYs are cleaned up in
      // close() below when the container is actually torn down.
      ptyStore.detachWs()
    })
  })

  const close = (): Promise<void> => {
    ptyStore.cleanup()
    return new Promise((resolveClose, rejectClose) => {
      wss.close((err) => (err ? rejectClose(err) : resolveClose()))
    })
  }

  return { wss, close }
}

// ── start_dev_server handler ──────────────────────────────────────────────────
type PtyStore = ReturnType<typeof createPtyStore>

function makeStartDevServerHandler(ptyMgr: PtyStore): Handler {
  return async function startDevServerHandler(input: unknown): Promise<{ ok: true; value: unknown } | { ok: false; error: string }> {
    if (typeof input !== 'object' || input === null) {
      return { ok: false, error: 'Invalid input: expected object' }
    }
    const o = input as Record<string, unknown>
    const name = o['name']
    const command = o['command']
    const cwd = o['cwd']
    if (typeof name !== 'string' || name.length === 0) {
      return { ok: false, error: 'Invalid input: name must be non-empty string' }
    }
    if (typeof command !== 'string' || command.length === 0) {
      return { ok: false, error: 'Invalid input: command must be non-empty string' }
    }
    const ptyId = `devserver-${name}-${Date.now().toString(36)}`
    const spawnArgs: { ptyId: string; command: string; cwd?: string } = { ptyId, command }
    if (typeof cwd === 'string' && cwd.length > 0) spawnArgs.cwd = cwd
    const result = ptyMgr.spawnCommand(spawnArgs)
    if ('error' in result) return { ok: false, error: result.error }
    return { ok: true, value: { ptyId, pid: result.pid } }
  }
}

// Direct-execution entry point: only run the server if this file is the
// process's main module. When imported (by tests) we just export startServer.
const isMain =
  process.argv[1] !== undefined &&
  (import.meta.url === `file://${process.argv[1]}` ||
    import.meta.url.endsWith(process.argv[1]))

if (isMain) {
  const root = process.env['WORKSPACE'] ?? '/workspace'
  const port = parseInt(process.env['RPC_PORT'] ?? '7700', 10)
  const host = process.env['RPC_HOST'] ?? '127.0.0.1'
  // Read the token, then drop it from the environment so commands and dev
  // servers this agent starts don't inherit it.
  const token = process.env['SGENT_RPC_TOKEN']
  delete process.env['SGENT_RPC_TOKEN']
  if (!token) {
    console.error('[sandbox-rpc] SGENT_RPC_TOKEN is not set; refusing to start without it (the Sgent backend sets it on every sandbox)')
    process.exit(1)
  }
  const { wss } = startServer({ workspace: new Workspace(root), port, host, token })
  wss.on('listening', () => {
    console.log(`[sandbox-rpc] listening on ws://${host}:${port} (workspace=${root})`)
  })
  process.on('SIGINT', () => {
    console.log('\n[sandbox-rpc] shutting down')
    wss.close(() => process.exit(0))
  })
  process.on('SIGTERM', () => wss.close(() => process.exit(0)))
}

import { WebSocketServer } from 'ws'
import { makeDeleteFileHandler } from './handlers/delete-file.js'
import { makeListDirHandler } from './handlers/list-dir.js'
import { makeMoveFileHandler } from './handlers/move-file.js'
import { makePtyManager } from './handlers/pty.js'
import { makeReadFileHandler } from './handlers/read-file.js'
import { makeRunCommandHandler } from './handlers/run-command.js'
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
}

export function startServer(opts: ServerOptions): { wss: WebSocketServer; close: () => Promise<void> } {
  const handlers: Record<string, Handler> = {
    read_file: makeReadFileHandler(opts.workspace),
    write_file: makeWriteFileHandler(opts.workspace),
    list_dir: makeListDirHandler(opts.workspace),
    run_command: makeRunCommandHandler(opts.workspace),
    delete_file: makeDeleteFileHandler(opts.workspace),
    move_file: makeMoveFileHandler(opts.workspace),
  }

  const wss = new WebSocketServer({ host: opts.host ?? '127.0.0.1', port: opts.port })

  wss.on('connection', (ws) => {
    const ptyMgr = makePtyManager(opts.workspace, ws)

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
        ptyMgr.handle(parsed)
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
      ptyMgr.cleanup()
    })
  })

  const close = (): Promise<void> =>
    new Promise((resolveClose, rejectClose) => {
      wss.close((err) => (err ? rejectClose(err) : resolveClose()))
    })

  return { wss, close }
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
  const { wss } = startServer({ workspace: new Workspace(root), port, host })
  wss.on('listening', () => {
    console.log(`[sandbox-rpc] listening on ws://${host}:${port} (workspace=${root})`)
  })
  process.on('SIGINT', () => {
    console.log('\n[sandbox-rpc] shutting down')
    wss.close(() => process.exit(0))
  })
  process.on('SIGTERM', () => wss.close(() => process.exit(0)))
}

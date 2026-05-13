// Module-level registry that bridges Zustand store (WS events) with
// xterm Terminal instances that live inside React components.
// Components register themselves here so the store can call term.write() directly.

interface PtyHandle {
  write: (data: string) => void
  dispose: () => void
}

const registry = new Map<string, PtyHandle>()

export function registerPty(ptyId: string, handle: PtyHandle): () => void {
  registry.set(ptyId, handle)
  return () => registry.delete(ptyId)
}

export function writeToPty(ptyId: string, data: string): void {
  registry.get(ptyId)?.write(data)
}

export function disposePty(ptyId: string): void {
  registry.get(ptyId)?.dispose()
  registry.delete(ptyId)
}

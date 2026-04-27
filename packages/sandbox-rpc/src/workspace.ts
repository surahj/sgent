import { resolve, sep } from 'node:path'

export class WorkspaceEscape extends Error {
  constructor(requested: string) {
    super(`Path escapes workspace: ${requested}`)
    this.name = 'WorkspaceEscape'
  }
}

/**
 * A bounded view of a directory tree. `resolve()` returns an absolute path
 * GUARANTEED to live inside `root` — any traversal attempt throws WorkspaceEscape.
 *
 * Why we need this: the agent is untrusted code running inside a sandbox.
 * Even though Docker provides isolation, the RPC server is the API the agent
 * talks to — it must not let a request escape /workspace.
 */
export class Workspace {
  readonly root: string
  // Cached for fast prefix comparison; always ends with sep.
  private readonly rootWithSep: string

  constructor(root: string) {
    this.root = resolve(root)
    this.rootWithSep = this.root.endsWith(sep) ? this.root : this.root + sep
  }

  /**
   * Resolve a request path within the workspace.
   * - paths already absolute under the workspace (`/workspace/foo`) are honored as-is
   *   (prevents the `/workspace/workspace/foo` double-prefix bug)
   * - other paths are treated as relative to root after stripping leading slashes
   *   (so `/index.js` and `index.js` both resolve to `<root>/index.js`)
   * - empty / `.` / bare `/` → root
   * - any path that resolves outside root → throws WorkspaceEscape
   */
  resolve(requestPath: string): string {
    let target: string
    if (requestPath === this.root) {
      // Exact root reference (no trailing slash)
      target = this.root
    } else if (requestPath.startsWith(this.rootWithSep)) {
      // Already absolute under workspace — keep as-is, but still validate via the
      // resolve() call below to normalize and catch traversal like /workspace/../etc
      target = requestPath
    } else {
      target = requestPath.replace(/^\/+/, '')
    }

    const abs = resolve(this.root, target)
    if (abs !== this.root && !abs.startsWith(this.rootWithSep)) {
      throw new WorkspaceEscape(requestPath)
    }
    return abs
  }
}

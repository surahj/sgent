export type PermissionMode = 'default' | 'acceptEdits' | 'plan' | 'bypassPermissions'

// New sessions: edits go ahead, commands ask (decided for v1.0).
export const DEFAULT_MODE: PermissionMode = 'acceptEdits'

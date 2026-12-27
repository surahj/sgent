import { describe, expect, test } from 'bun:test'
import type { Tool } from '../../types.js'
import { DEFAULT_MODE, type PermissionMode } from '../modes.js'
import { resolvePermission, type ResolverContext } from '../resolver.js'
import type { Rule } from '../rules.js'
import { defaultSessionState } from '../../db/repo.js'
import {
  sandboxListDirTool,
  sandboxReadFileTool,
  sandboxWriteFileTool,
} from '../../tools/sandbox/index.js'
import { editFileTool } from '../../tools/sandbox/edit-file.js'
import { runCommandTool } from '../../tools/sandbox/run-command.js'
import { isCommandConcurrencySafe, isCommandReadOnly } from '../../tools/sandbox/command-classifier.js'
import { startDevServerTool } from '../../tools/start_dev_server.js'
import { searchTextTool } from '../../tools/search_text.js'
import { deployTool } from '../../tools/deploy.js'

// v1.0 phase 34 (acceptance, bug B): every sandbox tool returned 'allow' from
// checkPermissions, which the resolver honours before looking at the mode, so
// "Ask first" and "Auto-edit" never asked for a command or an edit (an `rm -f`
// ran unprompted) and Plan mode let writes through. These use the real tools.

type Outcome = 'allow' | 'prompt' | 'deny'

async function outcome(tool: Tool, input: unknown, mode: PermissionMode, rules: Rule[] = []): Promise<Outcome> {
  let prompted = false
  const ctx: ResolverContext = {
    sessionId: 's1',
    projectId: 'p1',
    mode,
    rules,
    prompt: async () => {
      prompted = true
      return { decision: 'allow', scope: 'once' } as never
    },
    persistRule: () => {},
    signal: new AbortController().signal,
  }
  const r = await resolvePermission(tool, input, ctx)
  if (prompted) return 'prompt'
  return r.kind === 'allow' ? 'allow' : 'deny'
}

const t = (tool: unknown) => tool as Tool
const CASES: Array<{ label: string; tool: Tool; input: unknown; expect: Record<PermissionMode, Outcome> }> = [
  { label: 'write_file', tool: t(sandboxWriteFileTool), input: { path: '/workspace/a.txt', content: 'x' },
    expect: { default: 'prompt', acceptEdits: 'allow', plan: 'deny', bypassPermissions: 'allow' } },
  { label: 'edit_file', tool: t(editFileTool), input: { path: '/workspace/a.txt', old_string: 'x', new_string: 'y' },
    expect: { default: 'prompt', acceptEdits: 'allow', plan: 'deny', bypassPermissions: 'allow' } },
  { label: 'run_command rm', tool: t(runCommandTool), input: { command: 'rm -f /workspace/api/index.html' },
    expect: { default: 'prompt', acceptEdits: 'prompt', plan: 'deny', bypassPermissions: 'allow' } },
  { label: 'run_command npm install', tool: t(runCommandTool), input: { command: 'npm install' },
    expect: { default: 'prompt', acceptEdits: 'prompt', plan: 'deny', bypassPermissions: 'allow' } },
  { label: 'run_command ls -la (read-only)', tool: t(runCommandTool), input: { command: 'ls -la /workspace' },
    expect: { default: 'allow', acceptEdits: 'allow', plan: 'allow', bypassPermissions: 'allow' } },
  { label: 'run_command git status', tool: t(runCommandTool), input: { command: 'git status' },
    expect: { default: 'prompt', acceptEdits: 'prompt', plan: 'allow', bypassPermissions: 'allow' } },
  { label: 'start_dev_server', tool: t(startDevServerTool), input: { name: 'web', command: 'npm run dev' },
    expect: { default: 'prompt', acceptEdits: 'prompt', plan: 'deny', bypassPermissions: 'allow' } },
  { label: 'read_file', tool: t(sandboxReadFileTool), input: { path: '/workspace/a.txt' },
    expect: { default: 'allow', acceptEdits: 'allow', plan: 'allow', bypassPermissions: 'allow' } },
  { label: 'list_dir', tool: t(sandboxListDirTool), input: { path: '/workspace' },
    expect: { default: 'allow', acceptEdits: 'allow', plan: 'allow', bypassPermissions: 'allow' } },
  { label: 'search_text', tool: t(searchTextTool), input: { pattern: 'foo' },
    expect: { default: 'allow', acceptEdits: 'allow', plan: 'allow', bypassPermissions: 'allow' } },
  { label: 'deploy', tool: t(deployTool), input: { projectPath: 'site', projectName: 'sgent-test' },
    expect: { default: 'prompt', acceptEdits: 'prompt', plan: 'deny', bypassPermissions: 'allow' } },
]

describe('permission modes with the real tools', () => {
  for (const c of CASES) {
    for (const mode of Object.keys(c.expect) as PermissionMode[]) {
      test(`${c.label} in ${mode} → ${c.expect[mode]}`, async () => {
        expect(await outcome(c.tool, c.input, mode)).toBe(c.expect[mode])
      })
    }
  }

  test('an "always allow" rule still skips the prompt', async () => {
    const rules: Rule[] = [{
      id: 'r1', scope: 'global', tool: 'run_command', pattern: 'npm *', decision: 'allow', createdAt: 0,
    } as Rule]
    expect(await outcome(t(runCommandTool), { command: 'npm install' }, 'acceptEdits', rules)).toBe('allow')
    expect(await outcome(t(runCommandTool), { command: 'rm -rf x' }, 'acceptEdits', rules)).toBe('prompt')
  })

  test('new sessions start in Auto-edit', () => {
    expect(DEFAULT_MODE).toBe('acceptEdits')
    expect(defaultSessionState().permissionMode).toBe('acceptEdits')
  })
})

describe('read-only commands (run without asking)', () => {
  const readOnly = [
    'ls', 'ls -la /workspace', 'cat package.json', 'head -n 5 a.txt', 'tail -n 20 log', 'wc -l a.txt',
    'grep -rn foo src', 'rg foo', 'find . -name "*.ts"', 'tree -L 2', 'pwd', 'whoami', 'env', 'printenv HOME',
    'which node', 'command -v node', 'date', 'hostname -s', 'node --version', 'npm -v',
    'ls && cat a.txt', 'cat a.txt | grep foo', 'FOO=1 ls',
  ]
  for (const cmd of readOnly) {
    test(`"${cmd}" is read-only`, () => expect(isCommandReadOnly(cmd)).toBe(true))
  }

  const notReadOnly = [
    'rm -f a.txt', 'npm install', 'npx -y http-server', 'node server.js', 'python3 -m http.server 3000',
    'find . -delete', 'find . -name x -exec rm {} \\;', 'find . -execdir sh -c x \\;', 'find . -fprint out',
    'env rm -rf /workspace', 'env -i sh -c x', 'env -S "rm x"', 'command rm x', 'date -s 2020-01-01',
    'hostname newname', 'tree -o out.txt', 'file -C -m magic', 'rg --pre ./x foo', 'ack --pager=less foo',
    'git status', 'git log', 'git branch -D main', 'git branch feature', 'git remote add o https://x',
    'git diff --output=x', 'cat a > b', 'ls; rm a', 'ls && rm a', 'echo $(rm a)', 'echo `rm a`', 'ls &',
    'tail -f log', '/bin/rm a', 'FOO=1 rm a', '',
  ]
  for (const cmd of notReadOnly) {
    test(`"${cmd}" is not read-only`, () => expect(isCommandReadOnly(cmd)).toBe(false))
  }

  test('git reads are still safe to run concurrently (and allowed in Plan mode)', () => {
    for (const cmd of ['git status', 'git log', 'git diff', 'git branch', 'git branch -a', 'git remote -v']) {
      expect(isCommandConcurrencySafe(cmd)).toBe(true)
    }
    for (const cmd of ['git branch -D x', 'git branch new', 'git remote add o u', 'git log --output=x', 'git diff --ext-diff']) {
      expect(isCommandConcurrencySafe(cmd)).toBe(false)
    }
  })
})

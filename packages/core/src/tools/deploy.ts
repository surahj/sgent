import { z } from 'zod'
import type { SandboxContext, Tool } from '../types.js'
import type { RunCommandResult } from './sandbox/run-command.js'

const CF_PROJECT_NAME_RE = /^[a-z0-9][a-z0-9-]{0,61}[a-z0-9]$/
const PROJECT_NOT_FOUND_RE = /project.*(not found|does not exist)|no pages project/i
// Cloudflare's "An unknown error occurred … [code: 8000000]" was seen on a
// first project create that worked on retry; plus generic network/5xx text.
const TRANSIENT_RE = /\[code: 8000000\]|unknown error occurred|internal server error|bad gateway|service unavailable|gateway time-?out|ECONNRESET|ETIMEDOUT|EAI_AGAIN|fetch failed|socket hang up/i
// A retry after an error that the API had actually processed.
const ALREADY_EXISTS_RE = /already exists|\[code: 8000002\]/i

/** Waits between project-create attempts. Tests set these to 0. */
export const deployTiming = { createRetryDelaysMs: [2_000, 5_000] }

function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]/g, '')
}

export function validateProjectName(name: string): { ok: true } | { ok: false; error: string } {
  if (!CF_PROJECT_NAME_RE.test(name)) {
    return {
      ok: false,
      error: `Invalid project name "${name}". Must be lowercase alphanumeric with optional hyphens, 2–63 chars, no leading/trailing hyphen.`,
    }
  }
  return { ok: true }
}

export function parseDeployUrl(output: string): string | undefined {
  const patterns = [
    // "Deployed to: https://..."
    /[Dd]eployed to:\s*(https?:\/\/\S+)/,
    // "Success! URL: https://..."
    /[Uu][Rr][Ll]:\s*(https?:\/\/\S+)/,
    // "Deployment complete ... https://..."
    /[Dd]eployment complete[^h]*(https?:\/\/\S+)/,
    // "https://anything.pages.dev" fallback
    /(https?:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)*\.pages\.dev)/,
  ]
  for (const p of patterns) {
    const m = p.exec(output)
    if (m?.[1]) return m[1].replace(/[,\s.]+$/, '')
  }
}

const schema = z.object({
  projectPath: z.string().describe('Build output dir inside /workspace (e.g. "dist" or "out")'),
  projectName: z.string().describe('Cloudflare Pages project name (lowercase, hyphens only, 2–63 chars)'),
})

type Input = z.infer<typeof schema>
type Output = {
  /** The project's production address — serves (with TLS) right away. */
  url: string
  /** This exact deployment. Brand-new projects' hash URLs can fail TLS for a few minutes. */
  deploymentUrl: string
  projectName: string
}

const DESCRIPTION = `Deploy a project to Cloudflare Pages using Wrangler.

Requires CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID to be set in the
environment. Automatically creates the Pages project if it doesn't exist.
Returns the project's production URL (https://<project>.pages.dev) and the
deployment's own URL, and emits a deploy:done event in the UI.

Project name must be lowercase alphanumeric with optional hyphens (2-63 chars).`

export const deployTool: Tool<Input, Output> = {
  name: 'deploy',
  description: DESCRIPTION,
  inputSchema: schema,

  call: async (input, ctx) => {
    if (!ctx.rpcClient) return { ok: false, error: 'No RPC client available' }

    const nameCheck = validateProjectName(input.projectName)
    if (!nameCheck.ok) return { ok: false, error: nameCheck.error }

    // Check credentials exist in sandbox env
    const credError = await checkCredentials(ctx)
    if (credError) return { ok: false, error: credError }

    // Pre-flight: verify wrangler is available
    const wranglerOk = await checkWrangler(ctx)
    if (!wranglerOk) {
      return { ok: false, error: 'Wrangler not found in sandbox. The sandbox image must include wrangler@3.' }
    }

    const deployResult = await runWranglerDeploy(ctx, input)
    if (!deployResult.ok) {
      if (!deployResult.needsCreate) return { ok: false, error: deployResult.error }

      // Project doesn't exist — create it then retry
      const createError = await createProject(ctx, input.projectName)
      if (createError) return { ok: false, error: createError }

      const retry = await runWranglerDeploy(ctx, input)
      if (!retry.ok) return { ok: false, error: retry.error }
      return finalize(ctx, retry, input.projectName)
    }

    return finalize(ctx, deployResult, input.projectName)
  },

  isConcurrencySafe: () => false,
  isReadOnly: () => false,
  checkPermissions: () => 'ask',
}

function finalize(
  ctx: SandboxContext,
  deployed: { url: string; aliasUrl?: string },
  projectName: string,
): { ok: true; value: Output } {
  const deploymentUrl = deployed.url
  // Deploying to the production branch (main, for projects we create): the
  // project address serves it and, unlike a new project's hash URL, has TLS
  // at once. For a project whose production branch is something else,
  // Wrangler prints a branch alias URL instead — the project address would
  // still show the old production build.
  const url = deployed.aliasUrl ?? `https://${projectName}.pages.dev`
  ctx.emitEvent?.({ type: 'deploy:done', url, projectName })
  return { ok: true, value: { url, deploymentUrl, projectName } }
}

/** Create the Pages project, retrying transient API failures. Returns an error message or null. */
async function createProject(ctx: SandboxContext, projectName: string): Promise<string | null> {
  const delays = deployTiming.createRetryDelaysMs
  for (let attempt = 0; ; attempt++) {
    const r = await ctx.rpcClient!.call<RunCommandResult>('run_command', {
      command: `wrangler pages project create ${projectName} --production-branch main`,
      timeout: 60_000,
    })
    if (r.ok && r.value?.exitCode === 0) return null
    // Non-zero exits arrive as ok:false with stderr in the error string.
    const text = stripAnsi(r.ok ? `${r.value?.stdout ?? ''}\n${r.value?.stderr ?? ''}` : (r.error ?? 'unknown error')).trim()
    if (ALREADY_EXISTS_RE.test(text)) return null
    if (!TRANSIENT_RE.test(text) || attempt >= delays.length) {
      const tries = attempt > 0 ? ` (after ${attempt + 1} attempts)` : ''
      return `Could not create Pages project "${projectName}"${tries}: ${text.slice(0, 400)}`
    }
    await new Promise((resolve) => setTimeout(resolve, delays[attempt]))
  }
}

async function checkCredentials(ctx: SandboxContext): Promise<string | null> {
  for (const varName of ['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID']) {
    const r = await ctx.rpcClient!.call<RunCommandResult>('run_command', {
      command: `printenv ${varName}`,
      timeout: 5_000,
    })
    if (!r.ok || !r.value?.stdout?.trim()) {
      return `${varName} not set — add to .env and restart the server`
    }
  }
  return null
}

async function checkWrangler(ctx: SandboxContext): Promise<boolean> {
  const r = await ctx.rpcClient!.call<RunCommandResult>('run_command', {
    command: 'wrangler --version',
    timeout: 10_000,
  })
  return r.ok && r.value?.exitCode === 0
}

type DeployOutcome =
  | { ok: true; url: string; aliasUrl?: string }
  | { ok: false; error: string; needsCreate?: boolean }

async function runWranglerDeploy(ctx: SandboxContext, input: Input): Promise<DeployOutcome> {
  const cmd = [
    'wrangler pages deploy',
    input.projectPath,
    `--project-name ${input.projectName}`,
    '--branch main',
  ].join(' ')

  const result = await ctx.rpcClient!.call<RunCommandResult>('run_command', {
    command: cmd,
    timeout: 120_000,
  })

  if (!result.ok) {
    // Non-zero exits surface here as ok:false with the stderr embedded in
    // the error string — the not-found detection must run on this path or
    // the auto-create fallback never triggers.
    const errText = stripAnsi(result.error ?? 'Wrangler RPC call failed')
    if (PROJECT_NOT_FOUND_RE.test(errText)) {
      return { ok: false, error: `Project "${input.projectName}" not found`, needsCreate: true }
    }
    return { ok: false, error: errText.slice(0, 500) }
  }

  const { exitCode, stdout = '', stderr = '' } = result.value ?? {}
  const combined = `${stdout}\n${stderr}`

  if (exitCode !== 0) {
    if (PROJECT_NOT_FOUND_RE.test(combined)) {
      return { ok: false, error: `Project "${input.projectName}" not found`, needsCreate: true }
    }
    return { ok: false, error: combined.trim().slice(0, 500) || 'Wrangler deploy failed (non-zero exit)' }
  }

  const url = parseDeployUrl(combined)
  if (!url) {
    return {
      ok: false,
      error: `Deploy succeeded but could not parse URL from output:\n${combined.slice(0, 400)}`,
    }
  }

  const aliasUrl = /alias URL:\s*(https?:\/\/\S+)/i.exec(stripAnsi(combined))?.[1]?.replace(/[,\s.]+$/, '')
  return aliasUrl ? { ok: true, url, aliasUrl } : { ok: true, url }
}

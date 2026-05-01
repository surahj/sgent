/**
 * Phase 15 — hibernation smoke test.
 * Requires Docker running and sgent-sandbox:local image present.
 *
 * Run: pnpm --filter @sgent/core smoke:hibernate
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { PassThrough } from 'node:stream'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import Docker from 'dockerode'
import { openSgentDb } from '../db/index.js'
import { SandboxOrchestrator } from './orchestrator.js'
import { Hibernator } from './hibernation.js'

const docker = new Docker()
const IMAGE = process.env['SGENT_SANDBOX_IMAGE'] ?? 'sgent-sandbox:local'

let passed = 0
let failed = 0

function ok(cond: unknown, label: string): void {
  if (cond) { passed++; process.stdout.write('.') }
  else { failed++; process.stdout.write(`\n✗ ${label}\n`) }
}
function eq<T>(a: T, b: T, label: string): void {
  ok(a === b, `${label}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`)
}

async function execInContainer(containerId: string, cmd: string[]): Promise<string> {
  const c = docker.getContainer(containerId)
  const exec = await c.exec({ Cmd: cmd, AttachStdout: true, AttachStderr: true })
  const stream = await exec.start({ hijack: true, stdin: false })
  return new Promise((resolve, reject) => {
    const stdout = new PassThrough()
    const chunks: Buffer[] = []
    stdout.on('data', (d: Buffer) => chunks.push(d))
    // Docker exec streams are multiplexed: demux to extract stdout only
    docker.modem.demuxStream(stream, stdout, new PassThrough())
    stream.on('end', () => resolve(Buffer.concat(chunks).toString().trim()))
    stream.on('error', reject)
  })
}

async function sha256InContainer(containerId: string, path: string): Promise<string> {
  const out = await execInContainer(containerId, ['sh', '-c', `sha256sum ${path} | cut -d' ' -f1`])
  return out.trim()
}

async function main(): Promise<void> {
  console.log('Phase 15 (hibernation) smoke\n')

  const dir = mkdtempSync(join(tmpdir(), 'sgent-hib-'))
  const dbPath = join(dir, 'sgent.db')
  const snapshotDir = join(dir, 'snapshots')

  try {
    const opened = openSgentDb(dbPath)
    const { sessions } = opened

    const sessionRow = sessions.create({ projectId: 'default', title: 'hib test', state: { permissionMode: 'default', cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, lastEventId: 0 } })
    const SESSION_ID = sessionRow.id

    const orchestrator = new SandboxOrchestrator({
      image: IMAGE,
      memoryBytes: 512 * 1024 * 1024,
      cpus: 1,
      sessionRepo: sessions,
      idleMs: 60_000,
      snapshotDir,
      maxSnapshotBytes: 100 * 1024 * 1024,
    })

    // Must call boot() so the hibernator is created with the onHibernated callback
    await orchestrator.boot(dir)

    // ── Start a container and write files into /workspace
    process.stdout.write('[start-container] ')
    const ctx = await orchestrator.startSession(SESSION_ID)
    ok(ctx.type === 'sandbox-rpc', 'container started')
    const s = orchestrator.activeSessions()
    ok(s.includes(SESSION_ID), 'session active')

    const containerId = (orchestrator as unknown as { sessions: Map<string, { containerId: string }> }).sessions.get(SESSION_ID)!.containerId

    // Write 5 files with known content into the container's /workspace
    process.stdout.write('\n[write-files] ')
    const files: Array<{ name: string; content: string; sha: string }> = []
    for (let i = 0; i < 5; i++) {
      const content = `file-${i}-content-${'x'.repeat(1024)}`
      const sha = createHash('sha256').update(content).digest('hex')
      files.push({ name: `file${i}.txt`, content, sha })
      await execInContainer(containerId, ['sh', '-c', `echo -n '${content.replace(/'/g, "'\\''")}' > /workspace/file${i}.txt`])
    }
    ok(files.length === 5, 'wrote 5 files')

    // Verify SHA in container before hibernating
    const shasBefore = await Promise.all(
      files.map((f) => sha256InContainer(containerId, `/workspace/${f.name}`))
    )
    ok(shasBefore.every((s, i) => s === files[i]!.sha), 'SHA matches before hibernate')

    // ── Hibernate via orchestrator (properly cleans up in-memory state)
    process.stdout.write('\n[hibernate] ')
    const hibResult = await orchestrator.hibernateSession(SESSION_ID)
    ok(hibResult.ok, `hibernate succeeded: ${hibResult.ok ? '' : (hibResult as { reason: string }).reason}`)

    if (hibResult.ok) {
      // Container should be gone
      const running = await docker.listContainers({ filters: { name: [`sgent-${SESSION_ID}`] } })
      eq(running.length, 0, 'container removed after hibernate')

      // Snapshot file exists
      const snapPath = sessions.get(SESSION_ID)?.snapshotPath
      ok(snapPath !== null && snapPath !== undefined, 'snapshotPath set in DB')
      const { statSync, existsSync } = await import('node:fs')
      ok(snapPath && existsSync(snapPath) && statSync(snapPath).size > 0, 'snapshot file exists on disk')

      // DB status = hibernated
      const row = sessions.get(SESSION_ID)
      eq(row?.status, 'hibernated', 'DB status = hibernated')

      // ── Restore via ensureContainer (detects hibernated status, restores)
      process.stdout.write('\n[restore] ')
      const newCtx = await orchestrator.ensureContainer(SESSION_ID)
      ok(newCtx.type === 'sandbox-rpc', 'restored container is sandbox-rpc')

      const newContainerId = (orchestrator as unknown as { sessions: Map<string, { containerId: string }> }).sessions.get(SESSION_ID)!.containerId

      // Verify files are intact after restore
      const shasAfter = await Promise.all(
        files.map((f) => sha256InContainer(newContainerId, `/workspace/${f.name}`))
      )
      ok(shasAfter.every((s, i) => s === files[i]!.sha), 'SHA matches after restore')

      const rowAfter = sessions.get(SESSION_ID)
      eq(rowAfter?.status, 'idle', 'DB status = idle after restore')

      // ── Size cap: verify that a 1-byte cap rejects snapshots
      process.stdout.write('\n[size-cap] ')
      const tinyHibernator = new Hibernator({
        docker,
        repo: sessions,
        idleMs: 0,
        snapshotDir,
        maxSnapshotBytes: 1, // 1 byte cap → always fails
      })
      const capResult = await tinyHibernator.hibernate(SESSION_ID, newContainerId)
      ok(!capResult.ok, 'tiny cap rejects snapshot')
      ok('reason' in capResult && (capResult.reason as string).includes('exceeded'), 'reason mentions exceeded')
    }

    // ── Cleanup
    process.stdout.write('\n[cleanup] ')
    await orchestrator.destroySession(SESSION_ID)
    const finalRunning = await docker.listContainers({ filters: { name: [`sgent-${SESSION_ID}`] } })
    eq(finalRunning.length, 0, 'container removed after destroySession')

    await orchestrator.shutdown()
    opened.db.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }

  console.log(`\n\n${passed} passed, ${failed} failed`)
  process.exit(failed > 0 ? 1 : 0)
}

main().catch((err) => {
  console.error('\n[smoke fatal]', err)
  process.exit(1)
})

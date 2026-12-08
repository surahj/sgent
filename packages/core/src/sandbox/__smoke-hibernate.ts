/**
 * Hibernation smoke test (volume-only sleep/wake, v1.0 phase 27).
 * Requires Docker running and sgent-sandbox:local image present.
 *
 * Run: pnpm --filter @sgent/core smoke:hibernate
 */
import { createWriteStream, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { pipeline } from 'node:stream/promises'
import { createGzip } from 'node:zlib'
import { PassThrough } from 'node:stream'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import Docker from 'dockerode'
import { openSgentDb } from '../db/index.js'
import { SandboxOrchestrator } from './orchestrator.js'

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
  console.log('Hibernation smoke (volume-only)\n')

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
      poolSize: 0,
      sessionRepo: sessions,
      idleMs: 60_000,
      snapshotDir,
    })

    // Must call boot() so the hibernator is created with the onHibernated callback
    await orchestrator.boot(dir)
    const containerOf = () => (orchestrator as unknown as { sessions: Map<string, { containerId: string }> }).sessions.get(SESSION_ID)!.containerId
    const volumeExists = () => docker.getVolume(`sgent-ws-${SESSION_ID}`).inspect().then(() => true, () => false)

    // ── Start a container and write files into /workspace
    process.stdout.write('[start-container] ')
    const ctx = await orchestrator.startSession(SESSION_ID)
    ok(ctx.type === 'sandbox-rpc', 'container started')
    ok(orchestrator.activeSessions().includes(SESSION_ID), 'session active')
    const vol = await docker.getVolume(`sgent-ws-${SESSION_ID}`).inspect()
    eq(vol.Labels?.['sgent.session'], SESSION_ID, 'volume labelled with its session')

    const containerId = containerOf()

    // Write 5 files with known content into the container's /workspace
    process.stdout.write('\n[write-files] ')
    const files: Array<{ name: string; content: string; sha: string }> = []
    for (let i = 0; i < 5; i++) {
      const content = `file-${i}-content-${'x'.repeat(1024)}`
      const sha = createHash('sha256').update(content).digest('hex')
      files.push({ name: `file${i}.txt`, content, sha })
      await execInContainer(containerId, ['sh', '-c', `echo -n '${content.replace(/'/g, "'\\''")}' > /workspace/file${i}.txt`])
    }
    const shasMatch = async (cid: string) =>
      (await Promise.all(files.map((f) => sha256InContainer(cid, `/workspace/${f.name}`)))).every((s, i) => s === files[i]!.sha)
    ok(await shasMatch(containerId), 'SHA matches before hibernate')

    // ── Hibernate: container removed, volume kept, no snapshot written
    process.stdout.write('\n[hibernate] ')
    const hibResult = await orchestrator.hibernateSession(SESSION_ID)
    ok(hibResult.ok, `hibernate succeeded: ${hibResult.ok ? '' : (hibResult as { reason: string }).reason}`)
    const running = await docker.listContainers({ all: true, filters: { name: [`sgent-${SESSION_ID}`] } })
    eq(running.length, 0, 'container removed after hibernate')
    ok(await volumeExists(), 'volume kept after hibernate')
    eq(existsSync(snapshotDir) ? readdirSync(snapshotDir).length : 0, 0, 'no snapshot file written')
    const row = sessions.get(SESSION_ID)
    eq(row?.status, 'hibernated', 'DB status = hibernated')
    ok(typeof row?.hibernatedAt === 'number', 'hibernated_at set')

    // ── Wake on the volume
    process.stdout.write('\n[wake] ')
    let t0 = Date.now()
    await orchestrator.ensureContainer(SESSION_ID)
    const wakeMs = Date.now() - t0
    ok(await shasMatch(containerOf()), 'SHA matches after wake')
    eq(sessions.get(SESSION_ID)?.status, 'idle', 'DB status = idle after wake')
    eq(sessions.get(SESSION_ID)?.hibernatedAt, null, 'hibernated_at cleared')
    ok(wakeMs < 3000, `wake took ${wakeMs} ms (< 3000)`)

    // ── Legacy: a pre-v1.0 snapshot whose volume is gone is unpacked once, then deleted
    process.stdout.write('\n[legacy-snapshot] ')
    mkdirSync(snapshotDir, { recursive: true })
    const legacy = join(snapshotDir, `${SESSION_ID}.tgz`)
    await pipeline(await docker.getContainer(containerOf()).getArchive({ path: '/workspace' }), createGzip({ level: 1 }), createWriteStream(legacy))
    ok((await orchestrator.hibernateSession(SESSION_ID)).ok, 'hibernated again')
    await docker.getVolume(`sgent-ws-${SESSION_ID}`).remove()
    sessions.setSnapshotPath(SESSION_ID, legacy, Date.now())
    t0 = Date.now()
    await orchestrator.ensureContainer(SESSION_ID)
    process.stdout.write(`(legacy wake ${Date.now() - t0} ms) `)
    ok(await shasMatch(containerOf()), 'SHA matches after legacy restore')
    ok(!existsSync(legacy), 'legacy snapshot deleted')
    eq(sessions.get(SESSION_ID)?.snapshotPath, null, 'snapshot_path cleared')

    // ── Legacy snapshot next to an intact volume is discarded without unpacking
    process.stdout.write('\n[legacy-discard] ')
    writeFileSync(legacy, 'not a tarball — unpacking this would fail')
    ok((await orchestrator.hibernateSession(SESSION_ID)).ok, 'hibernated again')
    sessions.setSnapshotPath(SESSION_ID, legacy, Date.now())
    await orchestrator.ensureContainer(SESSION_ID)
    ok(await shasMatch(containerOf()), 'SHA matches (volume used)')
    ok(!existsSync(legacy), 'redundant snapshot deleted')

    // ── Delete while asleep: container, volume and snapshot all go
    process.stdout.write('\n[destroy-asleep] ')
    ok((await orchestrator.hibernateSession(SESSION_ID)).ok, 'hibernated again')
    writeFileSync(legacy, 'x')
    await orchestrator.destroySession(SESSION_ID)
    const finalRunning = await docker.listContainers({ all: true, filters: { name: [`sgent-${SESSION_ID}`] } })
    eq(finalRunning.length, 0, 'no container after destroySession')
    ok(!(await volumeExists()), 'volume removed after destroySession')
    ok(!existsSync(legacy), 'snapshot removed after destroySession')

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

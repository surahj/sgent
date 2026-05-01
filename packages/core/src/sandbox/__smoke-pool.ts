/**
 * Phase 15 — container pool smoke test.
 * Requires Docker running and sgent-sandbox:local image present.
 *
 * Run: pnpm --filter @sgent/core smoke:pool
 */
import Docker from 'dockerode'
import { ContainerPool } from './pool.js'

const docker = new Docker()
const IMAGE = process.env['SGENT_SANDBOX_IMAGE'] ?? 'sgent-sandbox:local'
const INSTANCE = 'smoke-pool-test'

let passed = 0
let failed = 0

function ok(cond: unknown, label: string): void {
  if (cond) { passed++; process.stdout.write('.') }
  else { failed++; process.stdout.write(`\n✗ ${label}\n`) }
}
function eq<T>(a: T, b: T, label: string): void {
  ok(a === b, `${label}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`)
}

async function waitFor(pred: () => boolean | Promise<boolean>, ms = 10_000, label = ''): Promise<void> {
  const start = Date.now()
  while (Date.now() - start < ms) {
    if (await pred()) return
    await new Promise((r) => setTimeout(r, 200))
  }
  throw new Error(`waitFor timed out: ${label}`)
}

async function listWarm(): Promise<number> {
  const cs = await docker.listContainers({
    filters: { label: [`sgent.role=warm`, `sgent.instance=${INSTANCE}`] },
  })
  return cs.length
}

async function main(): Promise<void> {
  console.log('Phase 15 (pool) smoke\n')

  const pool = new ContainerPool({
    size: 2,
    image: IMAGE,
    instanceId: INSTANCE,
    docker,
    memoryBytes: 512 * 1024 * 1024,
    nanoCpus: 1_000_000_000,
  })

  // ── start(): warms 2 containers
  process.stdout.write('[start] ')
  await pool.start()
  await waitFor(async () => await listWarm() === 2, 30_000, 'pool reaches size=2')
  eq(pool.status().warm, 2, 'status warm=2')
  eq(pool.status().capacity, 2, 'status capacity=2')

  // ── acquire(): returns a container and refills in background
  process.stdout.write('\n[acquire] ')
  const w1 = pool.acquire()
  ok(w1 !== undefined, 'acquire returns a container')
  ok(typeof w1?.id === 'string' && w1.id.length > 0, 'has container id')
  ok(typeof w1?.hostPort === 'number' && w1.hostPort > 0, 'has host port')

  // After acquire, pool refills back to 2 in the background
  await waitFor(() => pool.status().warm === 2, 30_000, 'refill back to 2 after acquire')
  eq(pool.status().warm, 2, 'refilled to 2')

  // ── acquire when empty: drain pool then try
  process.stdout.write('\n[empty-acquire] ')
  const w2 = pool.acquire()
  const w3 = pool.acquire()
  ok(w2 !== undefined || w3 !== undefined, 'at least one acquired')
  const w4 = pool.acquire() // may be undefined if pool drained
  // pool should still refill regardless (use internal status — Docker still sees acquired containers)
  await waitFor(() => pool.status().warm === 2, 30_000, 'refill after drain')

  // Clean up the containers we acquired (they won't be auto-managed now)
  for (const w of [w1, w2, w3, w4]) {
    if (w) {
      try {
        const c = docker.getContainer(w.id)
        await c.stop({ t: 1 }).catch(() => undefined)
        await c.remove({ force: true })
      } catch { /* best effort */ }
    }
  }

  // ── stop(): kills all warm containers
  process.stdout.write('\n[stop] ')
  await pool.stop()
  await waitFor(async () => await listWarm() === 0, 10_000, 'all warm containers removed')
  eq(await listWarm(), 0, 'no warm containers after stop')

  // ── size=0: pool disabled
  process.stdout.write('\n[disabled] ')
  const disabledPool = new ContainerPool({
    size: 0,
    image: IMAGE,
    instanceId: INSTANCE,
    docker,
    memoryBytes: 512 * 1024 * 1024,
    nanoCpus: 1_000_000_000,
  })
  await disabledPool.start()
  eq(disabledPool.acquire(), undefined, 'size=0 acquire returns undefined')
  eq(disabledPool.status().warm, 0, 'size=0 warm=0')
  await disabledPool.stop()

  console.log(`\n\n${passed} passed, ${failed} failed`)
  process.exit(failed > 0 ? 1 : 0)
}

main().catch((err) => {
  console.error('\n[smoke fatal]', err)
  process.exit(1)
})

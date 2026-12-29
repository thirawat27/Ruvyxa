import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import test, { after } from 'node:test'

import { createFixtureWorkspace } from './fixture-workspace.mjs'
import {
  CachePressureController,
  LruCache,
} from '../../../packages/ruvyxa/runtime/cache-budget.mjs'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')
const workerScript = path.join(repoRoot, 'packages/ruvyxa/runtime/worker-pool.mjs')
const fixtureWorkspace = await createFixtureWorkspace(
  'ruvyxa-worker-tests-',
  path.join(repoRoot, 'examples/demo'),
)

test('cache pressure uses the shared hysteresis contract and reports eviction reasons', async () => {
  const fixture = JSON.parse(
    await readFile(path.join(repoRoot, 'tests/fixtures/cache-budget-contract.json'), 'utf8'),
  )
  assert.equal(fixture.contract, 'ruvyxa.cache-budget')
  assert.equal(fixture.schemaVersion, 1)
  const pressure = new CachePressureController(fixture)

  for (const expected of fixture.observations) {
    assert.deepEqual(pressure.observe(expected.residentBytes), {
      level: expected.level,
      targetBytes: Math.floor(fixture.hardLimitBytes * fixture.targetRatio),
      toFreeBytes: expected.toFreeBytes,
      stopSpeculation: expected.stopSpeculation,
    })
  }
  pressure.recordEviction('bundle', 2)
  pressure.recordEviction('compilerSweep')

  assert.deepEqual(pressure.snapshot(1_000).evictions, { bundle: 2, compilerSweep: 1 })
})

test('cache pressure rejects invalid budgets and observations', () => {
  assert.throws(() => new CachePressureController({ hardLimitBytes: 0 }), TypeError)
  const pressure = new CachePressureController({ hardLimitBytes: 1_000 })
  assert.throws(() => pressure.observe(-1), TypeError)
  assert.throws(() => pressure.recordEviction('bundle', -1), TypeError)
})

test('cache pressure eviction skips entries pinned by active work', () => {
  const cache = new LruCache(3)
  cache.set('oldest', 1)
  cache.set('pinned', 2)
  cache.set('newest', 3)

  assert.deepEqual(cache.evictOldest(new Set(['oldest', 'pinned'])), {
    key: 'newest',
    value: 3,
  })
  assert.equal(cache.has('oldest'), true)
  assert.equal(cache.has('pinned'), true)
})
after(() => rm(fixtureWorkspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))

/// Spawns one worker with a request/response helper and registers cleanup on `t`.
function startWorker(t, cleanupDirs = [], env = {}) {
  const worker = spawn(process.execPath, [workerScript], {
    cwd: repoRoot,
    env: { ...process.env, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  // Drained, not ignored. `stdio: 'pipe'` gives stderr a fixed OS buffer, and a
  // worker whose buffer fills blocks on the write — so a fixture that compiles
  // a larger graph than the others here, and therefore logs more, hangs with no
  // error rather than failing. Nothing reads these lines; they only have to go
  // somewhere.
  // Drained, not ignored. `stdio: 'pipe'` gives stderr a fixed OS buffer, and a
  // worker whose buffer fills blocks on the write — so a fixture that compiles
  // a larger graph than the others here, and therefore logs more, would hang
  // with no error rather than fail. Nothing reads these lines; they only have
  // to go somewhere.
  worker.stderr.resume()
  const lines = createInterface({ input: worker.stdout })
  const pending = new Map()
  lines.on('line', (line) => {
    const response = JSON.parse(line)
    pending.get(response.id)?.(response)
    pending.delete(response.id)
  })
  let nextId = 1
  const request = (payload) =>
    new Promise((resolve, reject) => {
      const id = String(nextId++)
      const timer = setTimeout(() => reject(new Error(`worker request ${id} timed out`)), 10_000)
      pending.set(id, (response) => {
        clearTimeout(timer)
        resolve(response)
      })
      worker.stdin.write(`${JSON.stringify({ id, ...payload })}\n`)
    })

  t.after(async () => {
    lines.close()
    worker.stdin.end()
    await Promise.race([
      new Promise((resolve) => worker.once('exit', resolve)),
      new Promise((resolve) => setTimeout(resolve, 2_000)),
    ])
    if (worker.exitCode === null) worker.kill()
    for (const dir of cleanupDirs) {
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  })

  return { request }
}

test('uses safe worker defaults when numeric environment values are invalid', async (t) => {
  const worker = spawn(process.execPath, [workerScript], {
    cwd: repoRoot,
    env: {
      ...process.env,
      RUVYXA_WORKER_TIMEOUT_MS: '2147483648',
      RUVYXA_MEMORY_LIMIT_MB: 'not-a-number',
      RUVYXA_WORKER_MAX_QUEUE: '0',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const lines = createInterface({ input: worker.stdout })

  t.after(async () => {
    lines.close()
    worker.stdin.end()
    await Promise.race([
      new Promise((resolve) => worker.once('exit', resolve)),
      new Promise((resolve) => setTimeout(resolve, 2_000)),
    ])
    if (worker.exitCode === null) worker.kill()
  })

  const response = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('worker ping timed out')), 10_000)
    lines.once('line', (line) => {
      clearTimeout(timer)
      resolve(JSON.parse(line))
    })
    worker.stdin.write(`${JSON.stringify({ id: 'configuration', type: 'ping' })}\n`)
  })

  assert.equal(response.ok, true)
  assert.equal(response.workerRequestTimeoutMs, 30_000)
  assert.equal(response.memoryPressureThresholdMb, 512)
  assert.equal(response.cacheBudget.hardLimitBytes, 512 * 1024 * 1024)
  assert.equal(response.cacheBudget.softLimitBytes, Math.floor(512 * 1024 * 1024 * 0.8))
  assert.equal(response.compilerCache.maxEntries, 512)
  assert.equal(response.maxQueuedRequests, response.maxConcurrentRequests * 4)
})

test('rejects numeric environment values with trailing units', async (t) => {
  const worker = spawn(process.execPath, [workerScript], {
    cwd: repoRoot,
    env: {
      ...process.env,
      RUVYXA_WORKER_TIMEOUT_MS: '1234ms',
      RUVYXA_MEMORY_LIMIT_MB: '64mb',
      RUVYXA_WORKER_MAX_QUEUE: '2requests',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const lines = createInterface({ input: worker.stdout })

  t.after(async () => {
    lines.close()
    worker.stdin.end()
    await Promise.race([
      new Promise((resolve) => worker.once('exit', resolve)),
      new Promise((resolve) => setTimeout(resolve, 2_000)),
    ])
    if (worker.exitCode === null) worker.kill()
  })

  const response = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('worker ping timed out')), 10_000)
    lines.once('line', (line) => {
      clearTimeout(timer)
      resolve(JSON.parse(line))
    })
    worker.stdin.write(`${JSON.stringify({ id: 'configuration', type: 'ping' })}\n`)
  })

  assert.equal(response.ok, true)
  assert.equal(response.workerRequestTimeoutMs, 30_000)
  assert.equal(response.memoryPressureThresholdMb, 512)
  assert.equal(response.maxQueuedRequests, response.maxConcurrentRequests * 4)
})

test('bounds concurrent requests and keeps bookkeeping requests unqueued', async (t) => {
  // One slot, so two overlapping renders must serialize instead of both
  // starting. `activeRequests` used to be counted but never enforced, letting a
  // burst start every render at once and exhaust the heap.
  const worker = spawn(process.execPath, [workerScript], {
    cwd: repoRoot,
    env: { ...process.env, RUVYXA_WORKER_MAX_CONCURRENCY: '1' },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const lines = createInterface({ input: worker.stdout })

  t.after(async () => {
    lines.close()
    worker.stdin.end()
    await Promise.race([
      new Promise((resolve) => worker.once('exit', resolve)),
      new Promise((resolve) => setTimeout(resolve, 2_000)),
    ])
    if (worker.exitCode === null) worker.kill()
  })

  const pending = new Map()
  lines.on('line', (line) => {
    const message = JSON.parse(line)
    pending.get(message.id)?.(message)
    pending.delete(message.id)
  })
  const send = (id, payload) => {
    const settled = new Promise((resolve) => pending.set(id, resolve))
    worker.stdin.write(`${JSON.stringify({ id, ...payload })}\n`)
    return settled
  }

  const configuration = await send('configuration', { type: 'ping' })
  assert.equal(configuration.maxConcurrentRequests, 1)

  // Two renders against a nonexistent project: both fail, but only after
  // being admitted, so the second has to wait for the first slot to free.
  const first = send('render-1', {
    type: 'ssg',
    projectRoot: repoRoot,
    appDir: path.join(repoRoot, 'missing-app'),
    pageFile: path.join(repoRoot, 'missing-app/page.tsx'),
    requestPath: '/',
    routePath: '/',
    params: {},
  })
  const second = send('render-2', {
    type: 'ssg',
    projectRoot: repoRoot,
    appDir: path.join(repoRoot, 'missing-app'),
    pageFile: path.join(repoRoot, 'missing-app/page.tsx'),
    requestPath: '/other',
    routePath: '/other',
    params: {},
  })

  // A ping bypasses the queue, so it answers even while a slot is held.
  const duringLoad = await send('during-load', { type: 'ping' })
  assert.equal(duringLoad.pong, true)
  assert.ok(
    duringLoad.activeRequests <= 1,
    `never more than the configured slots may be active, got ${duringLoad.activeRequests}`,
  )

  // Both requests still complete — the gate queues work, it does not drop it.
  for (const settled of [await first, await second]) {
    assert.equal(settled.ok, false)
  }

  const afterDrain = await send('after-drain', { type: 'ping' })
  assert.equal(afterDrain.activeRequests, 0, 'every slot must be released')
  assert.equal(afterDrain.queuedRequests, 0, 'the queue must drain')
})

test('reports the source graph used by server and client route bundles', async (t) => {
  const projectRoot = await mkdtemp(path.join(fixtureWorkspace, 'hmr-inputs-'))
  const appDir = path.join(projectRoot, 'app')
  const pageFile = path.join(appDir, 'page.tsx')
  const sharedFile = path.join(projectRoot, 'lib/shared.ts')
  await mkdir(appDir, { recursive: true })
  await mkdir(path.dirname(sharedFile), { recursive: true })
  await writeFile(sharedFile, "export const label = 'tracked'\n")
  await writeFile(
    pageFile,
    "import { label } from '../lib/shared.js'\nexport default function Page() { return <main>{label}</main> }\n",
  )
  const { request } = startWorker(t, [projectRoot])
  const base = {
    projectRoot,
    appDir,
    pageFile,
    requestPath: '/',
    routePath: '/',
    params: {},
  }

  const server = await request({ ...base, type: 'ssg' })
  const client = await request({ ...base, type: 'client' })

  for (const [kind, response] of [
    ['server', server],
    ['client', client],
  ]) {
    assert.equal(response.ok, true, response.message)
    assert.ok(Array.isArray(response.inputs), `${kind} bundle did not report its inputs`)
    assert.ok(
      response.inputs.some((input) => path.resolve(input) === path.resolve(pageFile)),
      `${kind} inputs omitted the route entry`,
    )
    assert.ok(
      response.inputs.some((input) => path.resolve(input) === path.resolve(sharedFile)),
      `${kind} inputs omitted a transitive dependency`,
    )
  }
})

test('resolves static params and isolates build-time page module state', async (t) => {
  const projectRoot = await mkdtemp(path.join(fixtureWorkspace, 'render-test-'))
  const appDir = path.join(projectRoot, 'app/products/[id]')
  const pageFile = path.join(appDir, 'page.tsx')
  const paramsFile = path.join(appDir, 'params.ts')
  await mkdir(appDir, { recursive: true })
  await writeFile(path.join(projectRoot, 'package.json'), '{"type":"module"}\n')
  await writeFile(paramsFile, "export const suffix = 'first'\n")
  await writeFile(
    pageFile,
    `import { suffix } from './params'
let renders = 0
let discoveries = 0
export function getStaticParams({ routes, route }) {
  if (routes.length !== 2 || route.path !== '/products/[id]' || route.segments[0].name !== 'id') {
    throw new Error('static params context mismatch')
  }
  discoveries += 1
  return { params: ['one-' + suffix + '-' + discoveries, 'two-' + suffix + '-' + discoveries], cache: '1s' }
}
export default function Page({ params }) {
  renders += 1
  return <main>{params.id + ':' + renders}</main>
}
`,
  )

  const worker = spawn(process.execPath, [workerScript], {
    cwd: repoRoot,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const lines = createInterface({ input: worker.stdout })
  const pending = new Map()
  lines.on('line', (line) => {
    const response = JSON.parse(line)
    pending.get(response.id)?.(response)
    pending.delete(response.id)
  })
  let nextId = 1
  const request = (payload) =>
    new Promise((resolve, reject) => {
      const id = String(nextId++)
      const timer = setTimeout(() => reject(new Error(`worker request ${id} timed out`)), 10_000)
      pending.set(id, (response) => {
        clearTimeout(timer)
        resolve(response)
      })
      worker.stdin.write(`${JSON.stringify({ id, ...payload })}\n`)
    })

  t.after(async () => {
    lines.close()
    worker.stdin.end()
    await Promise.race([
      new Promise((resolve) => worker.once('exit', resolve)),
      new Promise((resolve) => setTimeout(resolve, 2_000)),
    ])
    if (worker.exitCode === null) worker.kill()
    await rm(projectRoot, { recursive: true, force: true })
  })

  const staticParamsRequest = {
    type: 'staticParams',
    projectRoot,
    pageFile,
    routePath: '/products/[id]',
    segments: [{ name: 'id', catchAll: false, optional: false }],
    routes: [
      { id: 'home', path: '/' },
      { id: 'products', path: '/products/[id]' },
    ],
  }
  const staticParams = await request(staticParamsRequest)
  assert.equal(staticParams.ok, true, staticParams.message)
  assert.deepEqual(staticParams.params, [{ id: 'one-first-1' }, { id: 'two-first-1' }])
  assert.equal(staticParams.cached, false)

  const automaticRender = await request({
    type: 'ssg',
    projectRoot,
    appDir: path.dirname(path.dirname(appDir)),
    pageFile,
    requestPath: '/products/one-first-1',
    params: { id: 'one-first-1' },
    mode: 'full',
    fresh: true,
  })
  assert.equal(automaticRender.ok, true, automaticRender.message)
  assert.match(automaticRender.html, /one-first-1:1/)
  assert.match(automaticRender.dependencyHash, /^[a-f0-9]{64}$/)
  assert.ok(automaticRender.inputs.some((input) => path.resolve(input) === path.resolve(pageFile)))

  const cachedParams = await request(staticParamsRequest)
  assert.equal(cachedParams.ok, true, cachedParams.message)
  assert.deepEqual(cachedParams.params, staticParams.params)
  assert.equal(cachedParams.cached, true)

  await new Promise((resolve) => setTimeout(resolve, 1_100))
  const expiredParams = await request(staticParamsRequest)
  assert.equal(expiredParams.ok, true, expiredParams.message)
  assert.deepEqual(expiredParams.params, [{ id: 'one-first-2' }, { id: 'two-first-2' }])
  assert.equal(expiredParams.cached, false)

  await writeFile(paramsFile, "export const suffix = 'second'\n")
  const invalidation = await request({ type: 'invalidate', paths: [paramsFile] })
  assert.equal(invalidation.ok, true)
  assert.equal(invalidation.invalidated, 2)
  const refreshedParams = await request(staticParamsRequest)
  assert.equal(refreshedParams.ok, true, refreshedParams.message)
  assert.deepEqual(refreshedParams.params, [{ id: 'one-second-1' }, { id: 'two-second-1' }])
  assert.equal(refreshedParams.cached, false)

  await writeFile(
    pageFile,
    `import React from 'react'
export const staticParams = [3, 4]
export default function Page({ params }) {
  return React.createElement('main', null, params.id + ':1')
}
`,
  )
  const pageInvalidation = await request({ type: 'invalidate', paths: [pageFile] })
  assert.equal(pageInvalidation.ok, true)
  assert.equal(pageInvalidation.invalidated, 1)
  const declaredParams = await request(staticParamsRequest)
  assert.equal(declaredParams.ok, true, declaredParams.message)
  assert.deepEqual(declaredParams.params, [{ id: '3' }, { id: '4' }])

  for (const { id } of declaredParams.params) {
    const render = await request({
      type: 'ssg',
      projectRoot,
      appDir: path.dirname(path.dirname(appDir)),
      pageFile,
      requestPath: `/products/${id}`,
      params: { id },
      mode: 'full',
      fresh: true,
    })
    assert.equal(render.ok, true)
    assert.match(render.html, new RegExp(`${id}:1`))
  }
})

test('client bundles hydrate cleanly and enforce boundary diagnostics', async (t) => {
  const projectRoot = await mkdtemp(path.join(fixtureWorkspace, 'client-test-'))
  const appDir = path.join(projectRoot, 'app')
  const pageFile = path.join(appDir, 'page.tsx')
  await mkdir(appDir, { recursive: true })
  await writeFile(
    path.join(appDir, 'layout.tsx'),
    'export default function Layout({ children }) { return <html><body>{children}</body></html> }\n',
  )
  await writeFile(pageFile, 'export default function Page() { return <main>Hello</main> }\n')
  const { request } = startWorker(t, [projectRoot])

  const base = { type: 'client', projectRoot, appDir, pageFile, requestPath: '/', params: {} }

  const clean = await request(base)
  assert.equal(clean.ok, true, clean.message)
  assert.match(clean.script, /hydrateRoot/)
  assert.match(clean.script, /__RUVYXA_HYDRATED/)
  assert.doesNotMatch(clean.script, /from ["']react(?:-dom\/client)?["']/)

  await writeFile(
    pageFile,
    'import "server-only"\nexport default function Page() { return <main /> }\n',
  )
  await request({ type: 'invalidate', paths: [pageFile] })
  const serverOnly = await request(base)
  assert.equal(serverOnly.ok, false)
  assert.match(serverOnly.message, /RUV1007/)

  await writeFile(
    pageFile,
    'export default function Page() { return <main>{process.env.DATABASE_URL}</main> }\n',
  )
  await request({ type: 'invalidate', paths: [pageFile] })
  const privateEnv = await request(base)
  assert.equal(privateEnv.ok, false)
  assert.match(privateEnv.message, /RUV1008/)

  await writeFile(
    pageFile,
    'export default function Page() { return <main>{process.env["DATABASE_URL"]}</main> }\n',
  )
  await request({ type: 'invalidate', paths: [pageFile] })
  const bracketEnv = await request(base)
  assert.equal(bracketEnv.ok, false)
  assert.match(bracketEnv.message, /RUV1008/)
})

// The worker spends the shutdown window; the Rust host waits it out plus a
// margin before killing the process. They were once written independently — 5 s
// here against a 2 s host wait — so a shutdown reaching a busy worker always
// took the kill branch and the window could never be spent. The host normalizes
// the value into `RUVYXA_WORKER_SHUTDOWN_MS`, so the worker has to honour it.
test('the shutdown grace comes from the environment the host normalizes', async (t) => {
  const worker = spawn(process.execPath, [workerScript], {
    cwd: repoRoot,
    env: { ...process.env, RUVYXA_WORKER_SHUTDOWN_MS: '12000' },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const lines = createInterface({ input: worker.stdout })

  t.after(async () => {
    lines.close()
    worker.stdin.end()
    await Promise.race([
      new Promise((resolve) => worker.once('exit', resolve)),
      new Promise((resolve) => setTimeout(resolve, 2_000)),
    ])
    if (worker.exitCode === null) worker.kill()
  })

  const configured = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('worker ping timed out')), 10_000)
    lines.once('line', (line) => {
      clearTimeout(timer)
      resolve(JSON.parse(line))
    })
    worker.stdin.write(`${JSON.stringify({ id: 'shutdown-grace', type: 'ping' })}
`)
  })

  assert.equal(configured.ok, true)
  assert.equal(configured.workerShutdownGraceMs, 12_000)
})

// An idle worker must not sit out the grace: the host waits for the process to
// exit, so a worker holding nothing has to go as soon as its stdin closes. This
// is why raising the grace costs an ordinary Ctrl-C nothing.
test('an idle worker exits as soon as its stdin closes', async (t) => {
  const worker = spawn(process.execPath, [workerScript], {
    cwd: repoRoot,
    // Far longer than this test will wait, so a worker that waits out the
    // window instead of exiting fails rather than passing slowly.
    env: { ...process.env, RUVYXA_WORKER_SHUTDOWN_MS: '600000' },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const lines = createInterface({ input: worker.stdout })
  t.after(() => {
    lines.close()
    if (worker.exitCode === null) worker.kill()
  })

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('worker ping timed out')), 10_000)
    lines.once('line', () => {
      clearTimeout(timer)
      resolve()
    })
    worker.stdin.write(`${JSON.stringify({ id: 'idle-exit', type: 'ping' })}
`)
  })

  worker.stdin.end()
  const exited = await Promise.race([
    new Promise((resolve) => worker.once('exit', () => resolve('exited'))),
    new Promise((resolve) => setTimeout(() => resolve('still running'), 10_000)),
  ])
  assert.equal(exited, 'exited')
})

// A side table beside a bounded cache is bounded by that cache only while every
// path that forgets a cache entry forgets the side table too, and the lists
// diverged: `rscBundleReferences` was dropped by the watcher's invalidation and
// by neither eviction path, so an LRU eviction — and the memory-pressure sweep,
// whose whole job is to free memory — left one client/server reference list per
// evicted server-components route behind forever.
//
// Held by reading the two constructs against each other rather than by a hand
// list, in the shape AGENTS.md asks for: the clear-everything branch of
// `invalidateBundleCache` is the authoritative set of collections keyed by a
// bundle cache key, and `forgetBundleSideTables` is the per-key half of it.
// Adding a seventh map to the file puts it in the first and fails here until it
// is in the second.
test('every collection a full invalidation clears is dropped per key on eviction', async () => {
  const source = await readFile(workerScript, 'utf8')

  const sliceBetween = (opening, closing) => {
    const start = source.indexOf(opening)
    assert.notEqual(start, -1, `worker-pool.mjs no longer contains ${JSON.stringify(opening)}`)
    const end = source.indexOf(closing, start)
    assert.notEqual(end, -1, `no ${JSON.stringify(closing)} after ${JSON.stringify(opening)}`)
    return source.slice(start, end)
  }

  const namesIn = (body, method) =>
    new Set(
      [...body.matchAll(new RegExp(String.raw`(\w+)\.${method}\(`, 'g'))].map((match) => match[1]),
    )

  // The `paths.length === 0` branch, which ends at the `return` that reports it.
  const clearEverything = sliceBetween(
    'const invalidated = bundleCache.size',
    'return { invalidated }',
  )
  const forgetPerKey = sliceBetween('function forgetBundleSideTables(', '\n}')

  // The cache itself is handed to the eviction caller, its module entries go
  // through `dropModuleCacheEntries`, and a build lock belongs to a build that
  // may still be running — an eviction must not free it out from under one.
  const notPerKey = new Set(['bundleCache', 'moduleCache', 'buildLocks'])
  const missing = [...namesIn(clearEverything, 'clear')]
    .filter((name) => !notPerKey.has(name))
    .filter((name) => !namesIn(forgetPerKey, 'delete').has(name))

  assert.deepEqual(
    missing,
    [],
    `these are cleared by a full invalidation and leak past a single eviction: ${missing.join(', ')}`,
  )
})

/** A project with one page, `app/page.tsx`, and the worker request rendering it. */
async function pageProject(name, source) {
  const projectRoot = await mkdtemp(path.join(fixtureWorkspace, name))
  const appDir = path.join(projectRoot, 'app')
  const pageFile = path.join(appDir, 'page.tsx')
  await mkdir(appDir, { recursive: true })
  await mkdir(path.join(projectRoot, 'lib'), { recursive: true })
  await writeFile(pageFile, source)
  const render = (requestPath = '/') => ({
    type: 'ssg',
    projectRoot,
    appDir,
    pageFile,
    requestPath,
    routePath: '/',
    params: {},
  })
  return { projectRoot, pageFile, render }
}

const VALUE_PAGE = `import { value } from '../lib/value.js'
export default function Page() { return <main>{'value=' + value}</main> }
`

test('rejects overload once the bounded admission queue is full', async (t) => {
  const { projectRoot, render } = await pageProject(
    'admission-test-',
    `await new Promise((resolve) => setTimeout(resolve, 250))
export default function Page() { return <main>slow</main> }
`,
  )
  const { request } = startWorker(t, [projectRoot], {
    RUVYXA_WORKER_MAX_CONCURRENCY: '1',
    RUVYXA_WORKER_MAX_QUEUE: '1',
  })

  const active = request(render('/active'))
  const queued = request(render('/queued'))
  const rejected = await request(render('/rejected'))

  assert.equal(rejected.ok, false)
  assert.equal(rejected.code, 'RUV1705')
  assert.match(rejected.message, /queue is full/)
  assert.equal((await active).ok, true)
  assert.equal((await queued).ok, true)

  const afterDrain = await request({ type: 'ping' })
  assert.equal(afterDrain.maxQueuedRequests, 1)
  assert.equal(afterDrain.rejectedRequests, 1)
  assert.equal(afterDrain.activeRequests, 0)
  assert.equal(afterDrain.queuedRequests, 0)
})

test('invalidates a cached route bundle when an imported utility changes', async (t) => {
  const { projectRoot, pageFile, render } = await pageProject('cache-test-', VALUE_PAGE)
  const utilityFile = path.join(projectRoot, 'lib/value.ts')
  await writeFile(utilityFile, `export const value = 'first'\n`)
  const { request } = startWorker(t, [projectRoot])

  const first = await request(render())
  assert.equal(first.ok, true, first.message)
  assert.match(first.html, /value=first/)
  assert.ok(
    first.inputs.some((input) => path.resolve(input) === path.resolve(utilityFile)),
    'the inputs omitted an imported utility',
  )
  assert.match(first.inputsVersion, /^[a-f0-9]{16}$/)

  await writeFile(utilityFile, `export const value = 'second'\n`)
  const invalidation = await request({ type: 'invalidate', paths: [utilityFile] })
  assert.equal(invalidation.invalidated, 1)
  const second = await request(render())
  assert.match(second.html, /value=second/)
  assert.equal(second.inputsVersion, first.inputsVersion)

  const extraFile = path.join(projectRoot, 'lib/extra.ts')
  await writeFile(extraFile, "export const suffix = '!'\n")
  await writeFile(
    pageFile,
    `import { value } from '../lib/value.js'
import { suffix } from '../lib/extra.js'
export default function Page() { return <main>{'value=' + value + suffix}</main> }
`,
  )
  const pageInvalidation = await request({ type: 'invalidate', paths: [pageFile] })
  assert.equal(pageInvalidation.invalidated, 1)
  const changedGraph = await request(render())
  assert.notEqual(changedGraph.inputsVersion, first.inputsVersion)
  assert.ok(changedGraph.inputs.some((input) => path.resolve(input) === path.resolve(extraFile)))
})

test('an unchanged rebuild reuses its module URL instead of retaining a new graph', async (t) => {
  // Node's ESM loader never releases a module URL, so a rebuild that emits
  // byte-identical output must reuse its previous one.
  const { projectRoot, render } = await pageProject('module-url-test-', VALUE_PAGE)
  const utilityFile = path.join(projectRoot, 'lib/value.ts')
  await writeFile(utilityFile, `export const value = 'first'\n`)
  const { request } = startWorker(t, [projectRoot])

  assert.equal((await request(render())).ok, true)
  assert.equal((await request({ type: 'ping' })).retainedModuleUrls, 1)

  await request({ type: 'invalidate', paths: [utilityFile] })
  assert.match((await request(render())).html, /value=first/)
  assert.equal(
    (await request({ type: 'ping' })).retainedModuleUrls,
    1,
    'an identical rebuild must not register a second module URL',
  )

  await writeFile(utilityFile, `export const value = 'second'\n`)
  await request({ type: 'invalidate', paths: [utilityFile] })
  assert.match((await request(render())).html, /value=second/)
  assert.equal((await request({ type: 'ping' })).retainedModuleUrls, 2)
})

/** A page that never finishes the first time it renders. */
const HANGING_PAGE = `import { use } from 'react'
const never = new Promise(() => {})
export default function Page() {
  const state = ((globalThis as any).__hangs ??= { left: 1 })
  if (state.left > 0) {
    state.left -= 1
    use(never)
  }
  return <main>rendered</main>
}
`

test('a timed-out render does not hold its coalesce key', async (t) => {
  const { projectRoot, render } = await pageProject('timeout-', HANGING_PAGE)
  const { request } = startWorker(t, [projectRoot], { RUVYXA_WORKER_TIMEOUT_MS: '2500' })

  const hung = await request(render('/hang'))
  assert.equal(hung.ok, false)
  const retried = await request(render('/hang'))
  assert.equal(retried.ok, true, retried.message)
  assert.match(retried.html, /rendered/)
})

test('a request withdrawn while it waits for admission still gets one terminal frame', async (t) => {
  // Every request the worker reads ends with exactly one terminal frame,
  // whichever stage the cancel reached. The queued one never runs: a page that
  // hangs until its timeout holds the only slot.
  const { projectRoot, render } = await pageProject('cancel-queued-', HANGING_PAGE)
  const worker = spawn(process.execPath, [workerScript], {
    cwd: repoRoot,
    env: {
      ...process.env,
      RUVYXA_WORKER_MAX_CONCURRENCY: '1',
      RUVYXA_WORKER_TIMEOUT_MS: '2500',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  worker.stderr.resume()
  const lines = createInterface({ input: worker.stdout })
  t.after(async () => {
    lines.close()
    worker.kill()
    await rm(projectRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })
  const frames = []
  lines.on('line', (line) => frames.push(JSON.parse(line)))
  const framesFor = (id) => frames.filter((frame) => frame.id === id)
  const waitFor = async (id) => {
    const deadline = Date.now() + 10_000
    while (framesFor(id).length === 0) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${id}`)
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
  }
  const send = (message) => worker.stdin.write(`${JSON.stringify(message)}\n`)

  send({ id: 'busy', ...render('/busy') })
  send({ id: 'queued', ...render('/queued') })
  send({ id: 'parked', type: 'ping' })
  await waitFor('parked')
  assert.equal(framesFor('parked')[0].activeRequests, 1, 'only one request may hold the slot')
  assert.equal(framesFor('parked')[0].queuedRequests, 1)
  send({ type: 'cancel', id: 'queued' })

  await waitFor('queued')
  const [withdrawn] = framesFor('queued')
  assert.equal(withdrawn.ok, false)
  assert.equal(withdrawn.code, 'RUV1700')
  assert.match(withdrawn.message, /cancelled by the host/)
  assert.equal(withdrawn.html, undefined, 'a withdrawn request must not have run')

  // Exactly one: nothing may follow the terminal frame.
  await new Promise((resolve) => setTimeout(resolve, 150))
  assert.equal(framesFor('queued').length, 1)
})

test('a change inside a directory input invalidates the bundle that globbed it', async (t) => {
  // `import.meta.glob` records its watch *root* — a directory — as a bundle
  // input, so only the directory-prefix branch of `invalidateBundleCache` can
  // connect a new match to the bundle that globbed it.
  const { projectRoot, render } = await pageProject(
    'glob-dir-test-',
    `const posts = import.meta.glob('../content/*.ts', { eager: true })
export default function Page() {
  return <main>{'titles=' + Object.values(posts).map((m) => m.title).sort().join(',') + ';'}</main>
}
`,
  )
  const contentDir = path.join(projectRoot, 'content')
  await mkdir(contentDir, { recursive: true })
  await writeFile(path.join(contentDir, 'first.ts'), `export const title = 'first'\n`)
  const { request } = startWorker(t, [projectRoot])

  const first = await request(render())
  assert.equal(first.ok, true, first.message)
  assert.match(first.html, /titles=first;/)
  assert.ok(
    first.inputs.some((input) => path.resolve(input) === path.resolve(contentDir)),
    'the glob watch root must be reported as a bundle input',
  )

  const addedFile = path.join(contentDir, 'second.ts')
  await writeFile(addedFile, `export const title = 'second'\n`)
  const invalidation = await request({ type: 'invalidate', paths: [addedFile] })
  assert.equal(invalidation.invalidated, 1)
  assert.match((await request(render())).html, /titles=first,second;/)
})

/**
 * An invalidation that arrives while the bundle it names is being built must
 * not be lost: the build finishes and would otherwise cache what it read before
 * the edit, and every request after that would serve the old code.
 */
test('an invalidation during a build is not lost when the build caches', async (t) => {
  const page = (value) => `import { v1 } from '../lib/heavy.js'
export default function Page() { return <main>{'value=${value}' + v1}</main> }
`
  const { projectRoot, pageFile, render } = await pageProject('mid-build-', page('first'))
  // Large enough that compiling it keeps the build busy after the page, its
  // entry, has been read — which is the window the edit has to land in.
  const lines = Array.from(
    { length: 15_000 },
    (_, index) => `export const v${index}: number = ${index}`,
  )
  await writeFile(path.join(projectRoot, 'lib/heavy.ts'), `${lines.join('\n')}\n`)
  const { request } = startWorker(t, [projectRoot])

  const building = request(render())
  await request({ type: 'ping' })
  await new Promise((resolve) => setTimeout(resolve, 150))
  await writeFile(pageFile, page('second'))
  await request({ type: 'invalidate', paths: [pageFile] })
  // The build that was running may have read either version. What matters is
  // that it did not cache the one it read before the edit.
  const first = await building
  assert.equal(first.ok, true, first.message)
  assert.match((await request(render())).html, /value=second/)
})

/**
 * A page's layouts, templates, slots, and special files are resolved once per
 * route, and forgotten on invalidation.
 */
test('resolves a route chain once, and again after an invalidation', async (t) => {
  const { projectRoot, render } = await pageProject(
    'route-chain-',
    `export default function Page() {
  return <main>probes {(globalThis as any).__layoutProbes.count}</main>
}
`,
  )
  // Counts the probes for a layout file through `node:fs` itself;
  // `syncBuiltinESMExports` republishes the patched function to ESM importers.
  const preload = path.join(projectRoot, 'count-probes.mjs')
  await writeFile(
    preload,
    `import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
const probes = (globalThis.__layoutProbes = { count: 0 })
const existsSync = fs.existsSync
fs.existsSync = (candidate) => {
  if (String(candidate).includes('layout.')) probes.count += 1
  return existsSync(candidate)
}
syncBuiltinESMExports()
`,
  )
  const { request } = startWorker(t, [projectRoot], {
    NODE_OPTIONS:
      `${process.env.NODE_OPTIONS ?? ''} --import=${pathToFileURL(preload).href}`.trim(),
  })
  const probes = (response) => {
    assert.equal(response.ok, true, response.message)
    return Number(/probes (?:<!-- -->)?(\d+)/.exec(response.html)[1])
  }

  const first = probes(await request(render('/a')))
  assert.ok(first > 0, 'the first request resolves the chain')
  assert.equal(probes(await request(render('/b'))), first, 'a second one probes nothing')

  // A layout added under the route is a file the next render has to see.
  const layoutFile = path.join(projectRoot, 'app/layout.tsx')
  await writeFile(
    layoutFile,
    `export default function Layout({ children }) {
  return <html><body data-layout="root">{children}</body></html>
}
`,
  )
  await request({ type: 'invalidate', paths: [layoutFile] })
  const after = await request(render('/c'))
  assert.ok(probes(after) > first)
  assert.match(after.html, /data-layout="root"/)
})

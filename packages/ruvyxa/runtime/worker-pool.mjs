#!/usr/bin/env node
/**
 * Persistent worker that compiles and pre-renders for the Rust host.
 *
 * `ruvyxa build` asks it for static pages, their parameters, and the browser
 * entries only this side can write. `ruvyxa dev` asks it for browser bundles.
 * Requests are answered elsewhere, by `dev-server.mjs` or a built server.
 *
 * One JSON document per line on stdin, `{ id, type, ...args }`, and one answer
 * per line on stdout, `{ id, ok, ...result }`.
 */
import { availableParallelism } from 'node:os'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createInterface } from 'node:readline'

import { requestContext, runWithRequestContext } from './request-context.mjs'
import {
  clearCompilerCache,
  clientVendorEntrySource,
  clientVendorSpecifier,
  clientVendorUrls,
  collectLayouts,
  collectSlots,
  collectSpecials,
  collectTemplates,
  compileBundleWithMetadata,
  compilerCacheStats,
  hasModuleDirective,
  INSTRUMENTATION_FILES,
  invalidateCompilerCache,
  runtimeAliases,
  serverPlatform,
  toImportPath,
} from './compiler.mjs'
import {
  clientEntrySource,
  metaSourceImports,
  nodeSsrEntrySource,
  rscClientEntrySource,
  rscServerEntrySource,
  wrapperEntryParts,
} from './entry-templates.mjs'
import {
  RSC_BROWSER_PACKAGE,
  RSC_SSR_PACKAGE,
  clientRegistrySource,
  serverProxyModuleSource,
} from './client-references.mjs'
import { renderServerComponents } from './server-components.mjs'
import { collectIntercepts } from './route-intercepts.mjs'
import { WorkerAdmissionController } from './worker-admission.mjs'
import { CachePressureController, LruCache } from './cache-budget.mjs'
import { compareEntryKeys } from './order.mjs'

/**
 * Names a page may use to declare its static parameter set, most specific
 * first.
 *
 * `generateStaticParams` is Next.js's name for the same export with the same
 * contract, and accepting it removes a silent failure: a page brought over
 * declared its parameters, nothing recognised the name, and the route was
 * served dynamically with no diagnostic anywhere.
 *
 * Held to the same list as `STATIC_PARAMS_EXPORTS` in
 * `crates/ruvyxa_graph/src/exports.rs`, which decides whether a route *has* static
 * params; this decides what to call when it does. Recognising a name in one and
 * not the other is a route that discovers as SSG and then pre-renders nothing.
 */
const STATIC_PARAMS_EXPORTS = ['getStaticParams', 'staticParams', 'generateStaticParams']

// --- Configuration ---
const MAX_BUNDLE_CACHE_ENTRIES = positiveIntegerEnv('RUVYXA_CACHE_MAX_ENTRIES', 256)
const MAX_NODE_TIMEOUT_MS = 2_147_483_647
const WORKER_REQUEST_TIMEOUT_MS = positiveIntegerEnv(
  'RUVYXA_WORKER_TIMEOUT_MS',
  30_000,
  MAX_NODE_TIMEOUT_MS,
)
/**
 * How long this worker keeps running after its stdin closes.
 *
 * Held to `DEFAULT_WORKER_SHUTDOWN_GRACE_MS` in
 * `crates/ruvyxa_dev_server/src/worker_pool.rs`, which waits this long plus a
 * margin before killing the process. The two numbers were written
 * independently once — 5 s here against a 2 s host wait — so a shutdown that
 * arrived while a request was still running was always killed, and this window
 * could never be spent. The host normalizes the value into
 * `RUVYXA_WORKER_SHUTDOWN_MS`, so both halves move together.
 */
const DEFAULT_WORKER_SHUTDOWN_GRACE_MS = 5000
const WORKER_SHUTDOWN_GRACE_MS = positiveIntegerEnv(
  'RUVYXA_WORKER_SHUTDOWN_MS',
  DEFAULT_WORKER_SHUTDOWN_GRACE_MS,
  MAX_NODE_TIMEOUT_MS,
)
const MEMORY_PRESSURE_THRESHOLD_MB = positiveIntegerEnv('RUVYXA_MEMORY_LIMIT_MB', 512)
const memoryPressure = new CachePressureController({
  hardLimitBytes: MEMORY_PRESSURE_THRESHOLD_MB * 1024 * 1024,
})

/**
 * Requests this worker will execute at once.
 *
 * `activeRequests` was counted but never used to gate admission, so a burst on
 * one worker started every render concurrently: each one holds a React tree, a
 * compiled bundle, and its response buffer, and enough of them together exhaust
 * the heap or thrash the CPU into timeouts that look like hangs. Queueing beyond
 * this point costs a little latency and keeps the ones already running fast.
 *
 * Renders are CPU-bound, so the useful width is the core count rather than a
 * large fixed number. The Rust pool bounds its stdin channel but has no view of
 * how much work is in flight inside a worker, which is why the limit belongs
 * here.
 */
const MAX_CONCURRENT_REQUESTS = positiveIntegerEnv(
  'RUVYXA_WORKER_MAX_CONCURRENCY',
  Math.max(2, Math.min(8, availableParallelism())),
)
// Keep overload memory finite. Each queued request retains its parsed payload,
// until a slot becomes free.
// Four waiting requests per active slot absorbs short bursts without allowing
// sustained overload to grow the heap without bound.
const MAX_QUEUED_REQUESTS = positiveIntegerEnv(
  'RUVYXA_WORKER_MAX_QUEUE',
  MAX_CONCURRENT_REQUESTS * 4,
)
const runtimeDir = path.dirname(fileURLToPath(import.meta.url))

// --- State ---
const bundleCache = new LruCache(MAX_BUNDLE_CACHE_ENTRIES)
// Cache key -> normalized absolute project files used to build that bundle.
const bundleInputs = new Map()
// Cache key -> input paths that were directories when the bundle was built.
// Keeping this fact separately makes deletion/rename invalidation reliable:
// by the time the watcher reports a deletion, stat() can no longer classify it.
const bundleInputDirectories = new Map()
// Cache key -> hash of the normalized dependency path set. This is distinct
// from emitted-code `bundleVersions`: HMR graph ownership changes only when
// membership changes, even if an edit changes output bytes (or tree-shakes to
// the same output).
const bundleInputVersions = new Map()
const bundleFingerprints = new Map()
// Cache key -> content hash of the emitted bundle. This is the ESM import
// version token; see `importModule`.
const bundleVersions = new Map()
/**
 * A route's layouts, templates, slots, and special files, per (appDir, route
 * directory).
 *
 * Resolving them walks the directory chain from the app root with
 * `existsSync` and `readdirSync`, and every render did it again — synchronous
 * filesystem work on the event loop, per request, for an answer that changes
 * only when a file is added or removed. Resolved once per route here, and
 * forgotten by `invalidateBundleCache`, which is what runs when a file is.
 * Bounded like the bundle cache: past the bound it starts over rather than
 * growing with every route a crawler names.
 */
const routeChainCache = new Map()
const MAX_ROUTE_CHAIN_ENTRIES = 4096

function routeChain(kind, appDir, routeDir, collect) {
  const key = `${kind}\0${appDir}\0${routeDir}`
  let resolved = routeChainCache.get(key)
  if (resolved === undefined) {
    resolved = collect(appDir, routeDir)
    if (routeChainCache.size >= MAX_ROUTE_CHAIN_ENTRIES) routeChainCache.clear()
    routeChainCache.set(key, resolved)
  }
  return resolved
}

// Copies, so a caller that adjusts its list cannot change the next request's.
const routeLayouts = (appDir, routeDir) => [
  ...routeChain('layouts', appDir, routeDir, collectLayouts),
]
const routeTemplates = (appDir, routeDir) => [
  ...routeChain('templates', appDir, routeDir, collectTemplates),
]
const routeSlots = (appDir, routeDir) =>
  routeChain('slots', appDir, routeDir, collectSlots).map((slot) => ({ ...slot }))
const routeSpecials = (appDir, routeDir) => ({
  ...routeChain('specials', appDir, routeDir, collectSpecials),
})

/**
 * Cache key -> the build running for it: `{ promise, stale }`.
 *
 * `stale` is the build's generation, reduced to the one bit anything reads: an
 * invalidation arrived after this build started, so what it read may predate
 * the edit. Its result still answers the requests already waiting on it, but
 * `cacheBundle` does not keep it, and a request arriving afterwards waits for
 * it to finish and builds again rather than joining it.
 */
const buildLocks = new Map()

// Performance: Module import cache — avoids re-parsing JS on every request.
// Key: `<outfile>?<version>`, Value: imported module object.
// A rebuild that changes the emitted code changes the version and misses here.
const moduleCache = new LruCache(MAX_BUNDLE_CACHE_ENTRIES)

// Performance: Track directories already created to skip mkdir syscalls.
const createdDirs = new Set()

// Performance: Cache React dependency resolution per project root.
const reactResolvedRoots = new Set()

// Same, for the optional server-components runtime. Separate from the set
// above because an app that never opts in should never be asked for it.
const serverComponentDepsChecked = new Set()

// Cache key of a `react-server` bundle -> the `'use client'` modules that graph
// turned into references. Kept beside `bundleCache` rather than inside it
// because the browser build needs the list without recompiling the server
// graph, and a second scan of the route's imports would be a second answer to
// which modules are client modules.
const rscBundleReferences = new Map()

// Performance: Request coalescing — collapse duplicate concurrent renders.
// Key: coalesce_key (route+params hash), Value: Promise of result.
const renderCoalesceMap = new Map()

// Every module URL this process has imported. Node's ESM loader never releases
// a loaded URL, so this set's size is the number of module graphs the process
// is retaining and can never free. Reported by `ping` so the cost is
// measurable rather than inferred from heap growth.
const registeredModuleUrls = new Set()

// Request id -> the `AbortController` for a request that has been read and has
// not yet had its terminal frame written.
//
// A `cancel` frame aborts the entry here, so a request the host gave up on
// while it waited for a slot is answered instead of started.
//
// The entry is deleted when the request settles, which is what makes a `cancel`
// for an already-answered id a no-op rather than a stray abort. Ids come from a
// monotonic counter on the host (`next_request_id` in
// `crates/ruvyxa_dev_server/src/worker_protocol.rs`), so a later request cannot
// reuse a cancelled one's id and inherit its abort.
const inflightRequests = new Map()

let isShuttingDown = false
let moduleImportVersion = 0
const admission = new WorkerAdmissionController({
  maxConcurrentRequests: MAX_CONCURRENT_REQUESTS,
  maxQueuedRequests: MAX_QUEUED_REQUESTS,
})

/**
 * Write a stderr line tagged with the severity this worker intends.
 *
 * stdout belongs to the NDJSON response protocol, so stderr carries everything
 * else — routine lifecycle notices alongside genuine failures. The host cannot
 * tell those apart from the text and used to log the whole channel as warnings.
 * Only the side that knows *why* it is writing can classify the line, so the
 * tag carries that decision across the pipe. Untagged output (a thrown stack,
 * an unhandled rejection) is still treated as a warning on the far side.
 *
 * Parsed by `parse_worker_stderr_tag` in `crates/ruvyxa_dev_server/src/worker_pool.rs`.
 */
function note(level, message) {
  process.stderr.write(`[ruvyxa:${level}] ${message}\n`)
}

// Requests that hold no admission slot, which `shutdown` still has to wait for.
//
// `needsSlot` is false for exactly `ping` and `invalidate`, so neither ever
// touches `admission.activeRequests` -- the only counter `shutdown` consulted.
// Their responses go out through `writeWorkerMessage`, whose own docstring says
// stdout is a pipe here and `process.exit()` does not drain a queued
// asynchronous write, and `rl.on('close')` fires the moment the host closes
// stdin. So the final `ping` or `invalidate` response could reach the host
// truncated, which it reports as unparsable worker output: a clean retirement
// turned into a spurious error line.
let slotlessRequests = 0

/** True when nothing is left to write, by either counter. */
function workerIsIdle() {
  return admission.activeRequests === 0 && slotlessRequests === 0
}

// --- Graceful Shutdown ---
function shutdown(reason = 'unknown') {
  if (isShuttingDown) return
  isShuttingDown = true
  // The reason was previously discarded — `shutdown` took no parameter while
  // every caller passed one — which made a signal indistinguishable from a
  // closed stdin in the logs. It is `debug` because reaching here is the
  // normal end of a worker's life: the host closes stdin once a build or dev
  // session is done.
  note('debug', `worker shutting down (${reason})`)
  // Settle parked handlers so shutdown has no dangling admission promises.
  // Rust also observes the process exit and closes their pending responses.
  admission.close()
  if (workerIsIdle()) process.exit(0)
  setTimeout(() => process.exit(0), WORKER_SHUTDOWN_GRACE_MS).unref()
}

process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('SIGINT', () => shutdown('SIGINT'))

// --- Memory Pressure Monitor ---
function enforceWorkerCacheBudget() {
  const heapUsed = process.memoryUsage().heapUsed
  const pressure = memoryPressure.observe(heapUsed)

  if (pressure.level !== 'none') {
    const protectedKeys = new Set(buildLocks.keys())
    const fraction = Math.min(1, pressure.toFreeBytes / Math.max(heapUsed, 1))
    const requested = Math.max(1, Math.ceil(bundleCache.size * fraction))
    let bundleEvictions = 0
    for (let index = 0; index < requested; index++) {
      const evicted = bundleCache.evictOldest(protectedKeys)
      if (!evicted) break
      deleteBundleCacheEntry(evicted.key, evicted.value)
      bundleEvictions++
    }
    memoryPressure.recordEviction('bundle', bundleEvictions)
    memoryPressure.recordEviction('module', moduleCache.clear())
    clearCompilerCache()
    memoryPressure.recordEviction('compilerSweep')
  }
}

const memoryCheckInterval = setInterval(enforceWorkerCacheBudget, 30_000)
memoryCheckInterval.unref()

// --- Request Processing ---
const rl = createInterface({ input: process.stdin })

rl.on('line', async (line) => {
  if (isShuttingDown) return

  let request
  try {
    request = JSON.parse(line)
  } catch {
    return
  }

  const { id } = request
  if (!id) return

  // A withdrawal, not a request: it names the id of the work to abandon and is
  // answered with nothing at all. Writing a frame here would be delivered to
  // the pending entry of the request it names and read as that request's
  // response. An id that already settled has no entry left, which is exactly
  // what makes a late or repeated cancel a no-op.
  if (request.type === 'cancel') {
    inflightRequests.get(id)?.abort(new Error(`Request ${id} was cancelled by the host`))
    return
  }

  // Cheap requests must not queue behind renders: an invalidation or ping is
  // bookkeeping, and delaying it would leave workers serving stale bundles
  // precisely when the pool is busy.
  const needsSlot = request.type !== 'invalidate' && request.type !== 'ping'
  // Registered before admission, so a request cancelled while it waits for a
  // slot is abandoned instead of started: the queue is deepest exactly when
  // clients are giving up.
  const cancellation = new AbortController()
  inflightRequests.set(id, cancellation)

  // Counted before the dispatch below and released in the same `finally`, so a
  // shutdown that arrives mid-`ping` waits for its response to be written.
  if (!needsSlot) slotlessRequests += 1

  if (needsSlot) {
    const admitted = await admission.acquire()
    if (!admitted) {
      // `close()` settles parked handlers as false during shutdown. That is a
      // lifecycle event, not overload, and stdout may already be unavailable.
      if (isShuttingDown) {
        inflightRequests.delete(id)
        return
      }
      await writeWorkerMessage({
        id,
        ok: false,
        code: 'RUV1705',
        message: `JavaScript worker queue is full (${MAX_QUEUED_REQUESTS} waiting)`,
      })
      inflightRequests.delete(id)
      return
    }
    // The worker may have started shutting down while this request waited.
    if (isShuttingDown) {
      admission.release()
      inflightRequests.delete(id)
      return
    }
    // Or the host may have withdrawn it while it queued. Starting the render now
    // would burn the slot on a response nobody is waiting for. It still ends
    // with a terminal frame, the same one a request cancelled mid-dispatch gets
    // from the `catch` below: every request this worker read is answered
    // exactly once, so the host never has to know which stage the cancel
    // reached. The host releases its own pending entry when it abandons a
    // request, so this frame normally finds none and is dropped — it is the
    // protocol's guarantee, not the host's only way out.
    if (cancellation.signal.aborted) {
      admission.release()
      inflightRequests.delete(id)
      try {
        await writeWorkerMessage({
          id,
          ...workerError(cancellation.signal.reason),
          retainedModuleUrls: registeredModuleUrls.size,
        })
      } catch {
        shutdown('stdout-write-failed')
      }
      return
    }
  }

  try {
    const result = await withTimeout(
      dispatchRequest(request),
      WORKER_REQUEST_TIMEOUT_MS,
      `Request ${request.type}:${id} timed out after ${WORKER_REQUEST_TIMEOUT_MS}ms`,
      (error) => cancellation.abort(error),
    )
    await writeWorkerMessage({ id, ...result, retainedModuleUrls: registeredModuleUrls.size })
  } catch (error) {
    try {
      await writeWorkerMessage({
        id,
        ...workerError(error),
        retainedModuleUrls: registeredModuleUrls.size,
      })
    } catch {
      shutdown('stdout-write-failed')
    }
  } finally {
    // After the terminal frame, so a cancel that arrives while the response is
    // being written still reaches a live controller.
    inflightRequests.delete(id)
    if (needsSlot) admission.release()
    else slotlessRequests -= 1
    if (isShuttingDown && workerIsIdle()) process.exit(0)
  }
})

rl.on('close', () => shutdown('stdin-close'))
process.stdin.resume()

// --- Request Dispatcher ---
async function dispatchRequest(request) {
  switch (request.type) {
    case 'ssg':
      return handleSsgCoalesced(request)
    case 'staticParams':
      return handleStaticParams(request)
    case 'client':
      return handleClient(request)
    case 'clientVendor':
      return handleClientVendor(request)
    case 'rscClientEntry':
      return handleServerComponentsEntry(request)
    case 'ping':
      return {
        ok: true,
        pong: true,
        cacheSize: bundleCache.size,
        moduleCacheSize: moduleCache.size,
        // Module graphs retained by Node's ESM registry for this process.
        retainedModuleUrls: registeredModuleUrls.size,
        // A persistently non-zero queue or rising rejection count means this
        // worker is the bottleneck.
        ...admission.snapshot(),
        coalesceMapSize: renderCoalesceMap.size,
        workerRequestTimeoutMs: WORKER_REQUEST_TIMEOUT_MS,
        // The window this worker takes to finish what it holds after its stdin
        // closes. Reported so the host's ceiling can be compared with the one
        // actually in force, rather than with the one it assumes.
        workerShutdownGraceMs: WORKER_SHUTDOWN_GRACE_MS,
        memoryPressureThresholdMb: MEMORY_PRESSURE_THRESHOLD_MB,
        cacheBudget: memoryPressure.snapshot(process.memoryUsage().heapUsed),
        compilerCache: compilerCacheStats(),
      }
    case 'invalidate':
      return { ok: true, traceId: request.traceId, ...invalidateBundleCache(request.paths) }
    default:
      return { ok: false, code: 'RUV1700', message: `Unknown request type: ${request.type}` }
  }
}

// --- Timeout Utility ---
function withTimeout(promise, ms, message, onTimeout) {
  if (!ms || ms <= 0) return promise
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const error = new Error(message)
      onTimeout?.(error)
      reject(error)
    }, ms)
    timer.unref()
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

function workerError(error) {
  return {
    ok: false,
    code: 'RUV1700',
    message: error instanceof Error ? error.message : String(error),
    stack: error?.stack,
  }
}

/**
 * Write one NDJSON response frame and resolve once it has actually left.
 *
 * The completion callback rather than `'drain'`, because the two answer
 * different questions and only one of them is what the callers ask. `'drain'`
 * fires when the stream's buffer falls back under its high-water mark, so a
 * `write()` that returned `true` — the ordinary case for a small frame —
 * skipped the wait entirely and this promise resolved while the bytes were
 * still queued in libuv. stdout is a pipe here and `process.exit()` does not
 * drain a queued asynchronous write, while the request loop's `finally` exits
 * the moment the last in-flight request settles during shutdown: a worker the
 * pool had retired could take its own final response down with it. The callback
 * resolves only once the chunk is written, which is both the flush guarantee the
 * exit paths need and a stricter backpressure signal than `'drain'`. See the
 * stdio-protocol rule in `AGENTS.md`.
 */
function writeWorkerMessage(message) {
  return new Promise((resolve, reject) => {
    process.stdout.write(`${JSON.stringify(message)}\n`, (error) =>
      error ? reject(error) : resolve(),
    )
  })
}

// --- Build Lock ---
async function withBuildLock(cacheKey, buildFn) {
  for (;;) {
    const running = buildLocks.get(cacheKey)
    if (!running) break
    if (!running.stale) return running.promise
    // Overtaken by an edit: not an answer for a request that arrived after
    // it, and not something to build beside either — both would write the
    // same outfile. Wait for it to finish, then look again.
    await running.promise.catch(() => {})
  }
  const lock = { promise: null, stale: false }
  buildLocks.set(cacheKey, lock)
  lock.promise = Promise.resolve().then(buildFn)
  try {
    return await lock.promise
  } finally {
    if (buildLocks.get(cacheKey) === lock) buildLocks.delete(cacheKey)
    // `cacheBundle` kept the side tables so this build's own callers could
    // read its inputs; nothing else may.
    if (lock.stale) deleteBundleCacheEntry(cacheKey)
  }
}

/**
 * Mark every running build as overtaken by an invalidation.
 *
 * Every one, not only those whose inputs the changed paths name: a build's
 * inputs are known only when it finishes, so a running build cannot be ruled
 * out. The cost of a false positive is one rebuild; the cost of a miss is
 * serving the pre-edit bundle until the next save.
 */
function markRunningBuildsStale() {
  for (const lock of buildLocks.values()) lock.stale = true
}

/**
 * A cached plain bundle: the file, its version, and the inputs it was built
 * from. `null` on a miss.
 *
 * `dependencyHash` is carried only when the build recorded one — the SSG
 * bundle does, the others do not — so a response's shape is exactly what each
 * caller wrote out by hand before this existed. `rscBundleCacheHit` is the
 * same question for a server-components bundle, which also carries back the
 * references its graph reported.
 */
function bundleCacheHit(cacheKey) {
  const cached = bundleCache.get(cacheKey)
  if (!cached) return null
  const dependencyHash = bundleFingerprints.get(cacheKey)
  return {
    outfile: cached,
    version: bundleVersions.get(cacheKey),
    ...(dependencyHash ? { dependencyHash } : {}),
    ...bundleInputMetadata(cacheKey),
  }
}

/**
 * Answer `hit` from the cache, or run `build` once under the key's lock.
 *
 * `hit` is asked twice on a miss — before the lock and again inside it —
 * because the build that held the lock may have filled the cache while this
 * caller waited for it. Nine bundle functions wrote the two lookups and the
 * lock out by hand; the shape is one decision, and this is where it is made.
 */
async function cachedBundle(cacheKey, hit, build) {
  return hit(cacheKey) ?? withBuildLock(cacheKey, async () => hit(cacheKey) ?? build())
}

// --- Fast mkdir (cached) ---
async function ensureDir(dir) {
  if (createdDirs.has(dir)) return
  await mkdir(dir, { recursive: true })
  createdDirs.add(dir)
}

// --- Fast module import (cached) ---
// Avoids V8 re-parsing the same JS file on every request.
//
// `version` is the content hash of the emitted bundle, not a counter. Node's
// ESM loader keeps every distinct module URL in its registry for the life of
// the process and offers no way to evict one, so a monotonic token leaks one
// whole module graph per rebuild — including the common dev case where a save
// invalidates the bundle cache but the recompiled output is byte-identical.
// Keying on content means only a genuinely changed bundle adds a registry
// entry, which is the floor Node's loader allows.
async function importModule(outfile, version) {
  const cacheKey = `${outfile}?${version}`
  const cached = moduleCache.get(cacheKey)
  if (cached) return cached
  const url = `${pathToFileURL(outfile).href}?v=${version}`
  // Every distinct URL costs one permanently retained module graph. Counting
  // them makes that cost observable through `ping` instead of only visible as
  // unexplained heap growth.
  registeredModuleUrls.add(url)
  const mod = await import(url)
  moduleCache.set(cacheKey, mod)
  return mod
}

/**
 * Import a module and assert it exposes a callable `render` export.
 *
 * On Windows CI and high-parallelism builds the output file can briefly contain
 * a partial write when an isolated import races against `writeIfChanged`. When
 * that happens the ESM loader evaluates an incomplete (or empty) module that
 * lacks the expected `render` export.
 *
 * This helper detects the condition, evicts the broken cache entry, waits
 * briefly for the file system to settle, then re-imports once. If the retry
 * still fails it throws a diagnostic error listing the exports that were
 * actually present so the root cause is visible in CI logs.
 */
async function importRenderModule(outfile, version, pageFile) {
  const mod = await importModule(outfile, version)
  if (typeof mod.render === 'function') return mod

  // Evict the broken entry from the module cache so a retry gets a fresh read.
  const cacheKey = `${outfile}?${version}`
  moduleCache.delete(cacheKey)

  // Brief pause gives the filesystem time to flush a concurrent write.
  await new Promise((resolve) => setTimeout(resolve, 50))

  const retryVersion = isolatedVersion(version)
  const retried = await importModule(outfile, retryVersion)
  if (typeof retried.render === 'function') return retried

  const available = Object.keys(retried).filter((k) => typeof retried[k] === 'function')
  throw new Error(
    `mod.render is not a function for ${pageFile}. ` +
      `The bundled module at ${outfile} exports: [${available.join(', ') || 'none'}]. ` +
      `This usually indicates a partial file write or bundler cache corruption.`,
  )
}

/// Version token for a build-isolated import.
///
/// Production prerendering asks for a fresh module per path so page-module
/// state cannot leak between paths. That isolation requires a distinct URL, so
/// it keeps the monotonic counter and pays the registry cost deliberately.
function isolatedVersion(version) {
  return `${version}.${++moduleImportVersion}`
}

// --- Fast React resolution (cached per project root) ---
/**
 * Project roots whose `instrumentation.ts` has already run in this worker.
 *
 * Keyed by root rather than a single boolean because one worker process can
 * serve more than one project during tests, and because a `register()` that ran
 * for another root has not initialised this one.
 */
const instrumentedRoots = new Map()

/**
 * Run the project's `instrumentation.ts` once per worker process.
 *
 * The hook exists to install process-wide observability — an OpenTelemetry SDK,
 * an error reporter, a metrics exporter — which means it has to run *inside* the
 * process that renders, not in the CLI that spawned it. That is this worker, and
 * a worker learns its project root from its first request, so registration is
 * lazy rather than done at startup.
 *
 * A failure is reported and remembered as done. Retrying on every request would
 * turn one broken import into a per-request penalty, and refusing to serve would
 * make a telemetry misconfiguration take the site down — the wrong trade for a
 * hook whose whole purpose is to observe a site that is working.
 */
async function ensureInstrumentation(resolvedRoot) {
  const existing = instrumentedRoots.get(resolvedRoot)
  if (existing) return existing

  const pending = (async () => {
    const entry = INSTRUMENTATION_FILES.map((name) => path.join(resolvedRoot, name)).find(
      (candidate) => existsSync(candidate),
    )
    if (!entry) return

    try {
      const { outfile, version } = await bundleInstrumentationModule(resolvedRoot, entry)
      const mod = await importModule(outfile, version)
      if (typeof mod.register === 'function') {
        await mod.register()
      } else {
        note(
          'warn',
          `${path.basename(entry)} has no exported register() function; nothing was run.`,
        )
      }
    } catch (error) {
      note('error', `instrumentation failed: ${error instanceof Error ? error.stack : error}`)
    }
  })()

  instrumentedRoots.set(resolvedRoot, pending)
  return pending
}

async function bundleInstrumentationModule(projectRoot, entryFile) {
  const cacheDir = path.join(projectRoot, '.ruvyxa', 'cache', 'instrumentation')
  await ensureDir(cacheDir)

  const moduleCode = `export * from ${JSON.stringify(toImportPath(entryFile))}`
  const hash = createHash('sha256').update(moduleCode).update(entryFile).digest('hex').slice(0, 16)
  const outfile = path.join(cacheDir, `${hash}.mjs`)

  const bundle = await compileBundleWithMetadata({
    projectRoot,
    entrySource: moduleCode,
    sourcefile: 'ruvyxa:instrumentation-entry.ts',
    outfile,
    platform: serverPlatform(),
    aliases: runtimeAliases(runtimeDir),
  })

  return { outfile, version: bundle.contentHash }
}

function ensureReactDeps(resolvedRoot) {
  if (reactResolvedRoots.has(resolvedRoot)) return
  const requireFromProject = createRequire(path.join(resolvedRoot, 'package.json'))
  requireFromProject.resolve('react')
  requireFromProject.resolve('react-dom/server')
  reactResolvedRoots.add(resolvedRoot)
}

/**
 * Run `render` once per key, handing every concurrent caller the same promise.
 *
 * The key decides which requests are the same page: too coarse, and one
 * caller's HTML is returned to another.
 *
 * The entry is removed in `finally`, so a rejected render is not cached as the
 * answer for the next request.
 */
function coalesce(coalesceKey, render) {
  const inFlight = renderCoalesceMap.get(coalesceKey)
  if (inFlight) return inFlight
  const release = () => {
    // Only this render's own entry: after a timeout released the key, a newer
    // render may hold it, and deleting that one would split its callers.
    if (renderCoalesceMap.get(coalesceKey) === pending) renderCoalesceMap.delete(coalesceKey)
  }
  // A render still running when its callers have timed out is not an answer
  // anyone can wait for. Left in the map, every later request for the same page
  // joined it and timed out as well, for as long as it hung. The render itself
  // is bounded by its own abort timer (`renderTimeoutMs`); this only stops new
  // callers from queueing behind it.
  const timer =
    WORKER_REQUEST_TIMEOUT_MS > 0 ? setTimeout(release, WORKER_REQUEST_TIMEOUT_MS) : null
  timer?.unref()
  const pending = render().finally(() => {
    if (timer) clearTimeout(timer)
    release()
  })
  renderCoalesceMap.set(coalesceKey, pending)
  return pending
}

// --- SSG Handler with Request Coalescing ---
async function handleSsgCoalesced(request) {
  const { pageFile, requestPath, params, mode, fresh } = request
  // Params are sorted because two objects describe the same page whichever order their keys were built in,
  // and an unsorted key silently answers that they are different renders.
  const sortedParams = Object.fromEntries(Object.entries(params || {}).sort(compareEntryKeys))
  const coalesceKey = `ssg:${pageFile}:${requestPath}:${JSON.stringify(sortedParams)}:${mode || 'full'}:${fresh ? 'fresh' : 'cached'}`
  return coalesce(coalesceKey, () => handleSsg(request))
}

// --- SSG Handler ---
// Renders a page at build time.
// mode: "full" = wait for all content, "ppr" = shell only (Suspense fallbacks).
async function handleSsg(request) {
  // Pre-rendering a server-components route is the same render, written to a
  // file instead of a response. The payload travels with the HTML so the file
  // on disk is complete: nothing runs a renderer when it is later served.
  if (request.serverComponents) return handleServerComponents(request, { fresh: request.fresh })

  const { projectRoot, appDir, pageFile, requestPath, params, mode, fresh, routePath } = request

  const resolvedRoot = path.resolve(projectRoot || process.cwd())
  await ensureInstrumentation(resolvedRoot)
  ensureReactDeps(resolvedRoot)

  const layouts = routeLayouts(appDir, path.dirname(pageFile))
  const templates = routeTemplates(appDir, path.dirname(pageFile))
  const slots = routeSlots(appDir, path.dirname(pageFile))
  const specials = routeSpecials(appDir, path.dirname(pageFile))
  const { outfile, version, dependencyHash, inputsVersion, inputs } = await bundleSsgModule(
    resolvedRoot,
    pageFile,
    layouts,
    mode || 'full',
    routePath || requestPath,
    specials,
    { templates, slots },
  )
  const mod = await importRenderModule(
    outfile,
    fresh ? isolatedVersion(version) : version,
    pageFile,
  )
  const html = await mod.render({
    path: requestPath,
    params: params || {},
    renderTimeoutMs: WORKER_REQUEST_TIMEOUT_MS,
  })

  return { ok: true, html, dependencyHash, inputsVersion, inputs }
}

// --- Static parameter discovery ---
// Keep this in the persistent worker so build-time dynamic SSG routes reuse the
// same dependency checks, compiler cache, and module cache as page rendering.
async function handleStaticParams(request) {
  const { projectRoot, pageFile, routePath = '', segments = [], routes = [] } = request
  const resolvedRoot = path.resolve(projectRoot || process.cwd())
  ensureReactDeps(resolvedRoot)

  const cacheDir = path.join(resolvedRoot, '.ruvyxa', 'cache', 'ssg')
  await ensureDir(cacheDir)
  const moduleCode = `export { ${STATIC_PARAMS_EXPORTS.join(', ')} } from ${JSON.stringify(toImportPath(pageFile))}`
  const hash = createHash('sha256')
    .update(moduleCode)
    .update(pageFile)
    .update('params')
    .digest('hex')
    .slice(0, 16)
  const outfile = path.join(cacheDir, `${hash}.mjs`)
  const paramsCacheFile = path.join(cacheDir, `${hash}.params.json`)
  const cacheKey = `ssg-params:${pageFile}:${hash}`
  const contextHash = createHash('sha256')
    .update(JSON.stringify({ routePath, segments, routes }))
    .digest('hex')

  const { version, dependencyHash } = await withBuildLock(cacheKey, async () => {
    const cached = bundleCache.get(cacheKey)
    if (cached) {
      return {
        outfile: cached,
        version: bundleVersions.get(cacheKey),
        dependencyHash: bundleFingerprints.get(cacheKey),
      }
    }

    const bundle = await compileBundleWithMetadata({
      projectRoot: resolvedRoot,
      entrySource: moduleCode,
      sourcefile: 'ruvyxa:ssg-params-entry.ts',
      outfile,
      platform: serverPlatform(),
      external: ['react', 'react/jsx-runtime', 'react-dom/server', 'node:stream'],
      aliases: runtimeAliases(runtimeDir),
    })
    cacheBundle(
      cacheKey,
      outfile,
      resolvedRoot,
      bundle.inputs,
      bundle.dependencyHash,
      bundle.contentHash,
    )
    return { outfile, version: bundle.contentHash, dependencyHash: bundle.dependencyHash }
  })

  const cachedParams = await readStaticParamsCache(paramsCacheFile, dependencyHash, contextHash)
  if (cachedParams) return { ok: true, params: cachedParams, cached: true }

  const mod = await importModule(outfile, version)
  const context = {
    routes,
    route: { path: routePath, segments },
  }
  let result
  for (const name of STATIC_PARAMS_EXPORTS) {
    const declared = mod[name]
    if (declared === undefined) continue
    result = typeof declared === 'function' ? await declared(context) : declared
    break
  }
  const normalized = normalizeStaticParams(result, segments)

  if (normalized.cacheSeconds !== null) {
    await writeStaticParamsCache(paramsCacheFile, {
      version: 1,
      dependencyHash,
      contextHash,
      expiresAt: Date.now() + normalized.cacheSeconds * 1000,
      params: normalized.params,
    })
  }

  return { ok: true, params: normalized.params, cached: false }
}

function normalizeStaticParams(result, segments) {
  let values = result
  let cacheSeconds = null
  if (result && typeof result === 'object' && !Array.isArray(result) && 'params' in result) {
    values = result.params
    cacheSeconds = parseStaticParamsCacheDuration(result.cache)
  }
  if (values === undefined) return { params: [], cacheSeconds }
  if (!Array.isArray(values)) {
    throw new Error('RUV1510 static params must be an array or an object with a params array')
  }

  const params = values.map((value, index) => {
    if (typeof value === 'string' || typeof value === 'number') {
      if (segments.length !== 1) {
        throw new Error(
          `RUV1511 static params shorthand at index ${index} requires exactly one dynamic route segment`,
        )
      }
      const segment = segments[0]
      const normalized = String(value)
      return { [segment.name]: segment.catchAll ? [normalized] : normalized }
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error(`RUV1512 static params entry at index ${index} must be an object or scalar`)
    }
    return value
  })
  return { params, cacheSeconds }
}

function parseStaticParamsCacheDuration(value) {
  if (value === undefined || value === null || value === false) return null
  let seconds
  if (typeof value === 'number') {
    seconds = value
  } else if (typeof value === 'string') {
    const match = /^(\d+)([smhd])$/.exec(value.trim())
    if (!match) {
      throw new Error('RUV1513 static params cache must use seconds or a duration like 10m')
    }
    const multipliers = { s: 1, m: 60, h: 3600, d: 86400 }
    seconds = Number(match[1]) * multipliers[match[2]]
  } else {
    throw new Error('RUV1513 static params cache must be a positive number or duration string')
  }
  if (!Number.isSafeInteger(seconds) || seconds <= 0 || seconds > 31_536_000) {
    throw new Error('RUV1513 static params cache must be between 1 second and 365 days')
  }
  return seconds
}

async function readStaticParamsCache(file, dependencyHash, contextHash) {
  if (!dependencyHash) return null
  try {
    const cached = JSON.parse(await readFile(file, 'utf8'))
    if (
      cached.version === 1 &&
      cached.dependencyHash === dependencyHash &&
      cached.contextHash === contextHash &&
      Number.isSafeInteger(cached.expiresAt) &&
      cached.expiresAt > Date.now() &&
      Array.isArray(cached.params)
    ) {
      return cached.params
    }
  } catch {
    // Missing, expired, or malformed cache entries are rebuilt below.
  }
  return null
}

async function writeStaticParamsCache(file, value) {
  // `randomUUID` rather than a timestamp: two resolutions of the same route
  // landing in one millisecond produced one temporary path for both, so each
  // could rename a file the other was still writing. The `finally` is what keeps
  // a failed publish from leaving the temporary behind on every attempt.
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`
  try {
    await writeFile(temporary, `${JSON.stringify(value)}\n`)
    try {
      await rename(temporary, file)
    } catch (error) {
      if (error?.code !== 'EEXIST' && error?.code !== 'EPERM') throw error
      await rm(file, { force: true })
      await rename(temporary, file)
    }
  } finally {
    await rm(temporary, { force: true })
  }
}

// --- Client Bundle Handler ---
async function handleClient(request) {
  if (request.serverComponents) return handleServerComponentsClient(request)

  const { projectRoot, appDir, pageFile, requestPath, params, routePath } = request

  const resolvedRoot = path.resolve(projectRoot || process.cwd())
  const layouts = routeLayouts(appDir, path.dirname(pageFile))
  const templates = routeTemplates(appDir, path.dirname(pageFile))
  const slots = routeSlots(appDir, path.dirname(pageFile))
  const intercepts = collectIntercepts(appDir, path.dirname(pageFile))
  const specials = routeSpecials(appDir, path.dirname(pageFile))
  const { outfile, inputsVersion, inputs } = await bundleClientModule(
    resolvedRoot,
    pageFile,
    layouts,
    requestPath,
    JSON.stringify(params || {}),
    routePath || requestPath,
    specials,
    { templates, slots, intercepts },
  )
  const script = await readFile(outfile, 'utf8')

  return { ok: true, script, inputsVersion, inputs }
}

/**
 * Compile one shared browser module — React and its family — for development.
 *
 * Built with its *siblings* rewritten to their own URLs, so the browser holds
 * one instance of each no matter how many route bundles import them. A build
 * achieves the same thing with a shared chunk; development compiles per route
 * on demand and has no cross-route analysis to build one from.
 */
async function handleClientVendor(request) {
  const { projectRoot, name } = request
  const resolvedRoot = path.resolve(projectRoot || process.cwd())
  const specifier = clientVendorSpecifier(name)
  if (!specifier) {
    const error = new Error(`RUV1305 unknown shared browser module ${JSON.stringify(name)}`)
    error.code = 'RUV1305'
    throw error
  }
  ensureReactDeps(resolvedRoot)

  const cacheDir = path.join(resolvedRoot, '.ruvyxa', 'cache', 'client')
  await ensureDir(cacheDir)
  // `export *` cannot enumerate a CommonJS module's names, so the shared module
  // publishes its exports object on a registry instead.
  const moduleCode = clientVendorEntrySource(specifier)
  const hash = createHash('sha256').update(moduleCode).digest('hex').slice(0, 16)
  const outfile = path.join(cacheDir, `vendor.${name}.${hash}.js`)
  const cacheKey = `vendor:${name}:${hash}`

  const cached = bundleCache.get(cacheKey)
  if (cached) return { ok: true, script: await readFile(cached, 'utf8') }

  return withBuildLock(cacheKey, async () => {
    const rechecked = bundleCache.get(cacheKey)
    if (rechecked) return { ok: true, script: await readFile(rechecked, 'utf8') }

    const bundle = await compileBundleWithMetadata({
      projectRoot: resolvedRoot,
      entrySource: moduleCode,
      sourcefile: `ruvyxa:vendor-${name}.ts`,
      outfile,
      platform: 'browser',
      minify: process.env.RUVYXA_CLIENT_MINIFY === '1',
      externalUrls: clientVendorUrls(specifier),
      aliases: runtimeAliases(runtimeDir),
    })
    cacheBundle(cacheKey, outfile, resolvedRoot, bundle.inputs, null, bundle.contentHash)
    return { ok: true, script: await readFile(outfile, 'utf8') }
  })
}

// --- Bundle Cache Invalidation ---
function invalidateBundleCache(paths) {
  invalidateCompilerCache(paths)
  // Whole, whatever the paths: an added or removed file changes the chain of
  // every route beneath its directory, and the paths do not say which.
  routeChainCache.clear()
  if (!paths || paths.length === 0) {
    const invalidated = bundleCache.size
    bundleCache.clear()
    bundleInputs.clear()
    bundleInputDirectories.clear()
    bundleInputVersions.clear()
    bundleFingerprints.clear()
    bundleVersions.clear()
    rscBundleReferences.clear()
    moduleCache.clear()
    // Not cleared: a running build still owns its key. Clearing the lock let
    // a second build of the same key start beside it, and the first one then
    // cached what it read before the edit.
    markRunningBuildsStale()
    return { invalidated }
  }
  markRunningBuildsStale()
  const normalizedPaths = paths.map(normalizeAbsolutePath)
  let invalidated = 0
  for (const key of bundleCache.keys()) {
    const inputs = bundleInputs.get(key) ?? new Set()
    const entryMatches = normalizedPaths.some((changedPath) =>
      key.replaceAll('\\', '/').includes(changedPath),
    )
    const directories = bundleInputDirectories.get(key) ?? new Set()
    const dependencyMatches = normalizedPaths.some(
      (changedPath) =>
        inputs.has(changedPath) ||
        [...directories].some((input) => changedPath.startsWith(`${input}/`)),
    )
    if (entryMatches || dependencyMatches) {
      deleteBundleCacheEntry(key)
      invalidated++
    }
  }
  return { invalidated }
}

function positiveIntegerEnv(name, fallback, maximum = Number.MAX_SAFE_INTEGER) {
  const rawValue = (process.env[name] ?? '').trim()
  if (!/^\+?\d+$/.test(rawValue)) return fallback
  const value = Number(rawValue)
  return Number.isSafeInteger(value) && value > 0 && value <= maximum ? value : fallback
}

function normalizeAbsolutePath(file) {
  return path.resolve(file).replaceAll('\\', '/')
}

/**
 * Whether a recorded bundle input is a directory rather than a file.
 *
 * A directory input is what `import.meta.glob` records as its watch root and
 * what a PostCSS `dir-dependency` message reports, and it is the only thing
 * that can invalidate a bundle when a *new* file appears inside it. The check
 * used to sit under a bare `catch { return false }`, which swallowed a missing
 * `statSync` import for the whole life of the feature: every input classified
 * as a file, and the directory branch of `invalidateBundleCache` never ran.
 *
 * So the failure modes are told apart. `throwIfNoEntry: false` answers
 * `undefined` for a path that is simply gone — the ordinary case, since the
 * watcher can report a deletion before this runs. Anything else that carries a
 * `code` is a filesystem error worth tolerating (a locked or unreadable path
 * must not fail the build), and anything without one is a programming error and
 * is rethrown rather than silently answering "not a directory".
 */
function isDirectoryInput(input) {
  let stats
  try {
    stats = statSync(input, { throwIfNoEntry: false })
  } catch (error) {
    if (typeof error?.code !== 'string') throw error
    return false
  }
  return stats?.isDirectory() ?? false
}

/**
 * Drop everything keyed by one bundle's cache key except the bundle itself.
 *
 * One function rather than the list written out at each teardown site, because
 * the lists diverged: `rscBundleReferences` was in the watcher's invalidation
 * path and in neither eviction path, so an LRU eviction and — worse — the
 * memory-pressure sweep, whose whole job is to free memory, left a client and
 * server reference list behind for every server-components route they evicted.
 * A `Map` beside a bounded cache is only bounded by the cache while every path
 * that forgets the cache entry forgets it too.
 *
 * `buildLocks` is deliberately not here, nor in `deleteBundleCacheEntry`: it
 * belongs to a build that may still be running, and neither an eviction nor an
 * invalidation may let a second build of the same key start beside it. An
 * invalidation marks the running build stale instead; see `withBuildLock`.
 */
function forgetBundleSideTables(cacheKey, outfile) {
  bundleInputs.delete(cacheKey)
  bundleInputDirectories.delete(cacheKey)
  bundleInputVersions.delete(cacheKey)
  bundleFingerprints.delete(cacheKey)
  rscBundleReferences.delete(cacheKey)
  // Before `bundleVersions`, which holds the version half of its key.
  dropModuleCacheEntries(cacheKey, outfile)
  bundleVersions.delete(cacheKey)
}

function cacheBundle(cacheKey, outfile, projectRoot, inputs, dependencyHash, contentHash) {
  // A build an invalidation overtook still describes itself to its own callers
  // through the side tables below — `withBuildLock` drops them once it returns
  // — but it is never a cache hit for anyone else.
  if (!buildLocks.get(cacheKey)?.stale) {
    const evicted = bundleCache.set(cacheKey, outfile)
    if (evicted) {
      forgetBundleSideTables(evicted.key, evicted.value)
    }
  }
  if (contentHash) bundleVersions.set(cacheKey, contentHash)
  const normalizedInputs = new Set(
    (inputs ?? []).map((input) => normalizeAbsolutePath(path.join(projectRoot, input))),
  )
  bundleInputs.set(cacheKey, normalizedInputs)
  bundleInputDirectories.set(cacheKey, new Set([...normalizedInputs].filter(isDirectoryInput)))
  bundleInputVersions.set(cacheKey, inputsVersionOf(normalizedInputs))
  if (dependencyHash) bundleFingerprints.set(cacheKey, dependencyHash)
}

/**
 * The short token that stands for "this exact set of input files".
 *
 * A function rather than an expression inside `cacheBundle` because a second
 * caller now needs it: a response describing more than one compile reports the
 * union of their inputs, and a version computed a different way there would
 * claim two different things about the same list. Order is normalized, so the
 * token answers to the set and not to the order it was collected in.
 */
function inputsVersionOf(inputs) {
  return createHash('sha256')
    .update([...inputs].sort().join('\0'))
    .digest('hex')
    .slice(0, 16)
}

function deleteBundleCacheEntry(cacheKey, knownOutfile) {
  const outfile = knownOutfile ?? bundleCache.delete(cacheKey)
  forgetBundleSideTables(cacheKey, outfile)
}

function bundleInputMetadata(cacheKey) {
  return {
    inputsVersion: bundleInputVersions.get(cacheKey),
    inputs: [...(bundleInputs.get(cacheKey) ?? [])],
  }
}

// The module cache is keyed by `<outfile>?<version>`, so a bundle eviction has
// to drop the entry for the version that bundle was last built at.
function dropModuleCacheEntries(cacheKey, outfile) {
  if (!outfile) return
  const version = bundleVersions.get(cacheKey)
  if (version) moduleCache.delete(`${outfile}?${version}`)
}

// Turn a `collectSpecials` result into the import statements and component
// identifiers a generated entry needs. Absent kinds contribute nothing, so a
// route with no special files produces exactly the bundle it did before.
const SPECIAL_BINDINGS = [
  ['error', 'RouteError', 'errorName'],
  ['loading', 'RouteLoading', 'loadingName'],
  ['notFound', 'RouteNotFound', 'notFoundName'],
]

function specialEntryParts(specials) {
  const imports = []
  const names = { errorName: null, loadingName: null, notFoundName: null }
  for (const [kind, ident, nameKey] of SPECIAL_BINDINGS) {
    const file = specials?.[kind]
    if (file) {
      imports.push(`import ${ident} from ${JSON.stringify(toImportPath(file))}`)
      names[nameKey] = ident
    }
  }
  return { imports, names }
}

/**
 * The imports and identifiers a page entry needs: the page, its wrapper
 * levels, its special files, and the meta sources of everything on the path.
 *
 * `pageImport` is the one line the entries spell differently — the SSR entry
 * also binds the page module's namespace. The SSR, SSG, and client entries
 * each assembled this list by hand, so a source added to one was a source the
 * other two left out until somebody noticed the bundles disagreed.
 */
function pageEntryParts(pageImport, pageFile, layouts, specials, nested = {}) {
  const { templates = [], slots = [], intercepts = [] } = nested
  const imports = [pageImport]
  const {
    imports: wrapperImports,
    layoutNames,
    levels,
  } = wrapperEntryParts(layouts, templates, slots, intercepts)
  imports.push(...wrapperImports)

  const { imports: specialImports, names } = specialEntryParts(specials)
  imports.push(...specialImports)

  const { imports: metaImports, metaNames } = metaSourceImports(
    [...layouts, pageFile].map(toImportPath),
  )
  imports.push(...metaImports)

  return { imports, layoutNames, levels, names, metaNames }
}

// --- Bundle functions return { outfile, version } ---
// `version` is the content hash of the emitted bundle and is the ESM import
// token. Identical output keeps the same token, so no new module URL is
// registered; changed output produces a new token and a genuine reload.

async function bundleClientModule(
  projectRoot,
  pageFile,
  layouts,
  requestPath,
  paramsJson,
  routePath = requestPath,
  specials = null,
  nested = {},
) {
  const { intercepts = [] } = nested
  const cacheDir = path.join(projectRoot, '.ruvyxa', 'cache', 'client')
  await ensureDir(cacheDir)

  const {
    imports,
    layoutNames: wrappers,
    levels,
    names,
    metaNames,
  } = pageEntryParts(
    `import Page from ${JSON.stringify(toImportPath(pageFile))}`,
    pageFile,
    layouts,
    specials,
    nested,
  )

  const moduleCode = clientEntrySource({
    imports,
    pageName: 'Page',
    layoutNames: wrappers,
    levels,
    intercepts,
    routePath,
    requestPathLiteral: JSON.stringify(requestPath),
    paramsLiteral: paramsJson,
    metaNames,
    ...names,
  })

  const hash = createHash('sha256').update(moduleCode).update(pageFile).digest('hex').slice(0, 16)
  const outfile = path.join(cacheDir, `${hash}.js`)

  const cacheKey = `client:${pageFile}:${hash}`
  return cachedBundle(cacheKey, bundleCacheHit, async () => {
    const bundle = await compileBundleWithMetadata({
      projectRoot,
      entrySource: moduleCode,
      sourcefile: 'ruvyxa:client-entry.tsx',
      outfile,
      platform: 'browser',
      minify: process.env.RUVYXA_CLIENT_MINIFY === '1',
      // React comes from one shared URL rather than being inlined here. Two
      // route bundles each carrying their own copy is what made a soft
      // navigation render a component from one React into a root owned by
      // another, and every hook in it threw.
      externalUrls: clientVendorUrls(),
      aliases: runtimeAliases(runtimeDir),
    })

    cacheBundle(cacheKey, outfile, projectRoot, bundle.inputs, null, bundle.contentHash)
    return {
      outfile,
      version: bundle.contentHash,
      ...bundleInputMetadata(cacheKey),
    }
  })
}

/// --- Server Components Bundles ---
//
// A server-components route is compiled three times, because it runs in three
// places that must not share a React instance:
//
//   1. `rsc:server`   — the `react-server` graph. Produces the Flight payload.
//   2. `rsc:registry` — the same route's `'use client'` modules, compiled for
//                       *this* process, so the SSR pass can render their markup.
//   3. `rsc:client`   — the same modules again, compiled for the browser,
//                       alongside the decoder that replays the payload.
//
// (2) and (3) are separate builds of the same files on purpose: one links this
// process's React, the other links the browser's.

/**
 * Compile a route's `react-server` graph and report the client modules it
 * turned into references.
 *
 * Only `loading.tsx` of the three specials is imported. `error.tsx` and
 * `not-found.tsx` are rendered by a class boundary, and a class lifecycle does
 * not exist in the react-server build — the same constraint React itself
 * imposes when it requires an RSC `error.tsx` to be a client component.
 */
async function bundleRscServerModule(
  projectRoot,
  appDir,
  pageFile,
  layouts,
  routePath = '/',
  specials = null,
  nested = {},
) {
  const { templates = [], slots = [] } = nested
  // See `clientReferenceBase` below: the app directory's parent is the one
  // position the project's own tree and the build's staged copy share.
  const referenceBase = rscReferenceBase(appDir)
  const cacheDir = path.join(projectRoot, '.ruvyxa', 'cache', 'rsc')
  await ensureDir(cacheDir)

  const imports = [`import Page from ${JSON.stringify(toImportPath(pageFile))}`]
  const {
    imports: wrapperImports,
    layoutNames: wrappers,
    levels,
  } = wrapperEntryParts(layouts, templates, slots)
  imports.push(...wrapperImports)

  const loadingFile = specials?.loading ?? null
  if (loadingFile) {
    imports.push(`import RouteLoading from ${JSON.stringify(toImportPath(loadingFile))}`)
  }

  const { imports: metaImports, metaNames } = metaSourceImports(
    [...layouts, pageFile].map(toImportPath),
  )
  imports.push(...metaImports)

  const moduleCode = rscServerEntrySource({
    imports,
    pageName: 'Page',
    layoutNames: wrappers,
    levels,
    routePath,
    loadingName: loadingFile ? 'RouteLoading' : null,
    metaNames,
  })

  // The base is part of the key: it decides which ids the compile reports, and
  // two bases would otherwise share one cache entry and one set of references.
  const hash = createHash('sha256')
    .update(moduleCode)
    .update(pageFile)
    .update(referenceBase)
    .digest('hex')
    .slice(0, 16)
  const outfile = path.join(cacheDir, `server.${hash}.mjs`)
  const cacheKey = `rsc:server:${pageFile}:${hash}`

  return cachedBundle(cacheKey, rscBundleCacheHit, async () => {
    const bundle = await compileBundleWithMetadata({
      projectRoot,
      entrySource: moduleCode,
      sourcefile: 'ruvyxa:rsc-server.tsx',
      outfile,
      platform: serverPlatform(),
      bundleTarget: 'react-server',
      // Client-reference ids are measured from the directory holding the app
      // directory, not from the project root. `ruvyxa build` compiles this
      // route from the project's own sources while `ruvyxa start` compiles it
      // from the copy staged under `<out>/server/`; measured from the root
      // those two produce different ids, and the payload a running server
      // rendered then named a reference the browser bundle never registered.
      clientReferenceBase: referenceBase,
      // The one graph in this framework that carries its dependencies. Leaving
      // them external would resolve `react` through Node, which has no way to
      // know this module wants the `react-server` build — the process is
      // already running the other one.
      bundlePackages: true,
      aliases: runtimeAliases(runtimeDir),
    })

    cacheBundle(
      cacheKey,
      outfile,
      projectRoot,
      bundle.inputs,
      bundle.dependencyHash,
      bundle.contentHash,
    )
    rscBundleReferences.set(cacheKey, {
      client: bundle.clientReferences,
      server: bundle.serverReferences,
    })
    return {
      outfile,
      version: bundle.contentHash,
      dependencyHash: bundle.dependencyHash,
      clientReferences: bundle.clientReferences,
      serverReferences: bundle.serverReferences,
      ...bundleInputMetadata(cacheKey),
    }
  })
}

/**
 * Compile the client modules a payload references, for *this* process.
 *
 * Importing the result registers each module under its id, which is what lets
 * the SSR pass render a client component's markup instead of leaving a hole in
 * the document.
 */
/**
 * The directory every server-components reference id is measured from.
 *
 * Not the project root: the same route is compiled from two trees — the
 * project's own sources during `ruvyxa build`, and the copy staged under
 * `<out>/server/` which `ruvyxa start` serves from — and measured from the root
 * those give different ids for one module. The directory holding the app
 * directory is the position both trees share.
 *
 * Every graph that computes an id has to ask this, not just the server one.
 * When only the server graph did, a `'use server'` module got one id there and
 * another in the browser graph, and `ruvyxa start` answered a call with
 * `RUV1865` for a function it was holding all along — while `ruvyxa dev`, where
 * the two bases happen to coincide, worked.
 */
function rscReferenceBase(appDir) {
  return path.dirname(path.resolve(appDir))
}

async function bundleRscSsrRegistry(projectRoot, appDir, references) {
  const cacheDir = path.join(projectRoot, '.ruvyxa', 'cache', 'rsc')
  await ensureDir(cacheDir)

  const referenceBase = rscReferenceBase(appDir)
  const { imports, statements } = clientRegistrySource(references)
  const moduleCode = `${imports.join('\n')}\n${statements.join('\n')}\n`
  // The base is part of the key: it decides which ids the compile reports,
  // and two bases would otherwise share one entry and one set of references.
  const hash = createHash('sha256')
    .update(moduleCode)
    .update(referenceBase)
    .digest('hex')
    .slice(0, 16)
  const outfile = path.join(cacheDir, `registry.${hash}.mjs`)
  const cacheKey = `rsc:registry:${hash}`

  return cachedBundle(cacheKey, rscBundleCacheHit, async () => {
    const bundle = await compileBundleWithMetadata({
      projectRoot,
      entrySource: moduleCode,
      sourcefile: 'ruvyxa:rsc-registry.tsx',
      outfile,
      platform: serverPlatform(),
      // A server bundle normally leaves packages to Node's resolver, but this
      // one lifts client modules *out* of their packages and inlines them into
      // a file under `.ruvyxa/cache/rsc/`. A bare specifier left behind then
      // resolves from the cache directory instead of from the package that
      // wrote it — `@ruvyxa/react` importing `@ruvyxa/core` came back
      // "Cannot find package" the moment a layout used `<Link>`, because pnpm
      // keeps that dependency under the react package rather than the app.
      // Carrying the dependencies along also keeps this registry and the
      // browser bundle built from the same references symmetric: both render
      // the same components, so both must contain the same modules.
      bundlePackages: true,
      // React and the DOM renderer stay external so these components share the
      // instance `react-dom/server` renders them with. Bundling either would
      // put two copies in one render and every hook would throw.
      external: ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client', 'react-dom/server'],
      // This bundle is the *client* side of the boundary that happens to run on
      // a server, so a `'use server'` module it reaches becomes a reference
      // here exactly as it does in the browser. `<form action={save}>` renders
      // React's hidden reference fields either way, which is what makes the
      // server-rendered markup and the hydrated markup agree.
      serverReferenceClient: RSC_SSR_PACKAGE,
      clientReferenceBase: referenceBase,
      aliases: runtimeAliases(runtimeDir),
    })

    cacheBundle(cacheKey, outfile, projectRoot, bundle.inputs, null, bundle.contentHash)
    rscBundleReferences.set(cacheKey, { client: references, server: bundle.serverReferences })
    return {
      outfile,
      version: bundle.contentHash,
      serverReferences: bundle.serverReferences,
      ...bundleInputMetadata(cacheKey),
    }
  })
}

/** Compile the browser bundle for a server-components route. */
/**
 * The specials a server-components route may hand to the browser.
 *
 * `error.tsx` and `not-found.tsx` render on both sides of a server-components
 * route: the server composes them into the document, and the client boundary
 * needs them for an error raised while reading the payload or during a soft
 * navigation. Only a module that declares `'use client'` can be in the browser
 * bundle at all — everything else on such a route is server code, and importing
 * it here would pull its whole graph across the boundary.
 *
 * A file without the directive is not an error: the server still uses it, and
 * the client boundary shows its built-in message instead. `ruvyxa build`
 * reports the pair so the difference is not discovered in production.
 */
function browserSpecials(specials) {
  const usable = { errorFile: null, notFoundFile: null }
  for (const [kind, key] of [
    ['error', 'errorFile'],
    ['notFound', 'notFoundFile'],
  ]) {
    const file = specials?.[kind]
    if (!file) continue
    try {
      if (hasModuleDirective(readFileSync(file, 'utf8'), 'use client')) usable[key] = file
    } catch {
      // An unreadable special is the compiler's problem to report, not this
      // function's; the boundary degrades to its default.
    }
  }
  return usable
}

async function bundleRscClientModule(
  projectRoot,
  appDir,
  references,
  routePath,
  requestPath,
  paramsJson,
  specials = { errorFile: null, notFoundFile: null },
) {
  const cacheDir = path.join(projectRoot, '.ruvyxa', 'cache', 'client')
  await ensureDir(cacheDir)

  const referenceBase = rscReferenceBase(appDir)
  const moduleCode = rscClientEntrySource({
    references,
    routePath,
    requestPathLiteral: JSON.stringify(requestPath),
    paramsLiteral: paramsJson,
    ...specials,
  })
  const hash = createHash('sha256')
    .update(moduleCode)
    .update(referenceBase)
    .digest('hex')
    .slice(0, 16)
  const outfile = path.join(cacheDir, `rsc.${hash}.js`)
  const cacheKey = `rsc:client:${hash}`

  return cachedBundle(cacheKey, rscBundleCacheHit, async () => {
    const bundle = await compileBundleWithMetadata({
      projectRoot,
      entrySource: moduleCode,
      sourcefile: 'ruvyxa:rsc-client.tsx',
      outfile,
      platform: 'browser',
      minify: process.env.RUVYXA_CLIENT_MINIFY === '1',
      externalUrls: clientVendorUrls(),
      serverReferenceClient: RSC_BROWSER_PACKAGE,
      clientReferenceBase: referenceBase,
      aliases: runtimeAliases(runtimeDir),
    })

    cacheBundle(cacheKey, outfile, projectRoot, bundle.inputs, null, bundle.contentHash)
    rscBundleReferences.set(cacheKey, { client: references, server: bundle.serverReferences })
    return {
      outfile,
      version: bundle.contentHash,
      serverReferences: bundle.serverReferences,
      ...bundleInputMetadata(cacheKey),
    }
  })
}

/**
 * Compile the `react-server` graph one route request renders through.
 *
 * The prologue every server-components handler shares: the project's React and
 * server-components dependencies checked, instrumentation loaded, the route's
 * directory levels collected, and the server graph built from them. Three
 * handlers spelled it out by hand, and the list of steps is the kind that grows
 * — `ensureInstrumentation` is the newest — so it is one function.
 */
async function prepareRscRoute({ projectRoot, appDir, pageFile, requestPath, routePath }) {
  const resolvedRoot = path.resolve(projectRoot || process.cwd())
  ensureReactDeps(resolvedRoot)
  ensureServerComponentDeps(resolvedRoot)
  await ensureInstrumentation(resolvedRoot)

  const routeDir = path.dirname(pageFile)
  const layouts = routeLayouts(appDir, routeDir)
  const templates = routeTemplates(appDir, routeDir)
  const slots = routeSlots(appDir, routeDir)
  const specials = routeSpecials(appDir, routeDir)

  const server = await bundleRscServerModule(
    resolvedRoot,
    appDir,
    pageFile,
    layouts,
    routePath || requestPath,
    specials,
    { templates, slots },
  )
  return { resolvedRoot, server }
}

/** A cached RSC bundle, carrying back the references the server graph reported. */
function rscBundleCacheHit(cacheKey) {
  const cached = bundleCache.get(cacheKey)
  if (!cached) return null
  const references = rscBundleReferences.get(cacheKey)
  return {
    outfile: cached,
    version: bundleVersions.get(cacheKey),
    dependencyHash: bundleFingerprints.get(cacheKey),
    clientReferences: references?.client ?? [],
    serverReferences: references?.server ?? [],
    ...bundleInputMetadata(cacheKey),
  }
}

/**
 * Render one server-components route.
 *
 * The bundles are built in order because each depends on the last: the server
 * graph discovers the references, and the registry is built from them.
 *
 * `fresh` reloads the rendered module without discarding the compiled bundle,
 * which is what a build's per-path isolation needs and what `handleSsg` already
 * asks for on the ordinary path.
 */
async function handleServerComponents(request, { fresh = false } = {}) {
  const { appDir, requestPath, params, routePath } = request
  const { resolvedRoot, server } = await prepareRscRoute(request)
  // Turns a client reference into a module whose markup the SSR pass can render.
  const registry = await bundleRscSsrRegistry(resolvedRoot, appDir, server.clientReferences)
  await importModule(registry.outfile, registry.version)
  const serverModule = await importModule(
    server.outfile,
    fresh ? isolatedVersion(server.version) : server.version,
  )

  const context = requestContext({ url: requestPath, params: params || {} })
  const rendered = await runWithRequestContext(context, () =>
    renderServerComponents({
      serverModule,
      references: server.clientReferences,
      ctx: { path: requestPath, params: params || {} },
      routePath: routePath || requestPath,
      html: true,
      formState: null,
    }),
  )

  // A pre-rendered page is cached against both compiles. The registry supplies
  // the client components React renders into the HTML, including the hidden
  // fields of a `<form action={fn}>`, whose reference id is versioned by the
  // action module's source.
  const inputs = [...new Set([...(server.inputs ?? []), ...(registry.inputs ?? [])])]

  return {
    ok: true,
    html: rendered.html ?? undefined,
    rscPayload: rendered.payload,
    dependencyHash: server.dependencyHash,
    inputsVersion: inputsVersionOf(inputs),
    inputs,
  }
}

/**
 * Report a server-components route's browser entry *source*.
 *
 * `ruvyxa build` compiles it with the Rust bundler, which is where `NODE_ENV`
 * folding, tree-shaking, minification, and the chunk budget live — a bundle
 * emitted here instead would ship React's development build to production.
 * The source still has to come from this process: only the `react-server` graph
 * knows which of the route's modules are client references, and generating the
 * entry in Rust would be a second answer to that.
 */
async function handleServerComponentsEntry(request) {
  const { projectRoot, appDir, pageFile, routePath } = request
  const resolvedRoot = path.resolve(projectRoot || process.cwd())
  ensureServerComponentDeps(resolvedRoot)

  const layouts = routeLayouts(appDir, path.dirname(pageFile))
  const templates = routeTemplates(appDir, path.dirname(pageFile))
  const slots = routeSlots(appDir, path.dirname(pageFile))
  const specials = routeSpecials(appDir, path.dirname(pageFile))
  const server = await bundleRscServerModule(
    resolvedRoot,
    appDir,
    pageFile,
    layouts,
    routePath,
    specials,
    { templates, slots },
  )
  // Compiled for its reference list, not for its output. This is the graph that
  // walks the client components, so it is the only one that sees the
  // `'use server'` modules they import — the server graph turned those
  // components into references and never followed their imports.
  const registry = await bundleRscSsrRegistry(resolvedRoot, appDir, server.clientReferences)

  // Both compiles, because this answer is derived from both. The server graph
  // reads a `'use client'` module — it has to, to see the directive — and then
  // stops, so nothing *behind* one is in its input list. A caller caching this
  // response against those inputs alone would never notice an edit to the
  // `'use server'` module a client component imports, and the ids in
  // `serverReferences` are versioned by that module's source: the browser
  // bundle would then be built from proxies naming a function the server no
  // longer registers, and every call through them fails at run time.
  const inputs = [...new Set([...(server.inputs ?? []), ...(registry.inputs ?? [])])]

  return {
    ok: true,
    entrySource: rscClientEntrySource({
      references: server.clientReferences,
      routePath,
      // The document's bootstrap block supplies both at run time; these are the
      // fallbacks for a document served without one.
      requestPathLiteral: JSON.stringify(routePath),
      paramsLiteral: '{}',
      // The same specials the dev path hands over. Omitted here, a built route
      // fell back to the boundary's built-in message while `ruvyxa dev` showed
      // the project's own `error.tsx` — the difference appearing only in
      // production, which is the shape this repository keeps paying for.
      ...browserSpecials(specials),
    }),
    // Every `'use server'` module the browser graph reaches, with the source
    // that must stand in for it there. The Rust bundler compiles that graph and
    // would otherwise walk the real file — which is server code, in the action
    // lane, and rejected as `RUV1820` the moment a client component imports it.
    // Handing over the text rather than the rule keeps one implementation of
    // what a server reference looks like.
    serverReferences: browserServerReferences(registry.serverReferences),
    inputsVersion: inputsVersionOf(inputs),
    inputs,
  }
}

/**
 * The stand-in source for each `'use server'` module, for a *browser* graph.
 *
 * The reference list is discovered by compiling the SSR registry, which is the
 * same set of client modules the browser bundle contains — but that compile
 * makes its proxies against `client.edge`, and the browser needs
 * `client.browser`. The ids are what the two graphs must agree on, and they do;
 * only the package differs.
 */
function browserServerReferences(references) {
  return (references ?? []).map((reference) => ({
    id: reference.id,
    file: reference.file,
    source: serverProxyModuleSource(reference.id, RSC_BROWSER_PACKAGE),
  }))
}

/** Build the browser bundle for a server-components route. */
async function handleServerComponentsClient(request) {
  const { projectRoot, appDir, pageFile, requestPath, params, routePath } = request
  const resolvedRoot = path.resolve(projectRoot || process.cwd())
  ensureServerComponentDeps(resolvedRoot)

  const layouts = routeLayouts(appDir, path.dirname(pageFile))
  const templates = routeTemplates(appDir, path.dirname(pageFile))
  const slots = routeSlots(appDir, path.dirname(pageFile))
  const specials = routeSpecials(appDir, path.dirname(pageFile))

  // The references come from the server graph, so the browser bundle is built
  // from what the payload will actually name rather than from a second scan of
  // the route's imports — two scans would be two answers.
  const server = await bundleRscServerModule(
    resolvedRoot,
    appDir,
    pageFile,
    layouts,
    routePath || requestPath,
    specials,
    { templates, slots },
  )
  const client = await bundleRscClientModule(
    resolvedRoot,
    appDir,
    server.clientReferences,
    routePath || requestPath,
    requestPath,
    JSON.stringify(params || {}),
    browserSpecials(specials),
  )
  const script = await readFile(client.outfile, 'utf8')
  return {
    ok: true,
    script,
    inputsVersion: client.inputsVersion,
    inputs: client.inputs,
  }
}

/**
 * Fail with an actionable message when the RSC runtime is not installed.
 *
 * `react-server-dom-webpack` is an optional peer: an app that never writes
 * `export const serverComponents = true` should not carry it. Without this the
 * first symptom is a resolver error naming a package the author never wrote.
 */
function ensureServerComponentDeps(projectRoot) {
  if (serverComponentDepsChecked.has(projectRoot)) return
  const requireFromProject = createRequire(path.join(projectRoot, 'package.json'))
  try {
    requireFromProject.resolve('react-server-dom-webpack/package.json')
    serverComponentDepsChecked.add(projectRoot)
  } catch {
    // The two share React internals rather than a public API, so the version has
    // to match exactly. Reading it off the copy this project resolved keeps the
    // command correct without a React version written down a second time here.
    let pinned = ''
    try {
      pinned = `@${requireFromProject('react/package.json').version}`
    } catch {
      pinned = ''
    }
    const error = new Error(
      'RUV1863 `export const serverComponents = true` needs react-server-dom-webpack, which is ' +
        'not installed. Install it at the same version as react ' +
        `(\`npm install react-server-dom-webpack${pinned}\`).`,
    )
    error.code = 'RUV1863'
    throw error
  }
}

// --- SSG Bundle ---
// Bundles a page for static generation. mode controls onShellReady vs onAllReady.
async function bundleSsgModule(
  projectRoot,
  pageFile,
  layouts,
  mode,
  routePath = '/',
  specials = null,
  nested = {},
) {
  const cacheDir = path.join(projectRoot, '.ruvyxa', 'cache', 'ssg')
  await ensureDir(cacheDir)

  const {
    imports,
    layoutNames: wrappers,
    levels,
    names,
    metaNames,
  } = pageEntryParts(
    `import Page from ${JSON.stringify(toImportPath(pageFile))}`,
    pageFile,
    layouts,
    specials,
    nested,
  )

  const moduleCode = nodeSsrEntrySource({
    imports,
    pageName: 'Page',
    layoutNames: wrappers,
    levels,
    routePath,
    // A partial prerender commits the static shell as soon as it is ready and
    // lets the dynamic slots stream in behind their Suspense boundaries.
    readyEvent: mode === 'ppr' ? 'onShellReady' : 'onAllReady',
    tolerateStreamErrors: mode === 'ppr',
    metaNames,
    ...names,
  })

  const hash = createHash('sha256')
    .update(moduleCode)
    .update(pageFile)
    .update(mode)
    .digest('hex')
    .slice(0, 16)
  const outfile = path.join(cacheDir, `${hash}.mjs`)

  const cacheKey = `ssg:${pageFile}:${hash}`
  return cachedBundle(cacheKey, bundleCacheHit, async () => {
    const bundle = await compileBundleWithMetadata({
      projectRoot,
      entrySource: moduleCode,
      sourcefile: 'ruvyxa:ssg-entry.tsx',
      outfile,
      platform: serverPlatform(),
      external: ['react', 'react/jsx-runtime', 'react-dom/server', 'node:stream'],
      aliases: runtimeAliases(runtimeDir),
    })

    cacheBundle(
      cacheKey,
      outfile,
      projectRoot,
      bundle.inputs,
      bundle.dependencyHash,
      bundle.contentHash,
    )
    return {
      outfile,
      version: bundle.contentHash,
      dependencyHash: bundle.dependencyHash,
      ...bundleInputMetadata(cacheKey),
    }
  })
}

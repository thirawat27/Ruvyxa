#!/usr/bin/env node
/**
 * Persistent Node worker for Ruvyxa.
 *
 * Stays alive and processes JSON-delimited requests from stdin.
 * Each request line is a JSON object with a `type` field indicating
 * which renderer to invoke. Responses are written as single-line JSON
 * to stdout, terminated by a newline.
 *
 * Protocol:
 *   Request:  { id, type: "ssr"|"api"|"action"|"client", ...args }
 *   Response: { id, ...result }
 *
 * Performance optimizations:
 *   - Module import cache: avoids re-parsing unchanged bundles on every request
 *   - Directory creation cache: eliminates redundant mkdir syscalls
 *   - LRU-bounded bundle cache with build locks (no duplicate builds)
 *   - Lazy React dependency resolution (cached after first check)
 *   - Graceful shutdown with SIGTERM/SIGINT handling
 *   - Memory pressure monitoring with automatic cache eviction
 */
import { availableParallelism } from 'node:os'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createInterface } from 'node:readline'

import {
  collectCacheInvalidations,
  collectRevalidatedTags,
  collectRevalidations,
  requestContext,
  runWithRequestContext,
  usedRequestContext,
} from './request-context.mjs'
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
import { cache as serverCache } from '@ruvyxa/core/server'
// The realtime event an action publishes is validated in one place, not two.
// This host and `serverless-handler.mjs` both build it, and both are JavaScript
// in this package, so the rule that decides which channel names an action may
// address — and how far its metadata is truncated — is shared rather than
// mirrored. The copy that used to live here spelled the same limits a different
// way (`{1,128}` for the length check, a literal `128` for the channel cap),
// which is the state a rule is in just before it drifts.
// `encodeRealtimeEvent` comes with it for the same reason. This host is the
// only one that transports the event as `x-ruvyxa-realtime-event`, because the
// only reader of that header is the Rust host on the other side of this
// process boundary, which strips it before the response reaches the network. A
// deployed build has no such reader, so `runAction` returns the event instead
// of attaching it — see the note there.
import {
  actionRealtimeEvent,
  encodeRealtimeEvent,
  normalizeActionResult,
  parseActionPayload,
} from './action-runtime.mjs'
import { methodNotAllowed, normalizeResponse, selectRouteHandler } from './api-methods.mjs'
import {
  clientEntrySource,
  metaSourceImports,
  nodeSsrEntrySource,
  rscActionEntrySource,
  rscClientEntrySource,
  rscServerEntrySource,
  wrapperEntryParts,
} from './entry-templates.mjs'
import {
  RSC_BROWSER_PACKAGE,
  RSC_SSR_PACKAGE,
  clientRegistrySource,
  mergeServerReferences,
  serverManifest,
  serverProxyModuleSource,
} from './client-references.mjs'
import {
  flightManifest,
  readStreamText,
  renderServerComponents,
  renderServerComponentsStream,
} from './server-components.mjs'
import { collectIntercepts } from './route-intercepts.mjs'
import { WorkerAdmissionController } from './worker-admission.mjs'
import { CachePressureController, LruCache } from './cache-budget.mjs'
import { encodeFlightPayload } from './flight.mjs'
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
const API_STREAM_CHUNK_BYTES = 64 * 1024

/**
 * Hand `@ruvyxa/core`'s `cache()` store the bounds this project configured.
 *
 * `globalThis.__RUVYXA_DATA_CACHE__` is how that store learns anything: it is
 * bundled for edge targets and cannot import from this directory, so the
 * handshake is a global spelled in both files. A deployed build writes it from
 * the route registry `documentCacheHandlerPrelude()` emits — and that was the
 * *only* writer, so `cache.maxEntries` and `cache.maxBytes` reached every
 * platform except the two hosts this worker serves. `ruvyxa dev` and
 * `ruvyxa start` run a long-lived pool, which is the one place an unbounded
 * in-memory tier has time to grow, so the bound was missing exactly where it
 * was load-bearing and the build reported nothing.
 *
 * `RUVYXA_DATA_CACHE_MAX_*` are written by `runtime_env` in
 * `crates/ruvyxa_dev_server/src/render_pipeline.rs`, and only when the project
 * configured a value — an absent variable leaves the store on its own default
 * rather than restating it here, because a default written down twice is a
 * default that drifts.
 *
 * Zero is a configured value, not an absent one: `maxEntries: 0` turns the tier
 * off and `maxBytes: 0` removes the memory ceiling, so a reader that rejected
 * it would answer the two questions this feature exists to answer with the
 * default. `positiveIntegerEnv` is therefore the wrong reader here.
 */
function wholeNumberEnv(name) {
  const rawValue = (process.env[name] ?? '').trim()
  if (!/^\+?\d+$/.test(rawValue)) return undefined
  const value = Number(rawValue)
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

function installDataCacheBounds() {
  const maxEntries = wholeNumberEnv('RUVYXA_DATA_CACHE_MAX_ENTRIES')
  const maxBytes = wholeNumberEnv('RUVYXA_DATA_CACHE_MAX_BYTES')
  if (maxEntries === undefined && maxBytes === undefined) return
  // Merged onto whatever is already installed rather than assigned over it. No
  // deployed build runs this module, so nothing writes both today; assigning
  // would still make this the file that silently dropped a `readData` the day
  // one did.
  const installed = globalThis.__RUVYXA_DATA_CACHE__
  globalThis.__RUVYXA_DATA_CACHE__ = {
    ...(installed && typeof installed === 'object' ? installed : {}),
    ...(maxEntries === undefined ? {} : { maxEntries }),
    ...(maxBytes === undefined ? {} : { maxBytes }),
  }
}

installDataCacheBounds()

/**
 * The project's `cache.handler` module, or `null` when it declared none.
 *
 * The bounds above say how large this worker's own tier may be; this says what
 * every worker in every instance shares. Until it was loaded here the setting
 * reached every deployed platform and neither host this file serves, so an
 * application running several `ruvyxa start` instances behind one load balancer
 * declared a shared store and got per-instance caching — the exact arrangement
 * `cache.handler` exists for.
 *
 * `RUVYXA_DATA_CACHE_HANDLER` is an absolute path that
 * `resolve_data_cache_handler` in `crates/ruvyxa_cli/src/runtime_config.rs`
 * has already checked names a file, so a failure to import it here is the
 * module itself failing and belongs to the operator, not to a render. It is
 * absent under `ruvyxa dev` on purpose: a development server has no build id to
 * namespace keys with, and unprefixed keys in the project's real store are
 * production's entries.
 */
const dataCacheHandler = await loadDataCacheHandler()

async function loadDataCacheHandler() {
  const configured = (process.env.RUVYXA_DATA_CACHE_HANDLER ?? '').trim()
  if (configured === '') return null
  const handler = await import(pathToFileURL(configured).href)
  // Named rather than spread, so a module exporting none of them is a value
  // this worker can see is empty rather than an object that answers nothing.
  // The same four names the deployed registry installs, split the same way:
  // the two data accessors go on the global `@ruvyxa/core` reads, and the two
  // invalidators are called from here after a request settles.
  const installed = globalThis.__RUVYXA_DATA_CACHE__
  globalThis.__RUVYXA_DATA_CACHE__ = {
    ...(installed && typeof installed === 'object' ? installed : {}),
    readData: handler.readData,
    writeData: handler.writeData,
    // Every key this deployment writes carries it, exactly as
    // `documentCacheHandlerPrelude` makes a deployed build's keys carry it.
    // The Rust half refuses to start without one rather than sending a bare
    // key into a store another deployment is also using.
    keyPrefix: process.env.RUVYXA_DATA_CACHE_KEY_PREFIX ?? '',
  }
  return handler
}

/**
 * Collect a request's revalidations, and hand its invalidations to the store.
 *
 * One function rather than a `collectRevalidations` call at each of the five
 * sites that finish a request, because the two halves have to happen together
 * and the second was easy to forget: a path goes back to the Rust host, which
 * owns the document cache, while a tag or a key goes to the project's own
 * store, which only this process can reach.
 *
 * Awaited, for the reason `serverless-handler.mjs` awaits the same two calls: a
 * mutation that answered `200` has told the caller the old value is gone, and a
 * worker recycled between the response and an unawaited write never performs
 * it. A store that throws is reported and does not fail the request — the write
 * is already lost by then, and turning a successful mutation into a 500 would
 * lose the mutation as well.
 */
/**
 * Answer the host with one stored document from the project's `cache.handler`.
 *
 * The document half of that setting has to cross this protocol because the
 * store is a module the project wrote and only a worker can call it. The host
 * treats every failure — no handler, no `read`, a throw, a shape it cannot use
 * — as "the store has nothing", and falls back to the documents this build
 * produced.
 *
 * The shape is the one every deployed host already normalizes:
 * `null` for a miss, a string for a document, or `{ html, stale }`. A bare
 * string is a document whose freshness the store did not state, and it is
 * normalized exactly as `normalizeCacheEntry` in `serverless-handler.mjs`
 * normalizes it — stale, so an ISR route refreshes it behind the response
 * rather than trusting a window nobody reported. It was `stale: false` here
 * and `stale: true` there, so the same handler answering the same string got
 * a refresh on every deployed platform and none under `ruvyxa start`.
 */
async function handleDocumentRead(request) {
  if (typeof dataCacheHandler?.read !== 'function') return { ok: true, html: null }
  try {
    const entry = await dataCacheHandler.read(request.pathname, request.revalidate)
    if (typeof entry === 'string') return { ok: true, html: entry, stale: true }
    if (!entry || typeof entry !== 'object' || typeof entry.html !== 'string') {
      return { ok: true, html: null }
    }
    return { ok: true, html: entry.html, stale: entry.stale === true }
  } catch (error) {
    return {
      ok: false,
      code: 'RUV2200',
      message: `cache.handler read failed: ${error?.message ?? error}`,
    }
  }
}

/** Persist one rendered document through the project's `cache.handler`. */
async function handleDocumentWrite(request) {
  if (typeof dataCacheHandler?.write !== 'function') return { ok: true }
  try {
    await dataCacheHandler.write(
      request.pathname,
      request.html,
      request.revalidate,
      request.forced === true,
    )
    return { ok: true }
  } catch (error) {
    return {
      ok: false,
      code: 'RUV2200',
      message: `cache.handler write failed: ${error?.message ?? error}`,
    }
  }
}

const MAX_REVALIDATIONS_PER_REQUEST = 64

function boundedInvalidations(entries, what) {
  if (entries.length <= MAX_REVALIDATIONS_PER_REQUEST) return entries
  console.warn(
    `[ruvyxa] Received more than ${MAX_REVALIDATIONS_PER_REQUEST} ${what} from one ` +
      'request; ignoring them rather than doing unbounded work after the response.',
  )
  return []
}

async function settleRequestCaches(context) {
  const revalidate = collectRevalidations(context)
  if (!dataCacheHandler) return revalidate

  // Capped as the deployed handler caps them (`MAX_REVALIDATIONS_PER_REQUEST` in
  // `serverless-handler.mjs`): over the cap, the list is dropped with a warning
  // rather than handed to the store as unbounded work. `@ruvyxa/core` refuses a
  // 65th entry itself; this is for a writer that does not.
  const tags = boundedInvalidations(collectRevalidatedTags(context), 'tag revalidations')
  if (tags.length > 0 && typeof dataCacheHandler.revalidateTag === 'function') {
    try {
      await dataCacheHandler.revalidateTag(tags)
    } catch (error) {
      console.error('[ruvyxa] cache.handler revalidateTag failed:', error)
    }
  }

  const keys = boundedInvalidations(collectCacheInvalidations(context), 'cache invalidations')
  if (keys.length > 0 && typeof dataCacheHandler.deleteData === 'function') {
    try {
      await dataCacheHandler.deleteData(keys)
    } catch (error) {
      console.error('[ruvyxa] cache.handler deleteData failed:', error)
    }
  }

  return revalidate
}

/**
 * What `cache()` will read, for the `ping` report. `null` when nothing
 * installed one.
 *
 * `handler` and `keyPrefix` answer the question the bounds cannot: whether this
 * worker is in front of the project's shared store at all. Read back off the
 * global rather than off the environment for the same reason the bounds are —
 * the caller is asking whether the handshake happened, and re-reading the
 * variables here would answer with this line's own arithmetic instead.
 */
function dataCacheBounds() {
  const installed = globalThis.__RUVYXA_DATA_CACHE__
  if (!installed || typeof installed !== 'object') return null
  return {
    maxEntries: installed.maxEntries ?? null,
    maxBytes: installed.maxBytes ?? null,
    handler: {
      readData: typeof installed.readData === 'function',
      writeData: typeof installed.writeData === 'function',
      revalidateTag: typeof dataCacheHandler?.revalidateTag === 'function',
      deleteData: typeof dataCacheHandler?.deleteData === 'function',
    },
    keyPrefix: installed.keyPrefix ?? null,
  }
}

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
// including request bodies and render metadata, until a slot becomes free.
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
// If two SSR requests for the same page arrive concurrently, only one
// actually renders; the second awaits the same Promise.
const renderCoalesceMap = new Map()

// Every module URL this process has imported. Node's ESM loader never releases
// a loaded URL, so this set's size is the number of module graphs the process
// is retaining and can never free. Reported by `ping` so the cost is
// measurable rather than inferred from heap growth.
const registeredModuleUrls = new Set()

// Request id -> the `AbortController` for a request that has been read and has
// not yet had its terminal frame written.
//
// The host's half of a client disconnect used to be its own bookkeeping and
// nothing else, so this side never learned that the reader had walked away: a
// render kept running with its response discarded, and a streamed route kept
// producing forever, because the stream loop below is bounded only by *idle*
// time between chunks and an SSE route is never idle. A `cancel` frame aborts
// the entry here, which reaches the route handler's `request.signal` and the
// reader draining its response body.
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

  // Sweeping runs only under pressure, but the reading is returned either way:
  // the speculation check at the call site needs `stopSpeculation` on every
  // tick, not just the ticks that evicted something.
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

  return pressure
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
      dispatchRequest(request, cancellation.signal),
      WORKER_REQUEST_TIMEOUT_MS,
      `Request ${request.type}:${id} timed out after ${WORKER_REQUEST_TIMEOUT_MS}ms`,
      // Answered as an error is not the same as stopped. Without this the work
      // went on after the host had its answer: an API handler watching
      // `request.signal` never saw it abort.
      (error) => cancellation.abort(error),
    )
    if (result?.streamResponse instanceof Response) {
      await emitApiStream(id, result, cancellation.signal)
    } else {
      await writeWorkerMessage({ id, ...result, retainedModuleUrls: registeredModuleUrls.size })
    }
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
/**
 * @param request the parsed NDJSON request frame.
 * @param signal aborted when the host withdraws this request. Reaches the
 *   `Request` an API route handler receives; the coalesced page renders
 *   deliberately do not take it, because one abandoned reader must not abort a
 *   render a second, still-connected request is sharing.
 */
async function dispatchRequest(request, signal) {
  switch (request.type) {
    case 'ssr':
      return handleSsrCoalesced(request)
    case 'flight':
      return handleFlight(request)
    case 'ssg':
      return handleSsgCoalesced(request)
    case 'staticParams':
      return handleStaticParams(request)
    case 'api':
      return handleApi(request, signal)
    case 'action':
      return handleAction(request)
    case 'client':
      return handleClient(request)
    case 'clientVendor':
      return handleClientVendor(request)
    case 'rscClientEntry':
      return handleServerComponentsEntry(request)
    case 'rscPayload':
      // A soft navigation into a server-components route. The browser already
      // has a document, so only the payload is rendered.
      return handleServerComponents(request, { html: false })
    case 'rscAction':
      return handleRscAction(request)
    case 'rscDocument':
      return handleServerComponentsDocument(request)
    case 'warmup':
      if (enforceWorkerCacheBudget().stopSpeculation) {
        return { ok: true, warmed: 0, skipped: 'memory-pressure' }
      }
      return handleWarmup(request)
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
        // The bounds `cache()` is actually running under, read back off the
        // global rather than off the environment: the question a caller has is
        // whether the handshake happened, and re-parsing the variable here
        // would answer it with this line's own arithmetic instead.
        dataCache: dataCacheBounds(),
      }
    case 'documentRead':
      return handleDocumentRead(request)
    case 'documentWrite':
      return handleDocumentWrite(request)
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
 * exit paths need and a stricter backpressure signal than `'drain'` for the
 * chunk loop in `emitApiStream`.
 *
 * Same shape as `writeResponse` in `api-renderer.mjs`, `ssr-renderer.mjs`, and
 * `config-renderer.mjs`. AGENTS.md lets the six local writers differ in shape
 * but not in semantics, and this one had diverged: it honoured the backpressure
 * rule and not the flush-before-exit rule written beside it.
 */
function writeWorkerMessage(message) {
  return new Promise((resolve, reject) => {
    process.stdout.write(`${JSON.stringify(message)}\n`, (error) =>
      error ? reject(error) : resolve(),
    )
  })
}

/**
 * Frame a streamed response as `api-start`, `api-chunk`s, and `api-end`.
 *
 * `streamTrailer` is for a value that does not exist yet when the first frame
 * has to go out. A server-components document is the case: its Flight payload
 * is only complete once the render is, and the host needs it to write the data
 * block the browser hydrates from — which belongs at the *end* of the document
 * anyway. The thunk is awaited after the last chunk and merged into `api-end`.
 *
 * `signal` is what a client disconnect reaches this loop through. The read
 * below is bounded by an *idle* timeout, which an SSE route or any other
 * actively producing stream never reaches, so before cancellation existed an
 * abandoned response pinned this process in an infinite produce loop. Cancelling
 * the reader also runs the source's own `cancel()`, which is where a route
 * releases the timer or subscription driving it.
 */
async function emitApiStream(id, result, signal) {
  // `cancelStream` is destructured out rather than left in `head` for the same
  // reason the two above are: `head` is spread into a frame that is written as
  // JSON, and a key whose value disappears in serialisation is a key that
  // misleads whoever reads this next.
  const { streamResponse, streamTrailer, cancelStream, ...head } = result
  await writeWorkerMessage({
    id,
    frame: 'api-start',
    ...head,
    retainedModuleUrls: registeredModuleUrls.size,
  })

  const endFrame = async () => ({
    id,
    frame: 'api-end',
    ok: true,
    ...(streamTrailer ? await streamTrailer() : null),
    retainedModuleUrls: registeredModuleUrls.size,
  })

  const reader = streamResponse.body?.getReader()
  if (!reader) {
    await writeWorkerMessage(await endFrame())
    return
  }

  // Cancelling the reader settles a `read()` that is already parked, so an
  // abort stops the loop on the same turn rather than after one more chunk.
  const stopReading = () => {
    reader.cancel(signal?.reason).catch(() => {})
  }
  if (signal?.aborted) stopReading()
  else signal?.addEventListener('abort', stopReading, { once: true })

  try {
    while (true) {
      const { done, value } = await withTimeout(
        reader.read(),
        WORKER_REQUEST_TIMEOUT_MS,
        `API response stream ${id} was idle for ${WORKER_REQUEST_TIMEOUT_MS}ms`,
      )
      if (done) break

      const bytes = Buffer.from(value.buffer, value.byteOffset, value.byteLength)
      for (let offset = 0; offset < bytes.length; offset += API_STREAM_CHUNK_BYTES) {
        await writeWorkerMessage({
          id,
          frame: 'api-chunk',
          ok: true,
          bodyBase64: bytes.subarray(offset, offset + API_STREAM_CHUNK_BYTES).toString('base64'),
        })
      }
    }
    // A cancelled stream ended because nobody was reading it, not because the
    // route finished. The host still needs a terminal frame: it holds this
    // request's pending entry — and counts it as in-flight work — until one
    // arrives, so that a worker with an abandoned stream stops attracting new
    // requests instead of looking idle.
    if (signal?.aborted) {
      // Before the frame, so the count it carries is taken after the release
      // rather than before it. `streamTrailer` is what drains a server
      // components render on the way out, and this path never reaches it.
      await cancelStream?.(signal.reason)
      await writeWorkerMessage({
        id,
        frame: 'api-error',
        ok: false,
        code: 'RUV1704',
        message: `API response stream ${id} was cancelled by the host`,
        retainedModuleUrls: registeredModuleUrls.size,
      })
    } else {
      await writeWorkerMessage(await endFrame())
    }
  } catch (error) {
    try {
      await reader.cancel(error)
    } catch {
      // The source may already be closed; the protocol error below is authoritative.
    }
    await cancelStream?.(error)
    await writeWorkerMessage({
      id,
      frame: 'api-error',
      ...workerError(error),
      retainedModuleUrls: registeredModuleUrls.size,
    })
  } finally {
    signal?.removeEventListener('abort', stopReading)
    reader.releaseLock()
  }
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

// --- SSR Handler with Request Coalescing ---
// If two concurrent SSR requests hit the same page+params, only one renders;
// the duplicate awaits the same promise. This eliminates redundant work
// during rapid navigation or concurrent crawler hits.
async function handleSsrCoalesced(request) {
  // A page can observe every request header through `headers()`, not only
  // cookies and authorization. Coalescing requests with different observable
  // context would therefore return the first request's HTML to the second.
  // Hash the complete context to keep the map key bounded while preserving the
  // ordered duplicate values carried by the worker protocol.
  return coalesce(`ssr:${requestContextKey(request)}`, () => handleSsr(request))
}

/**
 * Run `render` once per key, handing every concurrent caller the same promise.
 *
 * The SSR and SSG entry points each had this written out. The mechanism is not
 * where they differ — the *key* is, and that is the only part worth reading
 * twice: what makes two requests the same page is a per-strategy decision, and
 * getting it too coarse returns one caller's HTML to another. Keeping the
 * bookkeeping here leaves each caller owning just that.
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

// --- Warmup Handler ---
// Pre-imports module bundles into V8's module cache during idle time,
// so the first real request for a route doesn't pay the import cost.
async function handleWarmup(request) {
  const { projectRoot, routes } = request
  const resolvedRoot = path.resolve(projectRoot || process.cwd())
  let warmed = 0

  if (routes && Array.isArray(routes)) {
    for (const route of routes) {
      try {
        if (route.pageFile) {
          const layouts = route.appDir
            ? routeLayouts(route.appDir, path.dirname(route.pageFile))
            : []
          const templates = route.appDir
            ? routeTemplates(route.appDir, path.dirname(route.pageFile))
            : []
          const specials = route.appDir
            ? routeSpecials(route.appDir, path.dirname(route.pageFile))
            : null
          // Warmup must produce the same bundle a real request will ask for,
          // or the cache key differs and the warm module is never reused.
          const { outfile, version } = await bundleSsrModule(
            resolvedRoot,
            route.pageFile,
            layouts,
            route.routePath || '/',
            specials,
            templates,
          )
          await importModule(outfile, version)
          warmed++
        }
      } catch {
        // Warmup failures are non-fatal — the module will be compiled on first request.
      }
    }
  }

  // Also pre-resolve React deps for the project root.
  try {
    ensureReactDeps(resolvedRoot)
  } catch {
    // Non-fatal
  }

  return { ok: true, warmed, moduleCacheSize: moduleCache.size }
}

/**
 * Stable digest of everything an SSR render can observe from its request.
 * Header names are case-insensitive, but pair order and repeated values remain
 * intact because `Headers` can expose their combined ordering.
 */
function requestContextKey(request) {
  const headerPairs = Array.isArray(request.headerPairs)
    ? request.headerPairs.map(([name, value]) => [String(name).toLowerCase(), String(value)])
    : []
  return createHash('sha256')
    .update(
      JSON.stringify({
        projectRoot: String(request.projectRoot || ''),
        appDir: String(request.appDir || ''),
        pageFile: String(request.pageFile || ''),
        requestPath: String(request.requestPath || ''),
        requestTarget: String(request.requestTarget || request.requestPath || ''),
        routePath: String(request.routePath || request.requestPath || ''),
        params: request.params || {},
        method: String(request.method || 'GET').toUpperCase(),
        headerPairs,
      }),
    )
    .digest('hex')
}

// --- SSR Handler ---
async function handleSsr(request) {
  // A server-components route renders through two graphs and returns a payload
  // beside its HTML, so it takes its own path from here rather than a branch
  // inside a render that assumes one graph.
  if (request.serverComponents) return handleServerComponents(request)

  const { projectRoot, appDir, pageFile, requestPath, requestTarget, params, routePath } = request

  const resolvedRoot = path.resolve(projectRoot || process.cwd())
  ensureReactDeps(resolvedRoot)
  await ensureInstrumentation(resolvedRoot)

  const layouts = routeLayouts(appDir, path.dirname(pageFile))
  const templates = routeTemplates(appDir, path.dirname(pageFile))
  const slots = routeSlots(appDir, path.dirname(pageFile))
  const specials = routeSpecials(appDir, path.dirname(pageFile))
  // The route pattern, not the concrete URL: it keys the client-side route
  // registry, and a per-URL key would make every dynamic request a cache miss.
  const { outfile, version, inputsVersion, inputs } = await bundleSsrModule(
    resolvedRoot,
    pageFile,
    layouts,
    routePath || requestPath,
    specials,
    { templates, slots },
  )
  const mod = await importRenderModule(outfile, version, pageFile)
  const context = requestContext({
    headerPairs: request.headerPairs,
    method: request.method,
    url: requestTarget || requestPath,
    params: params || {},
  })
  const html = await runWithRequestContext(context, () =>
    mod.render({
      path: requestPath,
      params: params || {},
      renderTimeoutMs: WORKER_REQUEST_TIMEOUT_MS,
    }),
  )

  // `requestScoped` tells the server this HTML belongs to one request and must
  // not enter a cache shared with other users. It is reported rather than
  // inferred: only the render knows whether it read a cookie.
  return {
    ok: true,
    html,
    requestScoped: usedRequestContext(context),
    inputsVersion,
    inputs,
  }
}

/** Render one public, version-bound Flight payload through the SSR module graph. */
async function handleFlight(request) {
  const { projectRoot, appDir, pageFile, requestPath, params, routePath, artifactVersion } = request
  const resolvedRoot = path.resolve(projectRoot || process.cwd())
  await ensureInstrumentation(resolvedRoot)
  ensureReactDeps(resolvedRoot)
  const layouts = routeLayouts(appDir, path.dirname(pageFile))
  const templates = routeTemplates(appDir, path.dirname(pageFile))
  const slots = routeSlots(appDir, path.dirname(pageFile))
  const specials = routeSpecials(appDir, path.dirname(pageFile))
  const { outfile, version, inputsVersion, inputs } = await bundleSsrModule(
    resolvedRoot,
    pageFile,
    layouts,
    routePath || requestPath,
    specials,
    { templates, slots },
  )
  const mod = await importModule(outfile, version)
  const context = requestContext({
    method: 'GET',
    url: requestPath,
    headerPairs: [],
    params: params || {},
  })
  const source = await readFile(pageFile, 'utf8')
  const usesCache = hasModuleDirective(source, 'use cache')
  const produce = () => mod.flight({ path: requestPath, params: params || {} })
  const tree = await runWithRequestContext(context, () =>
    usesCache
      ? serverCache(flightCacheKey(routePath || requestPath, requestPath, params)).get(produce)
      : produce(),
  )
  if (usedRequestContext(context)) {
    throw new Error('RUV1840 Flight payload read private request state')
  }
  return {
    ok: true,
    flight: encodeFlightPayload({
      manifestVersion: artifactVersion,
      route: requestPath,
      tree,
    }),
    inputsVersion,
    inputs,
  }
}

function flightCacheKey(routePath, requestPath, params) {
  const sortedParams = Object.fromEntries(Object.entries(params || {}).sort(compareEntryKeys))
  return `flight:${JSON.stringify([routePath, requestPath, sortedParams])}`
}

// --- SSG Handler with Request Coalescing ---
async function handleSsgCoalesced(request) {
  const { pageFile, requestPath, params, mode, fresh } = request
  // Params are sorted for the same reason `flightCacheKey` sorts them: the two
  // objects describe the same page whichever order their keys were built in,
  // and an unsorted key silently answers that they are different renders.
  const sortedParams = Object.fromEntries(Object.entries(params || {}).sort(compareEntryKeys))
  const coalesceKey = `ssg:${pageFile}:${requestPath}:${JSON.stringify(sortedParams)}:${mode || 'full'}:${fresh ? 'fresh' : 'cached'}`
  return coalesce(coalesceKey, () => handleSsg(request))
}

// --- SSG Handler ---
// Renders a page at build time (or for ISR background revalidation).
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

// --- API Handler ---
async function handleApi(request, signal) {
  const {
    projectRoot,
    routeFile,
    method,
    requestPath,
    params,
    headers: requestHeaders = {},
    headerPairs,
    body: requestBody,
    bodyBase64,
    streamResponse,
  } = request

  const resolvedRoot = path.resolve(projectRoot || process.cwd())
  await ensureInstrumentation(resolvedRoot)
  const { outfile, version, inputsVersion, inputs } = await bundleApiModule(resolvedRoot, routeFile)
  const mod = await importModule(outfile, version)
  const upperMethod = String(method ?? 'GET').toUpperCase()
  const selected = selectRouteHandler(mod, upperMethod)
  const dependencyMetadata = dependencyResponseMetadata(
    inputsVersion,
    inputs,
    request.knownInputsVersion,
  )

  if (!selected) {
    const refusal = methodNotAllowed(mod, upperMethod)
    return {
      ok: true,
      status: refusal.status,
      headers: { allow: refusal.allow, 'content-type': 'text/plain; charset=utf-8' },
      body: refusal.body,
      ...dependencyMetadata,
    }
  }
  const handler = selected.handler
  const requestInit = {
    method: upperMethod,
    // headerPairs preserves duplicate values; retain the object fallback for
    // older Rust workers that only send the legacy headers field.
    headers: Array.isArray(headerPairs) ? headerPairs : requestHeaders,
    // A real signal, aborted when the host withdraws the request. A route that
    // inspects `request.signal` — to stop a long poll, to cancel its own
    // outbound `fetch` — now observes the disconnect it was always written to
    // observe; before this it was handed a `Request` with no signal at all.
    signal,
  }
  if (upperMethod !== 'GET' && upperMethod !== 'HEAD') {
    if (typeof bodyBase64 === 'string') {
      requestInit.body = Buffer.from(bodyBase64, 'base64')
    } else if (requestBody != null) {
      requestInit.body = requestBody
    }
  }
  const req = new Request(`http://localhost${requestPath}`, requestInit)
  // An API route already receives the `Request`, so the ambient accessors are
  // redundant there — but a helper shared with a page must not stop working
  // because it was called from a route handler instead.
  const context = requestContext({
    headerPairs,
    headers: requestHeaders,
    method: upperMethod,
    url: requestPath,
    params: params || {},
  })
  const result = await runWithRequestContext(context, () =>
    handler({ request: req, params: params || {} }),
  )
  const revalidate = await settleRequestCaches(context)
  const response = normalizeResponse(result, `${upperMethod} ${requestPath}`)
  // `Response.error()` has status 0, which is no HTTP status. The deployed
  // handler answers it 500 (`refuseNetworkError` in `serverless-handler.mjs`);
  // failing the request here gives the native host the same failure to map.
  if (response.type === 'error' || response.status === 0) {
    throw new Error(
      `the handler for ${upperMethod} ${requestPath} returned Response.error(), a network error with no HTTP status`,
    )
  }
  const headerPairsResult = responseHeaderPairs(response)
  const headers = Object.fromEntries(headerPairsResult)

  if (streamResponse && !selected.omitBody) {
    return {
      ok: true,
      status: response.status,
      headers,
      headerPairs: headerPairsResult,
      revalidate,
      ...dependencyMetadata,
      streamResponse: response,
    }
  }

  // A `HEAD` answered by the route's `GET` keeps every header and drops the
  // content. The Rust host strips it again at the socket; doing it here as well
  // costs nothing and means the rule lives in one place across all three hosts.
  // The dropped body is cancelled rather than abandoned, so a streaming `GET`
  // stops producing into a stream nobody will read.
  if (selected.omitBody) await response.body?.cancel()
  const body = selected.omitBody ? '' : await response.text()

  return {
    ok: true,
    status: response.status,
    headers,
    headerPairs: headerPairsResult,
    revalidate,
    ...dependencyMetadata,
    body,
  }
}

function dependencyResponseMetadata(inputsVersion, inputs, knownInputsVersion) {
  if (knownInputsVersion === inputsVersion) return { inputsVersion }
  return { inputsVersion, inputs }
}

function responseHeaderPairs(response) {
  const headerPairs = []
  for (const [name, value] of response.headers.entries()) {
    if (name !== 'set-cookie') headerPairs.push([name, value])
  }
  for (const value of response.headers.getSetCookie()) {
    headerPairs.push(['set-cookie', value])
  }
  return headerPairs
}

// --- Action Handler ---
async function handleAction(request) {
  const {
    projectRoot,
    actionFile,
    actionName,
    payloadJson,
    contentType,
    requestPath,
    headers: requestHeaders = {},
    headerPairs,
  } = request

  const resolvedRoot = path.resolve(projectRoot || process.cwd())
  await ensureInstrumentation(resolvedRoot)
  const { outfile, version, inputsVersion, inputs } = await bundleActionModule(
    resolvedRoot,
    actionFile,
  )
  const mod = await importModule(outfile, version)
  const action = mod[actionName]
  const dependencyMetadata = dependencyResponseMetadata(
    inputsVersion,
    inputs,
    request.knownInputsVersion,
  )

  if (typeof action !== 'function' || action.ruvyxa?.kind !== 'action') {
    return {
      ok: true,
      status: 404,
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify({
        error: `Action ${actionName} was not found in ${path.basename(actionFile)}`,
      }),
      ...dependencyMetadata,
    }
  }

  const input = parseActionPayload(payloadJson, contentType)
  const invalidated = []
  const req = new Request(`http://localhost${requestPath}`, {
    method: 'POST',
    // headerPairs preserves duplicate cookies and is the canonical protocol
    // representation. Keep the legacy map fallback for older Rust callers.
    headers: Array.isArray(headerPairs)
      ? headerPairs
      : {
          ...requestHeaders,
          'content-type': requestHeaders['content-type'] || contentType || 'application/json',
        },
    body: contentType === 'application/x-www-form-urlencoded' ? payloadJson : JSON.stringify(input),
  })
  const context = requestContext({
    headerPairs,
    headers: requestHeaders,
    method: 'POST',
    url: requestPath,
  })
  const result = await runWithRequestContext(context, () =>
    action(input, {
      request: req,
      invalidate(key) {
        invalidated.push(key)
      },
    }),
  )
  let response = normalizeActionResult(result, invalidated)
  const headersWithInternalEventRemoved = new Headers(response.headers)
  headersWithInternalEventRemoved.delete('x-ruvyxa-realtime-event')
  response = new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: headersWithInternalEventRemoved,
  })
  const realtimeEvent =
    response.status >= 200 && response.status < 400
      ? actionRealtimeEvent(action, actionName, requestPath, invalidated)
      : null
  if (realtimeEvent) {
    response.headers.set('x-ruvyxa-realtime-event', encodeRealtimeEvent(realtimeEvent))
  }
  const body = await response.text()
  const headerPairsResult = responseHeaderPairs(response)
  const headers = Object.fromEntries(headerPairsResult)

  return {
    ok: true,
    status: response.status,
    headers,
    headerPairs: headerPairsResult,
    revalidate: await settleRequestCaches(context),
    ...dependencyMetadata,
    body,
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

async function bundleSsrModule(
  projectRoot,
  pageFile,
  layouts,
  routePath = '/',
  specials = null,
  nested = {},
) {
  const cacheDir = path.join(projectRoot, '.ruvyxa', 'cache', 'ssr')
  await ensureDir(cacheDir)

  const {
    imports,
    layoutNames: wrappers,
    levels,
    names,
    metaNames,
  } = pageEntryParts(
    `import Page, * as PageModule from ${JSON.stringify(toImportPath(pageFile))}`,
    pageFile,
    layouts,
    specials,
    nested,
  )

  const moduleCode = nodeSsrEntrySource({
    imports,
    pageName: 'Page',
    pageModuleName: 'PageModule',
    layoutNames: wrappers,
    levels,
    routePath,
    readyEvent: 'onAllReady',
    tolerateStreamErrors: true,
    metaNames,
    ...names,
  })

  const hash = createHash('sha256').update(moduleCode).update(pageFile).digest('hex').slice(0, 16)
  const outfile = path.join(cacheDir, `${hash}.mjs`)

  const cacheKey = `ssr:${pageFile}:${hash}`
  return cachedBundle(cacheKey, bundleCacheHit, async () => {
    const bundle = await compileBundleWithMetadata({
      projectRoot,
      entrySource: moduleCode,
      sourcefile: 'ruvyxa:ssr-entry.tsx',
      outfile,
      platform: serverPlatform(),
      external: ['react', 'react/jsx-runtime', 'react-dom/server', 'node:stream'],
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

async function bundleApiModule(projectRoot, routeFile) {
  const cacheDir = path.join(projectRoot, '.ruvyxa', 'cache', 'api')
  await ensureDir(cacheDir)

  const moduleCode = `export * from ${JSON.stringify(toImportPath(routeFile))}`
  const hash = createHash('sha256').update(moduleCode).update(routeFile).digest('hex').slice(0, 16)
  const outfile = path.join(cacheDir, `${hash}.mjs`)

  const cacheKey = `api:${routeFile}:${hash}`
  return cachedBundle(cacheKey, bundleCacheHit, async () => {
    const bundle = await compileBundleWithMetadata({
      projectRoot,
      entrySource: moduleCode,
      sourcefile: 'ruvyxa:api-entry.ts',
      outfile,
      platform: serverPlatform(),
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

async function bundleActionModule(projectRoot, actionFile) {
  const cacheDir = path.join(projectRoot, '.ruvyxa', 'cache', 'actions')
  await ensureDir(cacheDir)

  const moduleCode = `export * from ${JSON.stringify(toImportPath(actionFile))}`
  const hash = createHash('sha256').update(moduleCode).update(actionFile).digest('hex').slice(0, 16)
  const outfile = path.join(cacheDir, `${hash}.mjs`)

  const cacheKey = `action:${actionFile}:${hash}`
  return cachedBundle(cacheKey, bundleCacheHit, async () => {
    const bundle = await compileBundleWithMetadata({
      projectRoot,
      entrySource: moduleCode,
      sourcefile: 'ruvyxa:action-entry.ts',
      outfile,
      platform: serverPlatform(),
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
 * Compile the bundle that can run this route's server functions.
 *
 * Keyed by the reference list rather than by the route: two routes that reach
 * the same actions file share one bundle, and one route whose actions change
 * gets a new one. The list arrives already sorted from the compiler, so the key
 * is stable across processes.
 */
async function bundleRscActionModule(projectRoot, appDir, references) {
  const cacheDir = path.join(projectRoot, '.ruvyxa', 'cache', 'rsc')
  await ensureDir(cacheDir)

  const referenceBase = rscReferenceBase(appDir)
  const moduleCode = rscActionEntrySource({ references })
  const hash = createHash('sha256')
    .update(moduleCode)
    .update(referenceBase)
    .digest('hex')
    .slice(0, 16)
  const outfile = path.join(cacheDir, `action.${hash}.mjs`)
  const cacheKey = `rsc:action:${hash}`

  return cachedBundle(cacheKey, rscBundleCacheHit, async () => {
    const bundle = await compileBundleWithMetadata({
      projectRoot,
      entrySource: moduleCode,
      sourcefile: 'ruvyxa:rsc-action.tsx',
      outfile,
      platform: serverPlatform(),
      // The server functions run in the same realm the page renders in, so this
      // bundle carries the `react-server` build for the same reason the render
      // entry does: an action that returns an element tree must produce one the
      // page's own React can serialise.
      bundleTarget: 'react-server',
      clientReferenceBase: referenceBase,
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
 * Turn the bytes a server-function call arrived with back into React's shape.
 *
 * `encodeReply` produces a string for plain arguments and `FormData` when one
 * of them is a file or a stream, and `decodeReply` needs to be handed the same
 * kind back. `Response` is the parser for the second case — reimplementing
 * multipart parsing to avoid constructing one would be a second answer to a
 * question the runtime already answers.
 */
async function decodeActionBody(contentType, bodyBase64) {
  const bytes = Buffer.from(bodyBase64 ?? '', 'base64')
  if ((contentType ?? '').toLowerCase().startsWith('multipart/form-data')) {
    return await new Response(bytes, { headers: { 'content-type': contentType } }).formData()
  }
  return bytes.toString('utf8')
}

/**
 * Turn a submitted form's bytes into `FormData`.
 *
 * Separate from {@link decodeActionBody} because the two decode different
 * things. That one decodes what React's own encoder produced, which is a string
 * unless an argument forced multipart; this one decodes what a *browser*
 * produced from a `<form>`, which is multipart or url-encoded and never a
 * string. `Response` parses both from their content type, so neither case needs
 * a parser written here.
 */
async function decodeFormBody(contentType, bodyBase64) {
  const bytes = Buffer.from(bodyBase64 ?? '', 'base64')
  return await new Response(bytes, { headers: { 'content-type': contentType } }).formData()
}

/**
 * Run the server function a plain form post named, before the page is rendered.
 *
 * This is what `<form action={save}>` does in a browser with no JavaScript. The
 * hydrated page posts to `/__ruvyxa/rsc` and patches itself from the reply; a
 * page whose bundle has not loaded — or never will — submits the form the way
 * HTML always has, to the URL it is on. React put the reference id and any
 * bound arguments in hidden fields when it rendered the form, so the submission
 * carries everything needed to find the function.
 *
 * The action runs *before* the render and inside the same request context, so
 * what it wrote is what the page reads, and a `revalidatePath()` it called is
 * collected with the render's own.
 *
 * `null` unless a form post actually named an action. Any other POST to a page
 * — a search form, a probe, a stray request — renders the route unchanged,
 * which is what it did before this existed.
 */
async function runPostedFormAction({ projectRoot, appDir, request, server, registry }) {
  if (!request.formBody) return null
  const formData = await decodeFormBody(request.formContentType, request.formBody)
  const references = mergeServerReferences(server.serverReferences, registry.serverReferences)
  if (references.length === 0) return null
  const action = await bundleRscActionModule(projectRoot, appDir, references)
  const actionModule = await importModule(action.outfile, action.version)
  return await actionModule.runFormAction({ formData, serverManifest: serverManifest() })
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

/**
 * Run one server function and encode what it returned.
 *
 * The reply is a Flight payload, not JSON, so the function may return an
 * element tree containing client components — which is why it is serialised
 * against the same manifest a page render uses.
 *
 * The route travels with the call because it decides which graphs are searched
 * for the reference. A server function is reachable from the route whose page
 * or client components import it, and resolving it that way costs one compile
 * the host has usually already done, where a build-wide table of every action
 * in the application would be a second index to keep current.
 */
async function handleRscAction(request) {
  const { appDir, requestPath, requestTarget, params, routePath, reference } = request
  const { resolvedRoot, server } = await prepareRscRoute(request)
  // Compiled for its reference list, not for its output: this is the graph that
  // sees the actions a `'use client'` component imports.
  const registry = await bundleRscSsrRegistry(resolvedRoot, appDir, server.clientReferences)
  const references = mergeServerReferences(server.serverReferences, registry.serverReferences)
  if (references.length === 0) {
    const error = new Error(
      `RUV1866 ${routePath || requestPath} declares no server functions, so ${reference} cannot be called on it`,
    )
    error.code = 'RUV1866'
    throw error
  }

  const action = await bundleRscActionModule(resolvedRoot, appDir, references)
  const actionModule = await importModule(action.outfile, action.version)

  const context = requestContext({
    headerPairs: request.headerPairs,
    method: request.method || 'POST',
    url: requestTarget || requestPath,
    params: params || {},
  })

  let failure = null
  const stream = await runWithRequestContext(context, async () =>
    actionModule.callServerFunction({
      reference,
      body: await decodeActionBody(request.contentType, request.body),
      manifest: flightManifest(server.clientReferences),
      serverManifest: serverManifest(),
      options: {
        onError(error) {
          failure ??= error
        },
      },
    }),
  )
  const payload = await readStreamText(stream)
  if (failure) throw failure

  return {
    ok: true,
    rscPayload: payload,
    requestScoped: usedRequestContext(context),
    revalidate: await settleRequestCaches(context),
  }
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
async function handleServerComponents(request, { fresh = false, html = true } = {}) {
  const { appDir, requestPath, requestTarget, params, routePath } = request
  const { resolvedRoot, server } = await prepareRscRoute(request)
  // The registry is only needed by the SSR pass: it is what turns a reference
  // id into a module whose markup can be rendered. A payload-only render never
  // resolves one, so a soft navigation does not pay to compile it.
  let registry = null
  if (html) {
    registry = await bundleRscSsrRegistry(resolvedRoot, appDir, server.clientReferences)
    await importModule(registry.outfile, registry.version)
  }
  const serverModule = await importModule(
    server.outfile,
    fresh ? isolatedVersion(server.version) : server.version,
  )

  const context = requestContext({
    headerPairs: request.headerPairs,
    method: request.method,
    url: requestTarget || requestPath,
    params: params || {},
  })
  const rendered = await runWithRequestContext(context, async () => {
    // Inside the context, before the render: an action that set a cookie or
    // wrote a row must have done so by the time the page reads either.
    const posted = registry
      ? await runPostedFormAction({ projectRoot: resolvedRoot, appDir, request, server, registry })
      : null
    return await renderServerComponents({
      serverModule,
      references: server.clientReferences,
      ctx: { path: requestPath, params: params || {} },
      routePath: routePath || requestPath,
      html,
      formState: posted?.formState ?? null,
    })
  })

  // Both compiles when both ran. A pre-rendered page is cached against these,
  // and the registry is what supplies the client components React renders into
  // the HTML — including the hidden fields of a `<form action={fn}>`, whose
  // reference id is versioned by the action module's source. Reported from the
  // server graph alone, editing that module left every pre-rendered page
  // serving markup that names a function id the server no longer registers.
  const inputs = registry
    ? [...new Set([...(server.inputs ?? []), ...(registry.inputs ?? [])])]
    : (server.inputs ?? [])

  return {
    ok: true,
    html: rendered.html ?? undefined,
    rscPayload: rendered.payload,
    requestScoped: usedRequestContext(context),
    revalidate: await settleRequestCaches(context),
    dependencyHash: server.dependencyHash,
    inputsVersion: inputsVersionOf(inputs),
    inputs,
  }
}

/**
 * Render a server-components document as a stream.
 *
 * The same render as `handleServerComponents`, returned before it has finished.
 * Nothing here waits for the whole tree, so a `Suspense` boundary around a slow
 * server component sends its fallback with the shell and its content whenever
 * the server has it — instead of holding the first byte of the document until
 * the slowest part of the page is done.
 *
 * Only a route whose document is produced per request can do this. One that is
 * pre-rendered, cached, or revalidated has to become a string somewhere, and
 * that is `handleServerComponents` a few lines up.
 *
 * The payload rides out in the `api-end` trailer rather than in the first frame:
 * it is complete only when the render is, and the host writes it into the
 * document at the point the stream ends.
 */
async function handleServerComponentsDocument(request) {
  const { appDir, requestPath, requestTarget, params, routePath } = request
  const { resolvedRoot, server } = await prepareRscRoute(request)
  const registry = await bundleRscSsrRegistry(resolvedRoot, appDir, server.clientReferences)
  await importModule(registry.outfile, registry.version)
  const serverModule = await importModule(server.outfile, server.version)

  const context = requestContext({
    headerPairs: request.headerPairs,
    method: request.method,
    url: requestTarget || requestPath,
    params: params || {},
  })
  const rendered = await runWithRequestContext(context, async () => {
    const posted = await runPostedFormAction({
      projectRoot: resolvedRoot,
      appDir,
      request,
      server,
      registry,
    })
    return await renderServerComponentsStream({
      serverModule,
      references: server.clientReferences,
      ctx: { path: requestPath, params: params || {} },
      routePath: routePath || requestPath,
      formState: posted?.formState ?? null,
    })
  })

  return {
    ok: true,
    streamResponse: new Response(rendered.stream),
    async streamTrailer() {
      const payload = await rendered.payload
      for (const failure of rendered.failures) {
        // Reported, never thrown: the response left before this was known, and
        // the only thing left to do with it is put it in the log.
        console.error('[ruvyxa] server component failed after the shell was sent', failure)
      }
      return { rscPayload: payload }
    },
    // The other end of `streamTrailer`. That one is only ever called on the
    // success path, so on a disconnect or an idle timeout the payload branch
    // behind this render kept reading with nobody left to hand it to — a
    // retained React render, per abandoned request, for the life of the worker.
    // `emitApiStream` calls this instead on exactly those paths.
    async cancelStream(reason) {
      await rendered.cancelPayload(reason)
    },
    // Read from the `api-start` frame, so the host can keep its dependency
    // bookkeeping current without waiting for the body. A form action has
    // already run by this point, which is why its `revalidatePath()` calls can
    // travel here rather than in the trailer.
    requestScoped: usedRequestContext(context),
    revalidate: await settleRequestCaches(context),
    dependencyHash: server.dependencyHash,
    inputsVersion: server.inputsVersion,
    inputs: server.inputs,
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

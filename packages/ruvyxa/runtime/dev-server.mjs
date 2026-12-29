/**
 * The server behind `ruvyxa dev`.
 *
 * It runs the same generated program a deployment runs, and gives it routes
 * that are compiled the first time a request needs them. So a page, an API
 * route, or a header cannot answer one way here and another in production.
 *
 * The CLI owns the public port. It watches files, serves browser modules and
 * hot reload, and passes every other request to this process on a local port.
 * The two talk over standard input and output, one message per line:
 *
 * - in, once: the settings that hold for the life of the server.
 * - in, after an edit: `{ id, … }` with what changed, answered `{ ack: id }`.
 * - out: `{ ready: true }` once it answers requests, or `{ fatal }` with why it
 *   never will.
 * - out: `{ inputs }`, the source files a compiled route was made from.
 *
 * An update may be answered `{ ack: id, restart: true }`: it changed what only
 * runs when the server starts.
 */

import { createHash } from 'node:crypto'
import { readFileSync, rmSync } from 'node:fs'
import { copyFile, mkdir, readdir, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'

import { runtimeBuildPolicy, standaloneServerSource } from '@ruvyxa/core'

import { actionReferenceId } from './action-runtime.mjs'
import { collectSpecials, INSTRUMENTATION_FILES, invalidateCompilerCache } from './compiler.mjs'
import { copyRuntimeFiles } from './deployment-files.mjs'
import { loadContentEngine, loadProjectConfig } from './project-config.mjs'
import { createCanonicalRouteMatcher } from './route-match.mjs'
import { actionFileFor, materializeRouteModules } from './route-registry.mjs'
import { logRecord } from './serverless-handler.mjs'

/** Marks the lines of standard output that are for the CLI. */
const MESSAGE_PREFIX = '@ruvyxa '

/** The page behind an unmatched URL, which no route in the manifest names. */
const NOT_FOUND_ROUTE = { id: 'app/not-found', path: '/__ruvyxa/not-found', kind: 'page' }

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })[Symbol.asyncIterator]()
const settings = JSON.parse((await lines.next()).value)
const projectRoot = path.resolve(settings.root)
const cacheRoot = path.join(projectRoot, '.ruvyxa', 'cache', 'dev-server')
// Two servers may run in one project, and what this one stores is its own.
const directory = path.join(cacheRoot, String(process.pid))

/** What an edit can change. */
let routes = []
let matchRoute = () => null
let shells = {}
let artifacts = {}

/** Compiled routes by id: `{ module, inputs }`, or the compile in progress. */
const compiled = new Map()

/** What runs once: the proxy, instrumentation, and what they import. */
let application
let config
let content
let appDir

try {
  await start()
} catch (error) {
  send({ fatal: describeFailure(error) }, () => process.exit(1))
}

async function start() {
  await removeAbandonedDirectories()
  await rm(directory, { recursive: true, force: true })
  await mkdir(directory, { recursive: true })
  process.on('exit', () => {
    // The next server removes what a killed one leaves.
    try {
      rmSync(directory, { recursive: true, force: true })
    } catch {
      // A file still open on Windows.
    }
  })
  applyState(settings.state)

  config = await loadProjectConfig(projectRoot, 'dev-server')
  content = await loadContentEngine(projectRoot, config)
  if (content?.warning) console.warn(`[ruvyxa] ${content.warning}`)
  appDir = path.resolve(projectRoot, config.appDir || 'app')

  // Compiled apart from the routes. A shared cache handler is left out: entries
  // written here have no build to belong to.
  application = await compileModules(
    { config: { ...config, cache: { ...config.cache, handler: undefined } } },
    [],
    path.join(directory, 'application'),
  )

  globalThis.__RUVYXA_DEV_SERVER__ = {
    loadRouteModule: async (routeId) => (await loadRoute(findRoute(routeId))).module.page,
    loadActionModule: async (routeId) => (await loadRoute(findRoute(routeId))).module.action,
    projectProxy: application.module.projectProxy,
    manifest: {
      routes: [],
      i18n: settings.i18n,
      publicDir: settings.publicDir,
      matchRoute: (pathname) => matchRoute(pathname),
      notFoundDocument,
      errorResponse,
      generatedFile,
      log,
    },
  }

  await writeServer()
  void answerUpdates()
  await import(pathToFileURL(path.join(directory, 'server', 'index.mjs')).href)
  if (settings.prebundle) prepareFirstPage()
}

/** Say when the server is ready, and otherwise only what went wrong. */
function log(level, message, fields = {}) {
  if (message === 'listening on') send({ ready: true })
  else if (level !== 'info') logRecord('text', level, message, fields)
}

/** Write the production server's program, with this module as its registry. */
async function writeServer() {
  const server = path.join(directory, 'server')
  const source = standaloneServerSource({
    runtime: settings.runtime,
    runtimePolicy: runtimeBuildPolicy({ buildInfo: settings.policy }),
    development: true,
  })
  await mkdir(server, { recursive: true })
  await copyRuntimeFiles(source, import.meta.dirname, server)
  await writeFile(path.join(server, 'index.mjs'), source)
  await writeFile(
    path.join(server, 'manifest.mjs'),
    'export default globalThis.__RUVYXA_DEV_SERVER__.manifest\n',
  )
  await writeFile(
    path.join(server, 'route-modules.mjs'),
    `export const { loadRouteModule, loadActionModule, projectProxy } =
  globalThis.__RUVYXA_DEV_SERVER__
export const documentCacheHandler = null
`,
  )
}

/** Take the updates the CLI sends, in order, for as long as it lives. */
async function answerUpdates() {
  for await (const line of lines) {
    if (line.trim() === '') continue
    const { id, state, changed } = JSON.parse(line)
    applyState(state)
    if (changed) await forget(changed)
    send({ ack: id, restart: changed ? outdatesApplication(changed) : false })
  }
}

function applyState(state) {
  routes = state.routes.map(withDerivedFields)
  matchRoute = createCanonicalRouteMatcher(routes)
  shells = state.shells
  artifacts = state.artifacts
  // Read by every page as it renders; see `headConstants`.
  globalThis.__RUVYXA_STYLE_HEAD = state.head.styles
  globalThis.__RUVYXA_ASSET_LINKS = state.head.assetLinks
}

/** Whether an edit reaches the modules that only run when the server starts. */
function outdatesApplication({ paths }) {
  return paths
    .map(comparablePath)
    .some(
      (file) =>
        application.inputs.includes(file) ||
        (path.dirname(file) === comparablePath(projectRoot) &&
          INSTRUMENTATION_FILES.includes(path.basename(file))),
    )
}

/**
 * Give a route what is made from its current source: the id its server action
 * is called by, and the version of the browser bundle that was served for it.
 */
function withDerivedFields(route) {
  const file = actionFileFor({ root: projectRoot }, route)
  return Object.defineProperties(route, {
    actionReferenceId: {
      get: () => (file ? actionReferenceId(route.id, readFileSync(file, 'utf8')) : undefined),
      // Compiling the route sets the id it had then.
      set() {},
    },
    artifactVersion: { get: () => artifacts[route.path] },
  })
}

/**
 * Drop what was made from the files in `paths`, or everything after a change
 * that can reach a route that never read them, such as a new file.
 */
async function forget({ paths, everything }) {
  invalidateCompilerCache(everything ? [] : paths)
  const files = paths.map(comparablePath)
  for (const [routeId, entry] of compiled) {
    // A compile in progress may have read the old file already.
    const affected =
      everything ||
      !entry.inputs ||
      files.some((file) => entry.inputs.some((input) => file === input || isInside(file, input)))
    if (affected) compiled.delete(routeId)
  }
  await rm(path.join(directory, 'server', 'prerender'), { recursive: true, force: true })
}

function findRoute(routeId) {
  if (routeId === NOT_FOUND_ROUTE.id) return NOT_FOUND_ROUTE
  const route = routes.find((candidate) => candidate.id === routeId)
  if (!route) throw new Error(`Route ${routeId} no longer exists`)
  return route
}

async function loadRoute(route) {
  for (;;) {
    let entry = compiled.get(route.id)
    if (!entry) {
      entry = { inputs: null, result: null }
      entry.result = compileRoute(route, entry)
      compiled.set(route.id, entry)
    }
    try {
      const result = await entry.result
      if (compiled.get(route.id) === entry) return result
    } catch (error) {
      // The next request tries again: the fix may be in a file never reached.
      if (compiled.get(route.id) !== entry) continue
      compiled.delete(route.id)
      throw error
    }
  }
}

/** The last compile of each route, so two never write one file at a time. */
const compiling = new Map()

async function compileRoute(route, entry) {
  const previous = compiling.get(route.id)
  const run = (async () => {
    await previous?.catch(() => {})
    // Instrumentation has to be running before any project code does.
    await application.module.loadActionModule('')
    return compileModules(
      { config, routesOnly: true },
      [route],
      path.join(directory, 'routes', hash(route.id)),
    )
  })()
  compiling.set(route.id, run)
  const { module, version, inputs } = await run
  entry.inputs = inputs
  send({ inputs: { route: route.path, version, files: inputs } })

  const page = await module.loadRouteModule(route.id)
  return {
    module: {
      // A client-rendered page is a shell the browser fills in. A build writes
      // it to disk; here the CLI sends it.
      page:
        route.render?.strategy === 'csr' && shells[route.id]
          ? { ...page, render: async () => shells[route.id] }
          : page,
      action: await module.loadActionModule(route.id),
    },
  }
}

async function compileModules(project, modules, destination) {
  await mkdir(destination, { recursive: true })
  const clientAssets = new Map(
    modules
      .filter((route) => route.render && route.render.hydration !== 'none')
      .map((route) => [
        route.path,
        {
          src: `/__ruvyxa/client?path=${encodeURIComponent(route.path)}`,
          preloads: [],
          hydration: route.render.hydration ?? 'load',
          hydrationLoader: '/__ruvyxa/hydration-loader.js',
        },
      ]),
  )
  const result = await materializeRouteModules(
    {
      ...project,
      root: projectRoot,
      buildId: '',
      development: true,
      cacheDir: path.join(destination, 'cache'),
    },
    { routes: modules },
    destination,
    settings.runtime,
    { clientAssets, styleHead: null, headDefaults: {} },
  )
  return {
    module: await importVersion(result.outfile, result.contentHash),
    version: result.contentHash,
    inputs: result.inputs.map((file) => comparablePath(path.resolve(projectRoot, file))),
  }
}

/**
 * Import what a file holds now.
 *
 * Each version gets a name of its own. A query on the URL is not enough: Bun
 * answers a path it has imported before with the first module, whatever follows.
 */
async function importVersion(file, version) {
  const copy = file.replace(/\.mjs$/, `.${version}.mjs`)
  await copyFile(file, copy)
  try {
    return await import(pathToFileURL(copy).href)
  } finally {
    await rm(copy, { force: true })
  }
}

/** `app/not-found.tsx` rendered for this URL, when the project has one. */
async function notFoundDocument(pathname) {
  const file = collectSpecials(appDir, appDir).notFound
  if (!file) return null
  const { module } = await loadRoute({ ...NOT_FOUND_ROUTE, file })
  return module.page.render({ path: pathname, params: {} })
}

/** What went wrong, for the CLI to show as the error overlay. */
function errorResponse(error, pathname) {
  return Response.json(
    { ...describeFailure(error), file: matchRoute(pathname)?.route.file },
    { status: 500, headers: { 'x-ruvyxa-dev-error': '1' } },
  )
}

function describeFailure(error) {
  const failure = error instanceof Error ? error : new Error(String(error))
  const { code, message, stack } = failure
  return { code: typeof code === 'string' ? code : undefined, message, stack }
}

/**
 * A file `ruvyxa build` would have published: the content engine's, and the
 * sitemap and robots files the CLI writes while it runs.
 */
function generatedFile(pathname) {
  const artifact = content?.artifact(projectRoot, pathname)
  if (artifact) {
    return new Response(artifact.body, {
      headers: { 'content-type': artifact.contentType, 'cache-control': 'no-cache' },
    })
  }
  const name = pathname.slice(1)
  if (!settings.generatedDir || !/^[\w-]+(?:\.[\w-]+)*\.(?:xml|txt)$/.test(name)) return null
  try {
    const type = name.endsWith('.xml') ? 'application/xml' : 'text/plain'
    return new Response(readFileSync(path.join(settings.generatedDir, name)), {
      headers: { 'content-type': `${type}; charset=utf-8`, 'cache-control': 'no-cache' },
    })
  } catch {
    return null
  }
}

/** Compile the first page now, so the first visit does not wait for it. */
function prepareFirstPage() {
  const first = matchRoute('/')?.route ?? routes.find((route) => route.kind === 'page')
  // Its own request reports a failure, with the page it belongs to.
  if (first) loadRoute(first).catch(() => {})
}

async function removeAbandonedDirectories() {
  for (const name of await readdir(cacheRoot).catch(() => [])) {
    if (!/^\d+$/.test(name) || isRunning(Number(name))) continue
    await rm(path.join(cacheRoot, name), { recursive: true, force: true }).catch(() => {})
  }
}

function isRunning(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code === 'EPERM'
  }
}

function send(message, sent) {
  process.stdout.write(`${MESSAGE_PREFIX}${JSON.stringify(message)}\n`, sent)
}

function hash(value) {
  return createHash('sha256').update(value).digest('hex').slice(0, 16)
}

function comparablePath(file) {
  const normalized = path.resolve(file).replaceAll('\\', '/')
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

function isInside(file, directory) {
  return file.startsWith(`${directory}/`)
}

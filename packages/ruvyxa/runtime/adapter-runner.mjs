import { cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync, writeSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { prerenderRelativePath } from './serverless-handler.mjs'
import { copyRuntimeFiles, linkOrCopy } from './deployment-files.mjs'
import { loadProjectConfig } from './project-config.mjs'
import { actionFileFor, materializeRouteModules } from './route-registry.mjs'

// Declared above the top-level `await` this file runs, not beside the function
// that reads them: a `const` below a top-level await is in its temporal dead
// zone while that await is pending, so reading one from the build path threw
// `Cannot access before initialization`.
/** The key the deployment description occupies in `manifest.json`. */
const DEPLOY_MANIFEST_KEY = 'deploy'

/**
 * The pre-rendered not-found document, inside the prerender directory.
 *
 * `404.html` is the name every static host already looks for, so a static-only
 * publish gets a real not-found page without being configured to, and a
 * function build carries the same bytes.
 */
const NOT_FOUND_DOCUMENT_FILE = '404.html'

/**
 * The client build report, at the build root rather than inside `client/`.
 *
 * `client/` is public by contract, and this file is a build report: absolute
 * source paths from the build machine, the module graph of every shared chunk
 * and route, the bundler cache location, and per-route byte counts. It sat beside the lean `route-manifest.json` that exists so none of
 * that has to ship, and was published at `/__ruvyxa/client/manifest.json` by
 * every host. Named `CLIENT_BUILD_REPORT_FILE` in `crates/ruvyxa_cli/src/build.rs`,
 * which writes it.
 */
const CLIENT_BUILD_REPORT_FILE = 'client-report.json'

/** The deployment-output contract version this runtime understands. */
const DEPLOY_MANIFEST_VERSION = 1

const [projectRootArg, outputDirArg, adapterNameArg] = process.argv.slice(2)
const runnerMode = process.env.RUVYXA_ADAPTER_RUNNER_MODE ?? 'build'

if (!projectRootArg || !outputDirArg) {
  exitWithResponse(
    failure('RUV2200', 'Adapter runner requires project root and build output arguments.'),
    1,
  )
}

const projectRoot = path.resolve(projectRootArg)
const outputDir = path.resolve(outputDirArg)
const runtimeDir = path.dirname(fileURLToPath(import.meta.url))
/** The loaded `ruvyxa.config`, shared with the function materializer. */
let projectConfig
/**
 * This build's own id, shared with the registry prelude.
 *
 * Read only to namespace the shared data cache. Two deployments of two
 * applications pointed at one Redis, or two builds of the same one, otherwise
 * write `cache('user:1')` to the same place and read each other's answer — the
 * ISR document store is already namespaced this way and the data store was not,
 * which made one system disagree with itself.
 */
let projectBuildId = ''
const KNOWN_ADAPTER_NAMES = [
  'node',
  'bun',
  'deno',
  'static',
  'vercel',
  'netlify',
  'cloudflare',
  'railway',
  'render',
  'firebase',
  'aws',
]
/**
 * Runtime a target implies when an adapter does not state one.
 *
 * Targets not listed here run on Node: that is the fallback a self-hosted
 * deployment gets, and it is the only runtime guaranteed to exist.
 */
const DEFAULT_RUNTIME_BY_TARGET = { edge: 'edge', static: 'static' }

/**
 * Project paths a deploy adapter must never write.
 *
 * This used to run the other way — an allowlist of eleven hosting locations,
 * one per official adapter. Two things were wrong with it. A community adapter
 * could not emit the file its platform discovers (`fly.toml`, a `Dockerfile`,
 * `app.yaml`) at all, so every new target meant editing this file; and it read
 * as a security boundary while not being one, since an adapter is a JavaScript
 * function the project installed and named in its own config and therefore
 * already has `node:fs`.
 *
 * What the rule genuinely protects is the project's own source and manifests
 * from a build step whose job is to add deployment configuration beside them.
 * Written as that, it stays correct for adapters nobody here has seen.
 *
 * The configured `appDir` and `outDir` are added at check time rather than
 * listed, because a project may have moved either.
 */
const PROTECTED_PROJECT_ENTRIES = [
  '.git',
  'app',
  'src',
  'pages',
  'components',
  'lib',
  'plugins',
  'public',
  'node_modules',
  'package.json',
  'package-lock.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'yarn.lock',
  'bun.lock',
  'bun.lockb',
  'deno.json',
  'deno.jsonc',
  'tsconfig.json',
]

/** `ruvyxa.config.*` in every extension the config loader accepts. */
const PROJECT_CONFIG_FILE = /^ruvyxa\.config\.(?:ts|mts|js|mjs)$/

try {
  // The config is loaded even when `--adapter <name>` names the deploy target,
  // because it is also where `proxy.handler` lives and that has to be compiled
  // into the function bundle. Selecting an adapter on the command line overrides
  // `config.adapter`; it no longer skips the rest of the config.
  const config = await loadProjectConfig(projectRoot, 'adapter-runner')
  // Kept at module scope so the function materializer, several calls deep in
  // `materializeArtifacts`, can compile the project's proxy into the bundle
  // without threading the config through every artifact kind.
  projectConfig = config
  const adapter = adapterNameArg
    ? await loadNamedAdapter(projectRoot, adapterNameArg, adapterOptionsFor(config))
    : configuredAdapter(config)
  if (
    adapter !== undefined &&
    (!adapter || typeof adapter !== 'object' || typeof adapter.build !== 'function')
  ) {
    writeResponse(failure('RUV2200', 'config.adapter must provide a build(context) function.'))
    process.exitCode = 1
  } else {
    const context = {
      root: projectRoot,
      outDir: outputDir,
      buildInfo: await loadBuildInfo(outputDir),
      deployManifest: await loadDeployManifest(outputDir),
    }
    const buildId = context.deployManifest?.buildId
    projectBuildId = typeof buildId === 'string' ? buildId : ''
    const output = await adapter?.build(context)
    if (runnerMode === 'inspect') {
      writeResponse(success(adapter ? inspectAdapter(adapter, output) : null))
    } else if (runnerMode === 'build') {
      if (adapter) await assertCapabilitiesSupported(adapter, outputDir, config)
      const artifacts = adapter ? await materializeArtifacts(output, outputDir) : []
      const server = await materializeStartServer(context, artifacts)
      writeResponse({ ...success(artifacts), server })
    } else {
      writeResponse(failure('RUV2200', `Unsupported adapter runner mode: ${runnerMode}.`))
      process.exitCode = 1
    }
  }
} catch (error) {
  writeResponse(
    failure('RUV2200', error instanceof Error ? error.message : String(error), error?.stack),
  )
  process.exitCode = 1
}

async function loadBuildInfo(buildDir) {
  try {
    const value = JSON.parse(await readFile(path.join(buildDir, 'build.json'), 'utf8'))
    return value && typeof value === 'object' && !Array.isArray(value) ? value : undefined
  } catch {
    // Inspection can run before a build exists. Build metadata is additive,
    // so adapters retain their previous behavior when it is unavailable.
    return undefined
  }
}

/**
 * The build's deployment description, or `undefined`.
 *
 * Read once here and handed to every adapter, so eleven adapters do not each
 * re-derive which routes may be published as files and what cache-control their
 * URLs carry. A version this package does not understand is treated as absent
 * rather than guessed at: `parseDeployManifest` returns null, and every helper
 * that reads the manifest falls back to deriving the same answer, which is what
 * each adapter did before the manifest existed.
 *
 * Read from the `deploy` section of `manifest.json`, not from a file of its
 * own: an older build simply has no such section, which the same fallback
 * covers.
 */
async function loadDeployManifest(buildDir) {
  try {
    const source = await readFile(path.join(buildDir, 'manifest.json'), 'utf8')
    const manifest = JSON.parse(source)[DEPLOY_MANIFEST_KEY]
    // The same three checks `parseDeployManifest` makes in @ruvyxa/core, which
    // this file cannot import: the runtime ships as plain `.mjs` beside the
    // framework package and resolves no workspace specifiers. Both are replayed
    // against tests/fixtures/deploy-output-conformance.json.
    if (!manifest || typeof manifest !== 'object') return undefined
    if (manifest.framework !== 'ruvyxa') return undefined
    if (typeof manifest.version !== 'number' || manifest.version > DEPLOY_MANIFEST_VERSION) {
      return undefined
    }
    return Array.isArray(manifest.routes) ? manifest : undefined
  } catch {
    // Inspection runs before a build exists, and an older build has no
    // manifest at all.
    return undefined
  }
}

/** Return deployment capabilities without writing any adapter artifacts. */
function inspectAdapter(adapter, output) {
  if (!output || typeof output !== 'object') {
    throw new Error('RUV2200 config.adapter.build(context) must return an output object.')
  }
  const target = output.target ?? adapter.target ?? 'unknown'
  const runtime = output.runtime ?? DEFAULT_RUNTIME_BY_TARGET[target] ?? 'node'
  return {
    name: output.name ?? adapter.name ?? 'unknown',
    target,
    runtime,
    platform: output.platform ?? null,
    supports: Array.isArray(adapter.supports)
      ? adapter.supports
      : ['ssr', 'ssg', 'csr', 'isr', 'ppr', 'api'],
  }
}

/**
 * Reject routes the adapter cannot deploy, before its build hook runs.
 *
 * The capability belongs to the adapter, not to the artifact kind it happens to
 * emit. `static-site` is used both by the static adapter -- which publishes the
 * whole site and therefore cannot deploy SSR/ISR/PPR pages or API routes -- and
 * by the vercel/netlify/cloudflare adapters, which emit it for the static asset
 * layer that sits *next to* a serverless function that serves exactly those
 * routes. Enforcing the static-only constraint inside `materializeStaticSite`
 * therefore blocked every hybrid adapter from building any app with an API
 * route or an SSR page. Checking `adapter.supports` keeps the constraint with
 * the adapter that actually has it.
 *
 * An adapter that omits `supports` is treated as full-featured.
 */
async function assertCapabilitiesSupported(adapter, buildDir, config) {
  const manifestPath = path.join(buildDir, 'manifest.json')
  if (!existsSync(manifestPath)) return
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  const adapterName = adapter.name ?? 'unknown'

  // Checked for every adapter, including ones that declare no `supports` list,
  // because this is not a capability the adapter could grant. Every adapter
  // serves pages through the route modules this file generates, and those are
  // built by `nodeSsrEntrySource` — the ordinary pipeline, not the
  // server-components one. A route that opted in and is *not* pre-rendered
  // would be served as plain SSR: the document would carry no Flight payload,
  // its browser bundle would find nothing to hydrate, and the page would go out
  // as static HTML with no error anywhere. A pre-rendered one is fine — the
  // payload is already inside the file the adapter copies.
  // A server-components route is deployable: `materializeRouteModules` compiles
  // its `react-server` graph and its SSR registry into the function bundle and
  // renders through `renderServerComponents`, the same pipeline `ruvyxa start`
  // uses. What it cannot do is render on a target with no server at all — a
  // static publish has nothing left to run the Flight pass — so the refusal is
  // now about the adapter rather than about the strategy.
  if (!Array.isArray(adapter.supports)) return
  const supported = new Set(adapter.supports)

  const unsupported = (manifest.routes ?? []).filter((route) =>
    route.kind === 'api' ? !supported.has('api') : !supported.has(route.render?.strategy),
  )
  if (unsupported.length > 0) {
    const detail = unsupported
      .map((route) => `${route.path} (${route.kind === 'api' ? 'api' : route.render?.strategy})`)
      .join(', ')
    throw new Error(
      `RUV2202 adapter ${adapterName} supports ${adapter.supports.join(', ')}; ` +
        `unsupported routes: ${detail}.`,
    )
  }

  // Everything below answers "can this target run the code this project
  // actually wrote?", which nothing used to ask. A project could declare
  // server actions or a proxy handler, build cleanly
  // against any adapter, and then answer 404 on every one of them in
  // production. Deciding it here turns a silent runtime hole into a build
  // failure that names the feature and the target.
  const dynamic = supported.has('ssr') || supported.has('api')

  const flightRoutes = (manifest.routes ?? []).filter((route) => route.flight === true)
  if (flightRoutes.length > 0 && !dynamic) {
    throw new Error(
      `RUV2204 adapter ${adapterName} publishes a static site and cannot serve Flight, ` +
        `but ${flightRoutes.map((route) => route.path).join(', ')} opt in. ` +
        'Remove the flight export, or build with an adapter that runs a server.',
    )
  }

  const actionRoutes = (manifest.routes ?? []).filter(
    (route) => route.kind !== 'api' && actionFileFor(project(), route),
  )
  if (actionRoutes.length > 0 && !dynamic) {
    throw new Error(
      `RUV2204 adapter ${adapterName} publishes a static site and cannot serve server actions, ` +
        `but ${actionRoutes.map((route) => route.path).join(', ')} declare one. ` +
        'Remove the action file, or build with an adapter that runs a server.',
    )
  }

  if (typeof config?.proxy?.handler === 'function' && !dynamic) {
    throw new Error(
      `RUV2204 adapter ${adapterName} publishes a static site and cannot run ` +
        'proxy.handler from ruvyxa.config.ts. Remove the proxy, or build with an adapter ' +
        'that runs a server.',
    )
  }
}

/**
 * Return `config.adapterOptions`, validated as an options object.
 *
 * The key was declared in `RuvyxaConfig`, validated by `config-renderer.mjs`,
 * carried into `build.json` by `ruvyxa build`, and documented in the
 * configuration guide — and then read by nothing, because this file called the
 * adapter factory with no arguments at all. Every zero-config path is selected
 * by name (`--adapter`, `RUVYXA_ADAPTER`, or platform detection), so a project
 * deploying that way had no way to configure its adapter whatsoever.
 *
 * Validated here as well as in the renderer because the two see different
 * objects: the renderer validates the config it projects for the Rust host,
 * while this file compiles and imports `ruvyxa.config` itself.
 */
function adapterOptionsFor(config) {
  const options = config?.adapterOptions
  if (options === undefined) return {}
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new Error(
      `RUV2200 config.adapterOptions must be an object, got ${Array.isArray(options) ? 'array' : typeof options}.`,
    )
  }
  return options
}

/**
 * Return `config.adapter`, refusing options that would silently do nothing.
 *
 * `adapterOptions` configures an adapter this file constructs by name. When the
 * config already holds a constructed adapter, its options went to the factory
 * call that built it, and `adapterOptions` has nothing left to reach — so
 * setting both is reported rather than ignored. Ignoring it is the failure this
 * whole key had for its entire existence.
 */
function configuredAdapter(config) {
  const adapter = config?.adapter
  if (adapter !== undefined && config?.adapterOptions !== undefined) {
    throw new Error(
      'RUV2200 config.adapterOptions configures an adapter selected by name (`--adapter`, ' +
        'RUVYXA_ADAPTER, or platform detection), and config.adapter is already constructed. ' +
        'Pass the options to the factory instead — `adapter: vercel({ … })` — or drop ' +
        '`adapter` and let the deploy target select it.',
    )
  }
  return adapter
}

async function loadNamedAdapter(root, name, options) {
  // A bare short name maps onto the official and community naming
  // conventions; a scoped or slashed name is used verbatim so any published
  // adapter package works with `ruvyxa build --adapter <package>`.
  const candidates =
    name.startsWith('@') || name.includes('/')
      ? [name]
      : [`@ruvyxa/adapter-${name}`, `ruvyxa-adapter-${name}`, name]

  const requireFromProject = createRequire(path.join(root, 'package.json'))
  // Official adapters ship as dependencies of the ruvyxa package itself, so
  // built-in names work with zero install even when the project has not added
  // the adapter package. A project-installed copy still wins.
  const requireFromRuntime = createRequire(import.meta.url)

  let entry
  let resolvedPackage
  for (const candidate of candidates) {
    for (const resolve of [requireFromProject, requireFromRuntime]) {
      try {
        entry = resolve.resolve(candidate)
        resolvedPackage = candidate
        break
      } catch {
        // try the next resolution base
      }
    }
    if (entry) break
  }
  if (!entry) {
    const hint = KNOWN_ADAPTER_NAMES.includes(name)
      ? `Reinstall the ruvyxa package, or add it directly: pnpm add -D @ruvyxa/adapter-${name}`
      : `Expected one of ${KNOWN_ADAPTER_NAMES.join(', ')}, or an installed adapter package (tried: ${candidates.join(', ')}).`
    throw new Error(`RUV2203 adapter ${name} could not be resolved. ${hint}`)
  }
  const mod = await import(pathToFileURL(entry).href)
  const factory = mod.default
  if (typeof factory !== 'function') {
    throw new Error(`RUV2203 ${resolvedPackage} does not export an adapter factory.`)
  }
  // Every official factory takes one options object and defaults it to `{}`, so
  // passing one is safe for an adapter that ignores options entirely.
  return factory(options ?? {})
}

/**
 * One writer per artifact kind.
 *
 * Split out of the loop rather than hoisted for its own sake: the loop's job is
 * to validate the envelope every artifact shares — its kind, its scope, and
 * where that scope puts it — and each kind's job is different enough that the
 * combined branch count outgrew what one screen holds.
 *
 * Each writer takes the artifact and the shared state, and returns the record
 * that goes into the adapter's report.
 */
/**
 * The writer for one artifact kind, or `null` for a kind nothing here handles.
 *
 * A lookup rather than an object literal because this module does its work
 * while a `const` at this position is still in its temporal dead zone; a
 * function declaration hoists and a table of them does not have to.
 */
function artifactWriter(kind) {
  switch (kind) {
    case 'file':
      return writeFileArtifact
    case 'static-site':
      return writeStaticSiteArtifact
    case 'function':
      return writeFunctionArtifact
    case 'function-alias':
      return writeFunctionAliasArtifact
    default:
      return null
  }
}

async function writeFileArtifact(artifact, { scope, destination }) {
  if (typeof artifact.contents !== 'string') {
    throw new Error(`RUV2200 file artifact ${artifact.path} must include string contents.`)
  }
  if (scope === 'project' && artifact.skipIfExists === true && existsSync(destination)) {
    return { kind: 'file', path: artifact.path, skipped: true }
  }
  await mkdir(path.dirname(destination), { recursive: true })
  await writeFile(destination, artifact.contents, 'utf8')
  return { kind: 'file', path: artifact.path }
}

async function writeStaticSiteArtifact(artifact, { scope, destination, buildDir }) {
  // Project-scope publish directories are replaced wholesale so hashed
  // bundles from previous builds do not accumulate at the platform root.
  if (scope === 'project') await rm(destination, { recursive: true, force: true })
  await materializeStaticSite(buildDir, destination, {
    requirePrerender: artifact.optional !== true,
    excludeStrategies: Array.isArray(artifact.excludeStrategies) ? artifact.excludeStrategies : [],
  })
  return { kind: 'static-site', path: artifact.path }
}

async function writeFunctionArtifact(
  artifact,
  { scope, destination, buildDir, output, built, destinations },
) {
  if (typeof artifact.handlerSource !== 'string') {
    throw new Error(`RUV2200 function artifact ${artifact.path} must include handlerSource string.`)
  }
  // A function may name its own runtime and its own slice of the routes,
  // which is what lets one deployment answer some paths from an edge runtime
  // and the rest from Node. Both default to the output's own answer, so an
  // adapter that says nothing gets exactly what it got before. Both belong to
  // the identity: two functions differing only in which routes they carry are
  // not the same directory.
  const functionTarget = artifact.target ?? output.target
  const functionRoutes = Array.isArray(artifact.routes) ? [...artifact.routes].sort() : null
  const functionKey = [
    functionTarget ?? '',
    functionRoutes ? functionRoutes.join(',') : '*',
    artifact.handlerSource,
  ].join('\n')
  const alreadyBuilt = built.get(functionKey)
  if (alreadyBuilt) {
    await rm(destination, { recursive: true, force: true })
    await mkdir(path.dirname(destination), { recursive: true })
    await cp(alreadyBuilt, destination, { recursive: true })
  } else {
    await materializeFunction(
      buildDir,
      destination,
      artifact.handlerSource,
      functionTarget,
      functionRoutes,
    )
    built.set(functionKey, destination)
  }
  destinations.set(`${scope}:${artifact.path}`, destination)
  return { kind: 'function', path: artifact.path }
}

async function writeFunctionAliasArtifact(artifact, { scope, destination, destinations }) {
  if (typeof artifact.aliasOf !== 'string' || artifact.aliasOf.trim() === '') {
    throw new Error(
      `RUV2200 function-alias artifact ${artifact.path} must name the function it aliases.`,
    )
  }
  const source = destinations.get(`${scope}:${artifact.aliasOf}`)
  if (source === undefined) {
    throw new Error(
      `RUV2200 function-alias artifact ${artifact.path} names ${artifact.aliasOf}, which is not ` +
        `a function artifact emitted earlier in the same scope.`,
    )
  }
  await rm(destination, { recursive: true, force: true })
  await mkdir(path.dirname(destination), { recursive: true })
  // A link, not a copy: the bundle behind fifty ISR routes is one function,
  // and Vercel's Build Output API documents a `.func` directory being a
  // symlink to another for exactly this reason.
  const linked = await linkOrCopy(source, destination)
  return { kind: 'function-alias', path: artifact.path, linked }
}

/**
 * Write the server `ruvyxa start` runs, whatever the deploy target is.
 *
 * It is the one the node, bun, and deno adapters emit, so a project that
 * already deploys through the adapter for its own runtime has it.
 *
 * @returns the runtime it is for and its entry, relative to the build output,
 *   or null when there is no build to serve.
 */
async function materializeStartServer(context, artifacts) {
  if (!context.deployManifest) return null
  const runtime = process.env.RUVYXA_RUNTIME ?? 'node'
  const directory = `deploy/${runtime}/server`
  const emitted = artifacts.some(
    (artifact) => artifact.kind === 'function' && !artifact.scope && artifact.path === directory,
  )
  if (!emitted) {
    const adapter = await loadNamedAdapter(projectRoot, runtime)
    const output = await adapter.build(context)
    await rm(path.join(context.outDir, 'deploy', runtime), { recursive: true, force: true })
    await materializeArtifacts(
      { ...output, artifacts: output.artifacts.filter((artifact) => artifact.kind !== 'file') },
      context.outDir,
    )
  }
  return { runtime, entry: `${directory}/index.mjs` }
}

async function materializeArtifacts(output, buildDir) {
  if (!output || typeof output !== 'object') {
    throw new Error('RUV2200 config.adapter.build(context) must return an output object.')
  }
  if (!Array.isArray(output.artifacts)) return []

  const artifacts = []
  // An adapter may emit the same function bundle at several destinations
  // (deploy directory + platform discovery directory). Compiling the route
  // registry is the expensive step, so identical handler sources are built
  // once and copied afterwards.
  const built = new Map()
  // Where each `function` artifact landed, keyed by scope and declared path, so
  // a `function-alias` can point at one rather than build a second copy.
  const destinations = new Map()
  for (const artifact of output.artifacts) {
    if (!artifact || typeof artifact !== 'object') {
      throw new Error('RUV2200 adapter artifact must be an object.')
    }
    const scope = artifact.scope ?? 'build'
    if (scope !== 'build' && scope !== 'project') {
      throw new Error(`RUV2200 unsupported adapter artifact scope: ${String(artifact.scope)}.`)
    }
    const write = artifactWriter(artifact.kind)
    if (write === null) {
      throw new Error(`RUV2200 unsupported adapter artifact kind: ${String(artifact.kind)}.`)
    }
    const destination =
      scope === 'project'
        ? projectArtifactDestination(artifact.path)
        : artifactDestination(buildDir, artifact.path)
    const record = await write(artifact, {
      scope,
      destination,
      buildDir,
      output,
      built,
      destinations,
    })
    // The scope is reported only when it is not the default, which is the shape
    // every consumer of this report already reads.
    artifacts.push(scope === 'project' ? { ...record, scope } : record)
  }
  return artifacts
}

function projectArtifactDestination(artifactPath) {
  if (typeof artifactPath !== 'string' || artifactPath.trim() === '') {
    throw new Error('RUV2200 adapter artifact path must be a non-empty relative path.')
  }
  const destination = path.resolve(projectRoot, artifactPath)
  if (destination === projectRoot || !destination.startsWith(projectRoot + path.sep)) {
    throw new Error(`RUV2200 adapter artifact path escapes the project root: ${artifactPath}.`)
  }
  const relative = path.relative(projectRoot, destination).split(path.sep).join('/')
  const protectedBy = protectedProjectEntry(relative)
  if (protectedBy !== null) {
    throw new Error(
      `RUV2200 project-scope adapter artifact would overwrite project source: ${artifactPath} ` +
        `(protected: ${protectedBy}). A deploy adapter writes platform configuration beside the ` +
        'project, never over it.',
    )
  }
  return destination
}

/**
 * The protected entry `relative` falls under, or null when it is free to write.
 *
 * Matches whole path segments only: `apple.json` is not inside `app`, and a
 * prefix test would have said it was.
 */
function protectedProjectEntry(relative) {
  const owned = [
    ...PROTECTED_PROJECT_ENTRIES,
    projectConfig?.appDir ?? 'app',
    projectConfig?.outDir ?? '.ruvyxa',
  ]
  for (const entry of owned) {
    const normalized = String(entry).replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '')
    if (normalized === '' || normalized === '.') continue
    if (relative === normalized || relative.startsWith(normalized + '/')) return normalized
  }
  const [first] = relative.split('/')
  return PROJECT_CONFIG_FILE.test(first) ? first : null
}

function artifactDestination(buildDir, artifactPath) {
  if (typeof artifactPath !== 'string' || artifactPath.trim() === '') {
    throw new Error('RUV2200 adapter artifact path must be a non-empty relative path.')
  }
  const destination = path.resolve(buildDir, artifactPath)
  if (destination === buildDir || !destination.startsWith(buildDir + path.sep)) {
    throw new Error(`RUV2200 adapter artifact path escapes the build output: ${artifactPath}.`)
  }
  const topLevel = path.relative(buildDir, destination).split(path.sep)[0]
  if (
    [
      'assets',
      'build.json',
      'cache',
      'client',
      CLIENT_BUILD_REPORT_FILE,
      'manifest.json',
      'prerender',
      'server',
    ].includes(topLevel)
  ) {
    throw new Error(
      `RUV2200 adapter artifact path overlaps protected build output: ${artifactPath}. Use a directory such as deploy/<platform> or static.`,
    )
  }
  return destination
}

/** What the route registry needs to know about this project. */
function project() {
  return {
    root: projectRoot,
    config: projectConfig,
    buildId: projectBuildId,
    // Every bundle in a deployment states the build it is, rather than reading
    // one off whatever started the process.
    nodeEnv: 'production',
  }
}

async function materializeFunction(buildDir, destination, handlerSource, target, routeIds = null) {
  const manifestPath = path.join(buildDir, 'manifest.json')
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))

  // A function that serves only part of the application carries only that part.
  // The registry it compiles and the manifest it routes with are narrowed in
  // one place, so the two can never disagree about which routes it owns — a
  // function whose manifest claims a route its registry has no entry for
  // answers that path with a lookup failure at request time and nothing at
  // build time. An unfiltered function, which is every adapter that says
  // nothing, keeps the whole manifest.
  if (Array.isArray(routeIds)) {
    const wanted = new Set(routeIds)
    const all = Array.isArray(manifest.routes) ? manifest.routes : []
    const kept = all.filter((route) => wanted.has(route?.id))
    if (kept.length !== wanted.size) {
      const missing = [...wanted].filter((id) => !kept.some((route) => route?.id === id))
      throw new Error(
        `RUV2200 function ${path.basename(destination)} asked for route ids the manifest ` +
          `does not have: ${missing.join(', ')}.`,
      )
    }
    manifest.routes = kept
  }

  // A function artifact is a complete deployment unit. Replacing it prevents
  // removed or renamed route bundles from surviving incremental builds.
  await rm(destination, { recursive: true, force: true })
  await mkdir(destination, { recursive: true })

  // Write the platform-specific handler entry point
  await writeFile(path.join(destination, 'index.mjs'), handlerSource, 'utf8')

  await copyRuntimeFiles(handlerSource, runtimeDir, destination)

  // Compile every route into executable JavaScript and expose it through a
  // static import registry. Static imports let edge bundlers discover all
  // modules; compiling here avoids shipping raw TS/TSX and removes the
  // manifest path ambiguity that previously produced server/app/app/....
  await materializeRouteModules(project(), manifest, destination, target, {
    clientAssets: await loadClientAssets(buildDir),
    styleHead: await styleHeadTag(buildDir),
    headDefaults: await documentHeadDefaults(buildDir),
  })

  // Copy pre-rendered pages for ISR/SSG fallback
  const prerenderDir = path.join(buildDir, 'prerender')
  if (existsSync(prerenderDir)) {
    await cp(prerenderDir, path.join(destination, 'prerender'), { recursive: true })
  }

  // The document an unmatched URL is answered with.
  //
  // `ruvyxa build` pre-renders the project's own `app/not-found.tsx` into
  // `prerender/404.html`; carried inline in the manifest rather than read from
  // disk at request time because an edge runtime has no filesystem, and because
  // a platform bundler that rewrites this directory into one file would not
  // find a `readFileSync` of a sibling. Without it a deployed application
  // answered every unmatched URL with the bare string `Not Found`, while the
  // same code under `ruvyxa dev` rendered the project's page.
  const notFoundDocument = path.join(prerenderDir, NOT_FOUND_DOCUMENT_FILE)
  if (existsSync(notFoundDocument)) {
    manifest.notFoundDocument = await readFile(notFoundDocument, 'utf8')
  }

  await writeRuntimeManifest(destination, manifest)
}

/**
 * Write the route manifest a deployed function routes with.
 *
 * The only place this repository writes a manifest into a runtime directory, so
 * that what a runtime copy must *not* contain is decided once rather than
 * remembered at each writer. Today that is the `deploy` section: how to serve a
 * build is a build-time question the adapter has already answered, the running
 * function has no use for it, and on an edge runtime the whole registry is
 * inlined into a single worker. A second writer that forgot would ship it, and
 * nothing about the result would look wrong.
 *
 * Two files, one content. The `.mjs` copy is what handlers import: a platform
 * bundler (Netlify's zip-it-and-ship-it, Vercel's NFT tracer, wrangler) rewrites
 * the function into a single file and only carries along what it can resolve
 * statically, so a sibling `manifest.json` read through
 * `readFileSync(import.meta.dirname)` is invisible to it and disappears from
 * the deployed bundle — which crashed Netlify with
 * `ENOENT /var/task/manifest.json`. A static import is part of the module graph
 * on every platform. `manifest.json` is still written for inspection and for
 * hosts that ship the directory verbatim.
 */
async function writeRuntimeManifest(destination, manifest) {
  const { [DEPLOY_MANIFEST_KEY]: _buildTimeOnly, ...runtime } = manifest
  await writeFile(path.join(destination, 'manifest.json'), JSON.stringify(runtime, null, 2), 'utf8')
  await writeFile(
    path.join(destination, 'manifest.mjs'),
    `export default ${JSON.stringify(runtime)}\n`,
    'utf8',
  )
}

/**
 * Per-route browser assets, read from the client manifest the build wrote.
 *
 * The same file `load_prerender_client_assets` reads on the Rust side, and the
 * same four fields. Baked into the generated registry as literals rather than
 * shipped and read at request time: they are fixed once the build has run, and
 * a deployed function that had to load a manifest would need it copied into
 * every function directory.
 *
 * An unreadable or absent manifest yields an empty map, which leaves every
 * route without a client script — the behaviour every deployed build had until
 * this existed, so a build that somehow produced no manifest degrades to it
 * rather than failing.
 */
/**
 * The stylesheet link a deployed document carries, or an empty string.
 *
 * `ruvyxa build` writes the project's compiled CSS as a content-addressed asset
 * and records it in the client route manifest; the adapter copies the whole
 * client directory, so the file is already beside the function. Before this
 * existed a request-time render on a deployed build had no stylesheet at all —
 * the pre-rendered pages carried theirs inline and every other route was
 * unstyled.
 */
async function styleHeadTag(buildDir) {
  try {
    const manifest = JSON.parse(
      await readFile(path.join(buildDir, 'client', 'route-manifest.json'), 'utf8'),
    )
    const href = Array.isArray(manifest?.styles) ? manifest.styles[0] : null
    if (typeof href !== 'string' || href === '') return ''
    return `<link rel="stylesheet" href="${href.replaceAll('"', '&quot;')}">`
  } catch {
    return ''
  }
}

/**
 * The head fragments a request-time render on a deployed build has to add.
 *
 * The build resolved the icon link from what it published and recorded it in
 * the deploy manifest, because a deployed function has no `public/` directory
 * to stat. Read from the same `manifest.json` every adapter already reads
 * rather than recomputed here, so `public_asset_links` stays the only
 * implementation of the rule.
 *
 * An older build has no such section, and the empty value is exactly what
 * this path did before it existed.
 */
async function documentHeadDefaults(buildDir) {
  try {
    const manifest = JSON.parse(await readFile(path.join(buildDir, 'manifest.json'), 'utf8'))
    const head = manifest?.[DEPLOY_MANIFEST_KEY]?.documentHead
    return {
      assetLinks: typeof head?.assetLinks === 'string' ? head.assetLinks : '',
    }
  } catch {
    return { assetLinks: '' }
  }
}

/**
 * Each route's browser assets, read from the client build report.
 *
 * The report lives at the build root as `client-report.json`, not inside
 * `client/`. That directory is public by contract — the whole of it is copied
 * to the CDN by `materializeStaticSite` below, and the native server maps every
 * flat `/__ruvyxa/client/<name>` request into it — while this file carries the
 * build machine's absolute source paths, the module graph of every chunk and
 * route, the bundler cache location, and per-route byte counts. It is read
 * here, frozen into the emitted registry, and never shipped.
 *
 * A missing report is an empty map, and only a missing one: a `--server-only`
 * artifact and a project whose routes ship no browser bundle both legitimately
 * leave none. Every other failure throws, because an empty map makes the
 * registry emit markup and nothing else — no bootstrap block, no module
 * preloads, no `<script type="module">` — so a deployment built from a damaged
 * report renders every page correctly and hydrates none of them, on a build
 * that reported success. `load_prerender_client_assets` in
 * `crates/ruvyxa_cli/src/prerender.rs` is the same rule for the pre-rendered
 * half of the same build.
 */
async function loadClientAssets(buildDir) {
  const reportPath = path.join(buildDir, CLIENT_BUILD_REPORT_FILE)
  let manifest
  try {
    manifest = JSON.parse(await readFile(reportPath, 'utf8'))
  } catch (error) {
    if (error?.code === 'ENOENT') return new Map()
    throw new Error(
      `${reportPath} is present but is not a readable client build report (${error?.message ?? error}); delete it and rebuild rather than emitting a registry with no client script.`,
    )
  }
  if (!Array.isArray(manifest?.routes)) {
    throw new Error(
      `${reportPath} is present but names no routes table; delete it and rebuild rather than emitting a registry with no client script.`,
    )
  }
  const assets = new Map()
  for (const route of manifest.routes) {
    if (typeof route?.path !== 'string' || typeof route?.src !== 'string') continue
    assets.set(route.path, {
      src: route.src,
      preloads: (Array.isArray(route.sharedChunks) ? route.sharedChunks : [])
        .map((chunk) => chunk?.src)
        .filter((src) => typeof src === 'string'),
      hydration: typeof route.hydration === 'string' ? route.hydration : 'load',
      hydrationLoader: typeof route.hydrationLoader === 'string' ? route.hydrationLoader : null,
    })
  }
  return assets
}

// Copies the pre-rendered pages and client assets into a publish directory.
// Which routes are allowed to exist at all is decided by `adapter.supports`
// before the build hook runs (see `assertCapabilitiesSupported`); a hybrid adapter
// legitimately emits this artifact for the static layer of an app that also has
// SSR pages and API routes served by its function artifact.
async function materializeStaticSite(
  buildDir,
  destination,
  { requirePrerender = true, excludeStrategies = [] } = {},
) {
  const prerenderDir = path.join(buildDir, 'prerender')
  if (requirePrerender && !existsSync(prerenderDir)) {
    throw new Error('RUV2202 static adapter output requires generated prerendered pages.')
  }

  await mkdir(destination, { recursive: true })
  // Match the production server's public URLs: `assets/foo.png` is served as
  // `/foo.png`, while hashed client bundles live under `/__ruvyxa/client/`.
  // Prerendered routes are copied last so a page wins an exact URL collision
  // in the same way routing wins before public-file fallback at runtime.
  // `.ruvyxa-images.json` is build telemetry (source paths, byte counts) that
  // the optimizer drops beside the images. It answers no request and must not
  // become a public URL on the deployed site.
  await copyDirectoryContents(
    path.join(buildDir, 'assets'),
    destination,
    new Set(['.ruvyxa-images.json']),
  )
  await copyDirectoryContents(
    path.join(buildDir, 'client'),
    path.join(destination, '__ruvyxa', 'client'),
  )
  await copyDirectoryContents(
    prerenderDir,
    destination,
    new Set(['manifest.json']),
    await dynamicPrerenderFiles(prerenderDir, excludeStrategies),
  )
}

/**
 * Relative HTML paths whose route is served by the function, not the CDN.
 *
 * `prerender/manifest.json` records the concrete path and strategy of every
 * page written at build time, including the expansions of dynamic routes, so
 * an ISR page can be held back from the publish directory without the adapter
 * having to know which parameter values existed.
 */
async function dynamicPrerenderFiles(prerenderDir, strategies) {
  if (strategies.length === 0) return new Set()
  const manifestPath = path.join(prerenderDir, 'manifest.json')
  if (!existsSync(manifestPath)) return new Set()

  const excluded = new Set()
  try {
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
    for (const route of manifest.routes ?? []) {
      if (!strategies.includes(route?.strategy)) continue
      const relative = prerenderRelativePath(route?.path)
      if (relative !== null) excluded.add(relative)
    }
  } catch {
    // A malformed prerender manifest must not drop the publish directory;
    // publishing every page is the previous, safe behavior.
    return new Set()
  }
  return excluded
}

async function copyDirectoryContents(
  source,
  destination,
  excluded = new Set(),
  excludedPaths = new Set(),
) {
  if (!existsSync(source)) return
  await mkdir(destination, { recursive: true })
  const filter =
    excludedPaths.size === 0
      ? undefined
      : (from) => !excludedPaths.has(path.relative(source, from).split(path.sep).join('/'))
  for (const entry of await readdir(source, { withFileTypes: true })) {
    if (excluded.has(entry.name)) continue
    await cp(path.join(source, entry.name), path.join(destination, entry.name), {
      recursive: true,
      ...(filter === undefined ? {} : { filter }),
    })
  }
}

function success(result) {
  return { ok: true, result }
}

function failure(code, message, stack) {
  return { ok: false, code, message, stack }
}

function writeResponse(response) {
  process.stdout.write(JSON.stringify(response))
}

/**
 * Write a final response and leave, without racing the write against the exit.
 *
 * Stdout here is a pipe read by the Rust host, and a write to a pipe is
 * asynchronous: `process.exit()` tears the process down without draining one
 * that has not flushed, so `writeResponse()` followed by `process.exit(1)`
 * could drop the very diagnostic that explains why the run failed, leaving the
 * host to report unparsable output instead. Writing straight to fd 1 removes
 * the race rather than narrowing it. Every other exit path sets
 * `process.exitCode` and returns, which lets Node drain stdout on its own.
 */
function exitWithResponse(response, code) {
  writeAllSync(1, JSON.stringify(response))
  process.exit(code)
}

/**
 * Write every byte, however many `write(2)` calls that takes.
 *
 * `writeSync` is one `write(2)`, and Node leaves a stdout pipe non-blocking on
 * macOS and Linux: once the pipe buffer is full the call returns a *short
 * count* rather than blocking until the reader drains it. The bytes past that
 * count are never written, and the `process.exit()` above means there is no
 * second chance, so a response larger than one pipe buffer arrives at the Rust
 * host cut mid-JSON and is reported as unparsable output from a run that
 * succeeded. `css-runner.mjs` hit exactly that with a Tailwind stylesheet.
 *
 * The buffer is 64 KiB on Linux and 16 KiB on macOS; Windows writes pipes
 * blocking, so only the first two can lose a tail. See the stdio-protocol rule
 * in `AGENTS.md`.
 */
function writeAllSync(fd, text) {
  const buffer = Buffer.from(text, 'utf8')
  let written = 0
  while (written < buffer.length) {
    try {
      written += writeSync(fd, buffer, written, buffer.length - written)
    } catch (error) {
      // A pipe with no room at all answers `EAGAIN` instead of a short count.
      // The reader has not gone away, it has not caught up — so retry rather
      // than lose the tail. Any other error is real and must not be swallowed.
      if (error.code !== 'EAGAIN') throw error
    }
  }
}

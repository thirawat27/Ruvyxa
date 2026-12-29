/**
 * The module every server of a Ruvyxa application loads its routes from.
 *
 * Each route is compiled from the project's source into one registry that
 * exports what `createHandler` asks for. A build writes one for the whole
 * application; `ruvyxa dev` writes one per route, the first time it is asked.
 */

import { cp, mkdir, readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import path from 'node:path'

import {
  compileBundleWithMetadata,
  collectLayouts,
  collectSlots,
  collectSpecials,
  collectTemplates,
  runtimeAliases,
  serverPlatform,
  INSTRUMENTATION_FILES,
  toImportPath,
} from './compiler.mjs'
import {
  documentAssetsPrelude,
  documentStreamPrelude,
  metaSourceImports,
  routeBoundaryPrelude,
  routeContextPrelude,
  routeMetaPrelude,
  routeTreeFunction,
  rscActionEntrySource,
  rscServerEntrySource,
  wrapperEntryParts,
} from './entry-templates.mjs'
import {
  RSC_RENDERER_SPECIFIER,
  RSC_SSR_PACKAGE,
  clientRegistrySource,
  mergeServerReferences,
} from './client-references.mjs'
import { actionReferenceId } from './action-runtime.mjs'
import { findConfig } from './project-config.mjs'

const runtimeDir = import.meta.dirname

/** What a development registry shares with every other one in the process. */
const RENDERER_PACKAGES = ['react', 'react/jsx-runtime', 'react-dom/server', 'node:stream']

/**
 * @typedef {Object} RegistryProject
 * @property {string} root - The project's directory.
 * @property {Record<string, any>} [config] - Its compiled `ruvyxa.config`.
 * @property {string} buildId - Prefix for keys in a shared data cache.
 * @property {string} [nodeEnv] - The `NODE_ENV` compiled into every bundle.
 * @property {string} [cacheDir] - Where intermediate bundles go.
 * @property {boolean} [development]
 *   A registry `ruvyxa dev` will replace while it runs: packages stay outside
 *   it, and the head is read when a page renders instead of being compiled in.
 * @property {boolean} [routesOnly]
 *   Leave out what runs once per application: the proxy, instrumentation, and
 *   the cache handler.
 */

/**
 * The `action.ts` beside a page route, or `null`.
 *
 * `.ts` is looked for before `.js`.
 */
export function actionFileFor(project, route) {
  if (!route || typeof route.file !== 'string' || route.file.trim() === '') return null
  let routeFile
  try {
    routeFile = resolveProjectRouteFile(project, route.file, route.id)
  } catch {
    return null
  }
  const directory = path.dirname(routeFile)
  for (const name of ['action.ts', 'action.js']) {
    const candidate = path.join(directory, name)
    if (existsSync(candidate)) return candidate
  }
  return null
}

/**
 * Build the two `react-server` artifacts one server-components route needs.
 *
 * A server-components render is two passes over two module graphs that never
 * share a React instance, and both graphs are compiled — the server one with
 * the `react-server` export condition so React's server build is linked into
 * it, the registry with the ordinary React left external so the SSR pass
 * renders client components with the instance `react-dom/server` is using.
 * `worker-pool.mjs` builds the same two for `ruvyxa dev` and `ruvyxa start`;
 * this builds them once, at build time, for a deployed function.
 *
 * Not shared with that host's builders because what differs is the *caching*:
 * the worker keys them in an LRU with build locks because it rebuilds on every
 * edit, and a build runs once. What must not differ is the compile options and
 * the reference base, so both read `rscReferenceBase` and the entry sources
 * from the modules that own them.
 *
 * Returned as absolute paths. The registry compile inlines both, because a
 * deployed function directory resolves no sibling specifiers.
 */
async function buildServerComponentBundles(project, route, pageFile, index) {
  const appDir = projectAppDir(project)
  const cacheDir = project.cacheDir ?? path.join(project.root, '.ruvyxa', 'cache', 'rsc-deploy')
  await mkdir(cacheDir, { recursive: true })

  // The one position the project's own tree and a staged copy share, so a
  // reference id names the same module in the browser bundle the Rust client
  // build emitted and in the payload this bundle will produce.
  const referenceBase = path.dirname(path.resolve(appDir))
  const routeDir = path.dirname(pageFile)
  const layouts = collectLayouts(appDir, routeDir)
  const templates = collectTemplates(appDir, routeDir)
  const slots = collectSlots(appDir, routeDir)
  const specials = collectSpecials(appDir, routeDir)
  const routePath = route.path ?? '/'

  const imports = [`import Page from ${JSON.stringify(toImportPath(pageFile))}`]
  const {
    imports: wrapperImports,
    layoutNames,
    levels,
  } = wrapperEntryParts(layouts, templates, slots)
  imports.push(...wrapperImports)
  if (specials.loading) {
    imports.push(`import RouteLoading from ${JSON.stringify(toImportPath(specials.loading))}`)
  }
  if (specials.notFound) {
    imports.push(`import RouteNotFound from ${JSON.stringify(toImportPath(specials.notFound))}`)
  }
  const { imports: metaImports, metaNames } = metaSourceImports(
    [...layouts, pageFile].map(toImportPath),
  )
  imports.push(...metaImports)

  const serverFile = path.join(cacheDir, `server.${index}.mjs`)
  const server = await compileBundleWithMetadata({
    projectRoot: project.root,
    entrySource: rscServerEntrySource({
      imports,
      pageName: 'Page',
      layoutNames,
      levels,
      routePath,
      loadingName: specials.loading ? 'RouteLoading' : null,
      notFoundName: specials.notFound ? 'RouteNotFound' : null,
      metaNames,
    }),
    sourcefile: 'ruvyxa:rsc-server.tsx',
    outfile: serverFile,
    platform: serverPlatform(),
    bundleTarget: 'react-server',
    clientReferenceBase: referenceBase,
    // The one graph in this framework that carries its dependencies. Left
    // external, `react` would resolve through the host's resolver, which has no
    // way to know this module wants the `react-server` build.
    bundlePackages: true,
    nodeEnv: project.nodeEnv,
    aliases: runtimeAliases(runtimeDir),
  })

  const { imports: registryImports, statements } = clientRegistrySource(server.clientReferences)
  const registryFile = path.join(cacheDir, `registry.${index}.mjs`)
  const registry = await compileBundleWithMetadata({
    projectRoot: project.root,
    entrySource: `${registryImports.join('\n')}\n${statements.join('\n')}\n`,
    sourcefile: 'ruvyxa:rsc-registry.tsx',
    outfile: registryFile,
    platform: serverPlatform(),
    // Client modules are lifted out of their packages and inlined here, so a
    // bare specifier left behind would resolve from this directory instead of
    // from the package that wrote it.
    bundlePackages: true,
    // React and the DOM renderer stay external so these components share the
    // instance `react-dom/server` renders them with. Bundling either would put
    // two copies in one render and every hook would throw.
    external: ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client', 'react-dom/server'],
    // This bundle is the *client* side of the boundary that happens to run on a
    // server, so a `'use server'` module it reaches becomes a reference here
    // exactly as it does in the browser — which is what makes a
    // `<form action={fn}>` render the same hidden fields in both.
    serverReferenceClient: RSC_SSR_PACKAGE,
    clientReferenceBase: referenceBase,
    aliases: runtimeAliases(runtimeDir),
    // This bundle is linked *into* the route registry, because that is the only
    // way it can share the React instance `react-dom/server` renders with —
    // left as a sibling file it would resolve its own copy and every hook threw
    // `Cannot read properties of null (reading 'useRef')`. Two bundles that
    // both number their modules `__m0` upward cannot share a scope, so this one
    // is numbered differently.
    identifierPrefix: `__rsc${index}_`,
    // Pinned here too, even though this bundle is linked into one that already
    // pins it. The outer pin is a *runtime* assignment to `globalThis.process`,
    // and on an edge target there is no `process` to assign to — the literal
    // compiled into each module wrapper is the only `NODE_ENV` its code will
    // ever read. Reasoning that the outer bundle covered this left every
    // Cloudflare worker's SSR pass running the client modules it inlines under
    // `NODE_ENV: "development"`, which is where a component library's dev-only
    // branches live. The duplicated statement in the combined output is
    // idempotent.
    nodeEnv: project.nodeEnv,
  })

  // Every `'use server'` module either graph can reach. Both lists are needed:
  // an actions file the page imports is in the `react-server` graph and nowhere
  // else, and one imported only by a `'use client'` component is in the
  // registry's graph and nowhere else, because a reference's own imports are
  // never walked by the server graph.
  const serverReferences = mergeServerReferences(server.serverReferences, registry.serverReferences)
  let actionFile = null
  let action = null
  if (serverReferences.length > 0) {
    actionFile = path.join(cacheDir, `action.${index}.mjs`)
    action = await compileBundleWithMetadata({
      projectRoot: project.root,
      entrySource: rscActionEntrySource({ references: serverReferences }),
      sourcefile: 'ruvyxa:rsc-action.tsx',
      outfile: actionFile,
      platform: serverPlatform(),
      // The functions run in the realm the page rendered in, so this bundle
      // carries the `react-server` build for the same reason the render entry
      // does: a function that returns an element tree must produce one the
      // page's own React can serialise.
      bundleTarget: 'react-server',
      clientReferenceBase: referenceBase,
      bundlePackages: true,
      nodeEnv: project.nodeEnv,
      aliases: runtimeAliases(runtimeDir),
    })
  }

  // A runtime imports a file name once. A development server compiles the same
  // route again, so there each version of a sibling needs a name of its own.
  const name = (bundle) => (project.development ? bundle.contentHash : index)

  return {
    serverFile,
    registryFile,
    actionFile,
    // The server bundle stays a sibling: it carries its own React — the
    // `react-server` build, which must *not* be the renderer's instance — so it
    // has nothing to share and no reason to be re-linked.
    serverSpecifier: `./rsc/server.${name(server)}.mjs`,
    // Same reasoning, and it is loaded only when a call arrives, so it is
    // imported lazily rather than at module scope.
    actionSpecifier: action ? `./rsc/action.${name(action)}.mjs` : null,
    inputs: [server, registry, action].flatMap((bundle) => bundle?.inputs ?? []),
    references: server.clientReferences,
  }
}

/** The project's app directory, honouring a configured `appDir`. */
function projectAppDir(project) {
  const configured = project.config?.appDir
  return path.resolve(
    project.root,
    typeof configured === 'string' && configured ? configured : 'app',
  )
}

/**
 * Compile `manifest.routes` into `<destination>/route-modules.mjs`.
 *
 * @param {RegistryProject} project
 * @returns the content hash of what was written, and the source files, relative
 *   to the project, it was compiled from.
 */
export async function materializeRouteModules(
  project,
  manifest,
  destination,
  target,
  { clientAssets, styleHead, headDefaults },
) {
  const routes = Array.isArray(manifest.routes) ? manifest.routes : []
  const imports = []
  const definitions = []
  const records = []
  const seenIds = new Set()
  const hasPages = routes.some((route) => route?.kind !== 'api')
  if (hasPages) {
    const renderer = target === 'edge' ? 'react-dom/server.browser' : 'react-dom/server'
    imports.push('import React from "react"')
    imports.push(`import * as ReactDomServer from ${JSON.stringify(renderer)}`)
    if (routes.some((route) => route?.flight === true && route?.cache === true)) {
      imports.push('import { cache as __ruvyxaCache } from "@ruvyxa/core/server"')
      definitions.push(flightCachePrelude())
    }
    // One binding for the whole registry: every route definition below shares
    // it, and a second `const`/`class` in the same module would not parse. The
    // boundary class is emitted unconditionally on the server registry (its
    // cost is a few unused lines when no route declares error/not-found, and
    // this keeps a single definition site instead of a per-route guard).
    definitions.push(routeContextPrelude())
    definitions.push(routeBoundaryPrelude())
    definitions.push(routeMetaPrelude())
    // The document writers a deployed render needs. Nothing else in the
    // deployment has them: `client_hydration_script` and
    // `inject_prerender_client_assets` are both Rust, and this registry is the
    // renderer once the build is over.
    definitions.push(documentAssetsPrelude(styleHead, headDefaults))
    // The shared streaming-render policy: a suspended child that rejects
    // must not take the whole document down, which is what every other
    // Ruvyxa host already did.
    definitions.push(documentStreamPrelude())
    // Imported only when a route needs it, so an app with no server-components
    // route ships neither the renderer nor the second React it links.
    if (routes.some((route) => route?.render?.serverComponents === true)) {
      imports.push(
        `import { callRouteServerFunction as __ruvyxaCallServerFunction, renderServerComponents as __ruvyxaRenderServerComponents, renderServerComponentsStream as __ruvyxaRenderServerComponentsStream, runRouteFormAction as __ruvyxaRunFormAction } from ${JSON.stringify(RSC_RENDERER_SPECIFIER)}`,
      )
    }
  }

  // Server actions live in `action.ts` beside the page they belong to and are
  // absent from the route manifest, so they are discovered here the same way
  // the native server resolves them at request time. Without this the compiled
  // registry had no way to reach them and `POST /__ruvyxa/action` could only
  // ever 404 in a deployed build.
  const actionRecords = []

  /** Pre-linked server-components artifacts to copy beside the registry. */
  const serverComponentBundles = []

  for (const [index, route] of routes.entries()) {
    if (!route || typeof route !== 'object' || typeof route.id !== 'string') {
      throw new Error(`RUV2200 manifest route at index ${index} must have a string id.`)
    }
    if (seenIds.has(route.id)) {
      throw new Error(`RUV2200 manifest contains duplicate route id: ${route.id}.`)
    }
    seenIds.add(route.id)

    const routeFile = resolveProjectRouteFile(project, route.file, route.id)
    if (route.kind === 'api') {
      const alias = `ApiRoute${index}`
      imports.push(`import * as ${alias} from ${JSON.stringify(toImportPath(routeFile))}`)
      records.push(`  ${JSON.stringify(route.id)}: ${alias}`)
      continue
    }

    const serverComponents =
      route.render?.serverComponents === true
        ? await buildServerComponentBundles(project, route, routeFile, index)
        : null
    if (serverComponents) serverComponentBundles.push(serverComponents)

    const page = pageRouteDefinition(
      project,
      routeFile,
      index,
      route.path ?? '/',
      route.cache === true,
      {
        // Null for a route that ships no bundle (`export const hydrate = false`)
        // and for one the client build skipped: the render then adds no script,
        // which is what those routes want.
        clientAssets: clientAssets.get(route.path ?? '/') ?? null,
        serverComponents,
      },
    )
    imports.push(...page.imports)
    definitions.push(page.definition)
    records.push(
      `  ${JSON.stringify(route.id)}: { render: ${page.renderName}, flight: ${page.flightName}` +
        // Present only on a server-components route; the handler reads its
        // absence as "this route has no payload to give".
        `${page.payloadName ? `, rscPayload: ${page.payloadName}` : ''}` +
        // Present only when that route also declares server functions, which
        // is what tells the handler a `POST` to `/__ruvyxa/rsc` can be answered
        // rather than refused.
        `${page.actionName ? `, rscAction: ${page.actionName}` : ''} }`,
    )

    const actionFile = actionFileFor(project, route)
    if (actionFile) {
      route.actionReferenceId = actionReferenceId(route.id, await readFile(actionFile, 'utf8'))
      const alias = `ActionModule${index}`
      imports.push(`import * as ${alias} from ${JSON.stringify(toImportPath(actionFile))}`)
      actionRecords.push(`  ${JSON.stringify(route.id)}: ${alias}`)
    }
  }

  const proxy = project.routesOnly ? { imports: [], definition: '' } : proxySource(project)
  const applicationSetup = project.routesOnly
    ? 'const __ruvyxaInstrumentationReady = Promise.resolve()'
    : `${instrumentationPrelude(project)}\n${documentCacheHandlerPrelude(project)}`
  const buildSource = (proxyPart) => `${[...imports, ...proxyPart.imports].join('\n')}

${applicationSetup}
${definitions.join('\n\n')}

const routeModules = Object.freeze({
${records.join(',\n')}
})

const actionModules = Object.freeze({
${actionRecords.join(',\n')}
})

export async function loadRouteModule(routeId) {
  await __ruvyxaInstrumentationReady
  const routeModule = routeModules[routeId]
  if (!routeModule) throw new Error(\`Route \${routeId} is not present in the compiled registry\`)
  return routeModule
}

/**
 * The action module beside a page route, or null when it declares none.
 *
 * Null rather than a throw: the handler turns it into "no action file for this
 * route", which is the same answer the native server gives.
 */
export async function loadActionModule(routeId) {
  await __ruvyxaInstrumentationReady
  return actionModules[routeId] ?? null
}

${proxyPart.definition}
`
  const outfile = path.join(destination, 'route-modules.mjs')
  // Every pre-linked server-components artifact, copied beside the registry and
  // named external so the compile emits the import rather than inlining it.
  const rscExternals = []
  for (const bundle of serverComponentBundles) {
    for (const [specifier, source] of [
      [bundle.serverSpecifier, bundle.serverFile],
      [bundle.actionSpecifier, bundle.actionFile],
    ]) {
      if (!specifier) continue
      const destinationFile = path.join(destination, ...specifier.slice('./'.length).split('/'))
      await mkdir(path.dirname(destinationFile), { recursive: true })
      await cp(source, destinationFile)
      rscExternals.push(specifier)
    }
  }
  const registry = await compileRegistry(project, buildSource(proxy), outfile, target, rscExternals)

  // An edge runtime has no Node built-ins. Compiling `proxy.handler` into the
  // bundle brings `ruvyxa.config` and everything it imports with it, so a
  // config that reaches `node:fs` would make a Worker throw on module load and
  // answer nothing — worse than any 404. Prove the config is the cause by
  // rebuilding without it before blaming it, then refuse the build rather than
  // emitting the artifact.
  if (target === 'edge' && proxy.imports.length > 0) {
    const builtins = nodeBuiltinImports(await readFile(outfile, 'utf8'))
    if (builtins.length > 0) {
      const withoutProxy = { imports: [], definition: inertProxy() }
      await compileRegistry(project, buildSource(withoutProxy), outfile, target, rscExternals)
      if (nodeBuiltinImports(await readFile(outfile, 'utf8')).length === 0) {
        throw new Error(
          `RUV2206 ruvyxa.config.ts reaches ${builtins.join(', ')}, which an edge runtime ` +
            'does not provide, so proxy.handler cannot be compiled into this function. ' +
            'Build for a Node or Bun target, or keep the config free of Node built-ins.',
        )
      }
      // The routes themselves reach a Node built-in. That is the pre-existing
      // shape of this project against an edge target and is not this step's to
      // decide, so the registry is restored with the proxy intact.
      await compileRegistry(project, buildSource(proxy), outfile, target, rscExternals)
    }
  }
  return {
    outfile,
    contentHash: registry.contentHash,
    inputs: [
      ...new Set([
        ...registry.inputs,
        ...serverComponentBundles.flatMap((bundle) => bundle.inputs),
      ]),
    ],
  }
}

/** Top-level `node:` specifiers a compiled registry still imports. */
function nodeBuiltinImports(source) {
  const specifiers = new Set()
  for (const match of source.matchAll(/(?:from|require\()\s*["'](node:[a-z_/]+)["']/g)) {
    specifiers.add(match[1])
  }
  return [...specifiers].sort()
}

async function compileRegistry(project, entrySource, outfile, target, external = []) {
  return compileBundleWithMetadata({
    projectRoot: project.root,
    entrySource,
    sourcefile: 'ruvyxa:serverless-route-registry.tsx',
    outfile,
    platform: target === 'edge' ? 'browser' : serverPlatform(),
    // `platform` says which host runs the artifact; `bundleTarget` says which
    // `exports` conditions apply, and an edge artifact needs both answers. It
    // is compiled as `browser` because a Worker has no Node resolver at
    // runtime, but it must read `worker`/`edge-light` rather than `browser` —
    // stated here because the default derives `client` from `platform`.
    bundleTarget: target === 'edge' ? 'edge' : 'ssr',
    bundlePackages: !project.development,
    // The renderer for server components is Ruvyxa's own and imports its neighbours.
    bundleAliasDependencies: project.development === true,
    // Every bundle in a deployment states the build it is, rather than reading
    // one off whatever started the process. See `nodeEnvPrelude` in the
    // compiler: an edge artifact has no `process` at all and took the
    // stand-in's literal, and a Node artifact took whatever the host exported —
    // which for the documented `node server/index.mjs` is nothing.
    nodeEnv: project.nodeEnv,
    // Sibling artifacts this registry imports rather than contains. See the
    // server-components branch of `pageRouteDefinition` for why a finished
    // bundle must not be re-linked into this one.
    external: project.development ? [...external, ...RENDERER_PACKAGES] : external,
    reactCompiler: project.config?.reactCompiler === true,
    aliases: runtimeAliases(runtimeDir),
  })
}

/**
 * Source that hands the deployed handler the project's `proxy` block.
 *
 * `proxy.handler` is a function in `ruvyxa.config.ts`, so the config module is
 * imported and compiled into the bundle by the same pass that compiles the
 * routes — the only way to reach it, since a deployed function cannot spawn the
 * project worker. `project.config` here is the compiled config module, so the
 * handler is the function itself; the renderer's JSON, which other readers see,
 * carries `true`.
 *
 * Emitted as an inert stub when the config declares no proxy, so the common
 * case ships no extra code and the handler skips the stage entirely.
 */
function proxySource(project) {
  const configFile = findConfig(project.root)
  const proxyHandler = project.config?.proxy?.handler
  const hasProxy =
    Boolean(configFile) && (typeof proxyHandler === 'function' || proxyHandler === true)
  if (!hasProxy) return { imports: [], definition: inertProxy() }
  return {
    imports: [`import __ruvyxaConfig from ${JSON.stringify(toImportPath(configFile))}`],
    definition: 'export const projectProxy = __ruvyxaConfig?.proxy',
  }
}

/**
 * What the registry exports when the config declares no proxy. A function
 * rather than a `const`: the build runs at module top level, above this point,
 * and a `const` declared below it is in its temporal dead zone when the first
 * artifact is emitted.
 */
function inertProxy() {
  return 'export const projectProxy = undefined'
}

/**
 * Source that runs the project's `instrumentation.ts` inside a function bundle.
 *
 * Emitted into the route registry rather than into each platform's handler
 * entry point, because the registry is the one module every adapter wrapper
 * imports and reaching it does not mean editing ten handler templates.
 * A shared promise runs it exactly once per runtime instance. The route loader
 * awaits it before returning the first module. Avoid top-level await here: the
 * compiler wraps the registry in an IIFE, where `await` is invalid syntax.
 *
 * A failure is logged and swallowed. A misconfigured telemetry SDK must not
 * make every route in the deployment fail to import.
 */
function instrumentationPrelude(project) {
  const entry = INSTRUMENTATION_FILES.map((name) => path.join(project.root, name)).find(
    (candidate) => existsSync(candidate),
  )
  if (!entry) return 'const __ruvyxaInstrumentationReady = Promise.resolve()'

  return [
    `import * as __ruvyxaInstrumentation from ${JSON.stringify(toImportPath(entry))}`,
    'const __ruvyxaInstrumentationReady = Promise.resolve()',
    "  .then(() => typeof __ruvyxaInstrumentation.register === 'function'",
    '    ? __ruvyxaInstrumentation.register()',
    '    : undefined)',
    '  .catch((error) => {',
    "    console.error('[ruvyxa] instrumentation failed:', error)",
    '  })',
  ].join('\n')
}

/**
 * Source that hands every adapter the project's own ISR document store.
 *
 * Where a deployed build keeps a revalidated document is normally the
 * platform's answer: a Cloudflare Worker gets KV, a serverless function gets
 * the one writable directory it has. That directory is per-instance and
 * per-deployment, which is right for a single container and wrong for an
 * application running several instances behind one domain — those need one
 * store every instance reads, and only the application knows what it is.
 * `cache.handler` is where it says so. The same seam Next.js exposes as
 * `cacheHandler`, for the same reason.
 *
 * Emitted into the route registry rather than into each platform's handler
 * template, exactly as `instrumentationPrelude` is, because the registry is the
 * one module every adapter wrapper already imports — so a tenth adapter gets
 * this without being edited.
 *
 * Exported as a value rather than awaited here: the compiler wraps the registry
 * in an IIFE, where top-level `await` is invalid syntax, and each handler
 * decides for itself whether it has a store to fall back to.
 */
function documentCacheHandlerPrelude(project) {
  // The in-memory bound travels whether or not a handler does. A deployment
  // that shrinks or disables the local tier has said something about its own
  // memory, and that is true of a project with no shared store at all.
  const maxEntries = project.config?.cache?.maxEntries
  const maxBytes = project.config?.cache?.maxBytes
  const boundLine = [
    ...(typeof maxEntries === 'number' ? [`  maxEntries: ${JSON.stringify(maxEntries)},`] : []),
    ...(typeof maxBytes === 'number' ? [`  maxBytes: ${JSON.stringify(maxBytes)},`] : []),
    // Every key this deployment writes carries it. Two deployments sharing one
    // store are the ordinary case for a managed Redis, and `cache('user:1')` is
    // the ordinary key — without a prefix the second deployment reads the
    // first's answer. The ISR document directory has been namespaced this way
    // since `CORE-10`; this is the same decision for the other store.
    `  keyPrefix: ${JSON.stringify(project.buildId ? `${project.buildId}:` : '')},`,
  ]

  const configured = project.config?.cache?.handler
  if (typeof configured !== 'string' || configured.trim() === '') {
    return [
      'globalThis.__RUVYXA_DATA_CACHE__ = {',
      ...boundLine,
      '}',
      'export const documentCacheHandler = null',
    ].join('\n')
  }

  const entry = path.resolve(project.root, configured)
  if (!existsSync(entry)) {
    throw new Error(
      `RUV2200 cache.handler names ${configured}, which is not a file under the project root. ` +
        'Point it at a module that exports `read` and `write`.',
    )
  }

  return [
    `import * as __ruvyxaCacheHandler from ${JSON.stringify(toImportPath(entry))}`,
    // Named rather than spread, so a module exporting neither is a value this
    // handler can refuse rather than an object that silently answers nothing.
    // Installed on `globalThis` rather than exported, because the reader is
    // `cache()` in `@ruvyxa/core/src/server.ts` — bundled for edge targets, so
    // it cannot import from this directory. The same handshake the request
    // context already uses, and the same key spelled in both files.
    'globalThis.__RUVYXA_DATA_CACHE__ = {',
    ...boundLine,
    '  readData: __ruvyxaCacheHandler.readData,',
    '  writeData: __ruvyxaCacheHandler.writeData,',
    '}',
    'export const documentCacheHandler = {',
    '  read: __ruvyxaCacheHandler.read,',
    '  write: __ruvyxaCacheHandler.write,',
    // Optional, and absent from most handlers: a project that caches only
    // documents has nothing to invalidate by tag. The handler reads it as
    // `typeof … === 'function'`, so `undefined` is a complete answer.
    '  revalidateTag: __ruvyxaCacheHandler.revalidateTag,',
    // Optional on the same terms, and the key-level half of the same seam:
    // `invalidateCache()` without it is undone by its own next read.
    '  deleteData: __ruvyxaCacheHandler.deleteData,',
    '}',
  ].join('\n')
}

function resolveProjectRouteFile(project, routeFile, routeId) {
  if (typeof routeFile !== 'string' || routeFile.trim() === '') {
    throw new Error(`RUV2200 manifest route ${routeId} must have a source file.`)
  }
  const segments = routeFile.split(/[\\/]+/).filter((segment) => segment && segment !== '.')
  const samePlatformAbsolute = path.isAbsolute(routeFile)
  const candidates = samePlatformAbsolute
    ? [path.resolve(routeFile)]
    : [path.resolve(project.root, ...segments), path.resolve(...segments)]
  const resolved = candidates.find(
    (candidate) => candidate.startsWith(project.root + path.sep) && existsSync(candidate),
  )
  if (!resolved) {
    throw new Error(`RUV2200 manifest route ${routeId} source does not exist: ${routeFile}.`)
  }
  return resolved
}

function pageRouteDefinition(
  project,
  pageFile,
  routeIndex,
  routePath = '/',
  cacheFlight = false,
  { clientAssets = null, serverComponents = null } = {},
) {
  const appDir = projectAppDir(project)
  const routeDir = path.dirname(pageFile)
  const layouts = collectLayouts(appDir, routeDir)
  const specials = collectSpecials(appDir, routeDir)
  const pageName = `Page${routeIndex}`
  const moduleName = `PageModule${routeIndex}`
  const renderName = `renderPage${routeIndex}`
  const payloadName = `rscPayload${routeIndex}`
  const actionName = `rscAction${routeIndex}`
  const treeName = `buildTree${routeIndex}`
  const flightName = cacheFlight
    ? `flightPage${routeIndex}`
    : `typeof ${moduleName}.flight === 'function' ? ${moduleName}.flight : null`
  const imports = [
    `import ${pageName}, * as ${moduleName} from ${JSON.stringify(toImportPath(pageFile))}`,
  ]
  const {
    imports: wrapperImports,
    layoutNames,
    levels,
  } = wrapperEntryParts(
    layouts,
    collectTemplates(appDir, routeDir),
    collectSlots(appDir, routeDir),
    [],
    `Route${routeIndex}_`,
  )
  imports.push(...wrapperImports)

  // Unique identifiers per route: every page shares one registry module, so
  // reusing `RouteError` across routes would collide.
  const specialNames = { errorName: null, loadingName: null, notFoundName: null }
  for (const [kind, ident, nameKey] of [
    ['error', `RouteError${routeIndex}`, 'errorName'],
    ['loading', `RouteLoading${routeIndex}`, 'loadingName'],
    ['notFound', `RouteNotFound${routeIndex}`, 'notFoundName'],
  ]) {
    if (specials[kind]) {
      imports.push(`import ${ident} from ${JSON.stringify(toImportPath(specials[kind]))}`)
      specialNames[nameKey] = ident
    }
  }

  const { imports: metaImports, metaNames } = metaSourceImports(
    [...layouts, pageFile].map(toImportPath),
    `__ruvyxaMeta${routeIndex}_`,
  )
  imports.push(...metaImports)

  const cachedFlight = cacheFlight
    ? `\n\nasync function ${flightName}(ctx) {\n  return __ruvyxaCache(__ruvyxaFlightKey(${JSON.stringify(routePath)}, ctx)).get(() => ${moduleName}.flight(ctx))\n}`
    : ''

  // The route's browser assets, frozen into the module. `null` means the route
  // ships no bundle, and the render then adds no script rather than a broken
  // one — the same branch `client_hydration_script` takes for `hydrate = false`.
  const assetsLiteral = clientAssets === null ? 'null' : JSON.stringify(clientAssets)

  // The host asks again with `ctx.notFound` after a page calls `notFound()`.
  const withoutNotFound = specials.notFound ? '' : '\n  if (ctx?.notFound) return null'

  // A server-components route renders through the other pipeline entirely: the
  // page and its layouts never reach `react-dom/server` here, so none of the
  // tree, boundary, or meta machinery below applies to it. Its meta is resolved
  // inside the `react-server` graph by `rscServerEntrySource`.
  if (serverComponents) {
    const serverAlias = `RscServer${routeIndex}`
    return {
      // Sibling specifiers, left external by `compileRegistry` and copied into
      // the function directory beside this module. Not inlined: both files are
      // *already linked* bundles, and the linker names its modules `__m<N>`
      // from zero, so inlining one into another puts a second `const __m1` in
      // the same scope as the first. The inner declaration shadows the outer,
      // and the outer module's own reference to it hits the temporal dead zone
      // — the whole deployment failed to import with
      // `Cannot access '__m1' before initialization`. A finished bundle is an
      // artifact, not a source file; it gets copied, not re-linked.
      imports: [
        `import * as ${serverAlias} from ${JSON.stringify(serverComponents.serverSpecifier)}`,
        // Inlined, not a sibling: evaluating the registry is what registers
        // each client module under the id the payload names, and it has to do
        // that with the React instance this module renders with.
        `import ${JSON.stringify(toImportPath(serverComponents.registryFile))}`,
      ],
      definition: `async function ${renderName}(ctx) {${withoutNotFound}${
        serverComponents.actionSpecifier
          ? `
  // A \`<form action={fn}>\` submitted without JavaScript posts here, with the
  // reference in hidden fields. The action runs before the render so the page
  // can show what it returned, which is what \`useActionState\` replays.
  const posted = ctx?.formData
    ? await __ruvyxaRunFormAction({ actionModule: await ${actionName}Bundle(), formData: ctx.formData })
    : null`
          : ''
      }
  // Only when the caller asked, and it asks only where nothing is stored — see
  // the same guard on the non-server-components render. The payload is a
  // *promise* here: it is complete when the Flight render is, which is long
  // after the first bytes have gone out, and the browser needs it before
  // hydration rather than before the first paint.
  if (ctx?.stream === true) {
    const streamed = await __ruvyxaRenderServerComponentsStream({
      serverModule: ${serverAlias},
      references: ${JSON.stringify(serverComponents.references)},
      ctx,
      routePath: ${JSON.stringify(routePath)},${
        serverComponents.actionSpecifier ? `\n      formState: posted?.formState ?? null,` : ''
      }
    })
    const streamHead = __ruvyxaDocumentAssets(${assetsLiteral}, ctx, null).head
    const streamTail = streamed.payload.then((payload) => {
      for (const failure of streamed.failures) {
        // Reported, never thrown: the response left before this was known, and
        // the only thing left to do with it is put it in the log.
        console.error("[ruvyxa] server component failed after the shell was sent", failure)
      }
      return __ruvyxaDocumentAssets(${assetsLiteral}, ctx, payload).tail
    })
    return __ruvyxaDocumentStream(streamed.stream, streamHead, streamTail, null)
  }

  const rendered = await __ruvyxaRenderServerComponents({
    serverModule: ${serverAlias},
    references: ${JSON.stringify(serverComponents.references)},
    ctx,
    routePath: ${JSON.stringify(routePath)},${
      serverComponents.actionSpecifier ? `\n    formState: posted?.formState ?? null,` : ''
    }
    // Serving a request, not building a page: a suspended child that rejects
    // after the shell has rendered is answered by its own error boundary, and
    // the rest of the document is correct. Failing the whole render here is
    // what made a route that streams fine locally answer 500 in production.
    tolerateStreamErrors: true,
  })
  const assets = __ruvyxaDocumentAssets(${assetsLiteral}, ctx, rendered.payload)
  return __ruvyxaFinishDocument(rendered.html, assets.head, assets.tail, null)
}

/**
 * The payload alone, for a soft navigation into this route.
 *
 * The browser already has a document, so rendering markup it would throw away
 * would run every server component for nothing — \`html: false\` skips the SSR
 * pass and the registry lookups it needs.
 */
async function ${payloadName}(ctx) {
  const rendered = await __ruvyxaRenderServerComponents({
    serverModule: ${serverAlias},
    references: ${JSON.stringify(serverComponents.references)},
    ctx,
    routePath: ${JSON.stringify(routePath)},
    html: false,
    // Same reason as the document render above: the payload carries the error
    // row, and the browser renders the boundary from it.
    tolerateStreamErrors: true,
  })
  return rendered.payload
}${
        serverComponents.actionSpecifier
          ? `

/**
 * This route's server functions, loaded on the first call that needs them.
 *
 * Imported lazily rather than at module scope: the bundle carries its own React
 * — the \`react-server\` build again — and most requests to a deployment
 * neither call a server function nor submit a form.
 */
let ${actionName}Module = null
async function ${actionName}Bundle() {
  ${actionName}Module ??= await import(${JSON.stringify(serverComponents.actionSpecifier)})
  return ${actionName}Module
}

/** Run one of this route's server functions, for a \`POST /__ruvyxa/rsc\`. */
async function ${actionName}({ reference, body }) {
  return await __ruvyxaCallServerFunction({
    actionModule: await ${actionName}Bundle(),
    references: ${JSON.stringify(serverComponents.references)},
    reference,
    body,
  })
}`
          : ''
      }`,
      renderName,
      payloadName,
      actionName: serverComponents.actionSpecifier ? actionName : null,
      moduleName,
      flightName: 'null',
    }
  }

  const definition = `${routeTreeFunction({
    name: treeName,
    pageName,
    layoutNames,
    levels,
    routePath,
    metaNames,
    ...specialNames,
    serverNotFoundName: specialNames.notFoundName,
  })}

async function ${renderName}(ctx) {${withoutNotFound}
  const tree = ${treeName}(ctx)
  const assets = __ruvyxaDocumentAssets(${assetsLiteral}, ctx, null)
  const lang = __ruvyxaResolveMeta([${metaNames.join(', ')}].slice(0, ctx?.notFound ? -1 : undefined), ctx).lang

  // Only when the caller asked, and it asks only where nothing is stored: a
  // pre-render, an ISR entry, and the \`requestScoped\` check that guards them
  // all need the finished string, and a document still being written has no
  // finished anything.
  if (ctx?.stream === true) {
    const stream = await __ruvyxaRenderDocumentStreamOnly(tree)
    if (stream !== null) return __ruvyxaDocumentStream(stream, assets.head, assets.tail, lang)
  }

  const html = await __ruvyxaRenderDocumentHtml(tree)
  return __ruvyxaFinishDocument(html, assets.head, assets.tail, lang)
}${cachedFlight}`
  return { imports, definition, renderName, payloadName: null, moduleName, flightName }
}

/**
 * Deterministic, collision-free key material for a cached Flight producer.
 *
 * The key ordering is written out here rather than imported: this string is
 * emitted into a function artifact that resolves no bare or sibling
 * specifiers. It has to agree with `flightCacheKey` in `worker-pool.mjs`,
 * which computes the same key on the build host — so both compare code units.
 * `localeCompare` made the ordering depend on each host's ICU locale, and the
 * two run in different environments by construction.
 */
function flightCachePrelude() {
  return `function __ruvyxaFlightKey(route, ctx) {
  const params = Object.fromEntries(
    Object.entries(ctx.params ?? {}).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)),
  )
  return "flight:" + JSON.stringify([route, ctx.path, params])
}`
}

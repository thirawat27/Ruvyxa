import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { cloudflare } from '../../../packages/@ruvyxa/adapter-cloudflare/dist/index.js'
import {
  deployFunction,
  echoManifest,
  echoRouteModules,
  invalidatingRouteModules,
  ECHO_BINARY_BODY,
  ECHO_COOKIES,
} from '../../deployed-function.ts'

describe('cloudflare', () => {
  it('returns edge deployment output with worker function', async () => {
    const output = await cloudflare({ compatibilityDate: '2024-12-01' }).build({
      root: '.',
      outDir: '.ruvyxa',
    })

    assert.deepEqual(
      output.artifacts?.map(({ kind, path, scope }) => ({ kind, path, scope })),
      [
        { kind: 'static-site', path: 'deploy/cloudflare/assets', scope: undefined },
        { kind: 'function', path: 'deploy/cloudflare/worker', scope: undefined },
        { kind: 'file', path: 'deploy/cloudflare/wrangler.jsonc', scope: undefined },
        { kind: 'file', path: 'deploy/cloudflare/assets/_headers', scope: undefined },
      ],
    )

    // Every static-site artifact must tolerate builds with no prerendered
    // pages (API-only or all-SSR apps) instead of failing with RUV2202.
    assert.ok(
      output.artifacts
        ?.filter((artifact) => artifact.kind === 'static-site')
        .every((artifact) => artifact.optional === true),
    )

    // Workers assets answer a matching file before the Worker runs, so a
    // published ISR or PPR page would be served as built forever.
    const site = output.artifacts?.find((artifact) => artifact.kind === 'static-site')
    assert.ok(site && 'excludeStrategies' in site)
    assert.deepEqual([...(site.excludeStrategies ?? [])].sort(), ['isr', 'ppr', 'ssr'])

    // Verify wrangler.jsonc has main and compatibility_date
    const wranglerArtifact = output.artifacts?.find(
      (artifact) => artifact.path === 'deploy/cloudflare/wrangler.jsonc',
    )
    const wranglerConfig = JSON.parse(
      wranglerArtifact && 'contents' in wranglerArtifact ? String(wranglerArtifact.contents) : '{}',
    )
    assert.equal(wranglerConfig.name, 'ruvyxa-app')
    assert.equal(wranglerConfig.main, './worker/index.mjs')
    assert.equal(wranglerConfig.compatibility_date, '2024-12-01')
    assert.deepEqual(wranglerConfig.assets, { directory: './assets' })

    // Verify function artifact has handler source
    const functionArtifact = output.artifacts?.find(
      (artifact) => artifact.kind === 'function' && artifact.path === 'deploy/cloudflare/worker',
    )
    assert.ok(functionArtifact)
    assert.ok('handlerSource' in functionArtifact!)
    assert.match(String(functionArtifact!.handlerSource), /createHandler/)
    assert.match(String(functionArtifact!.handlerSource), /loadRouteModule/)
    assert.doesNotMatch(String(functionArtifact!.handlerSource), /\.\/server\/app/)
    assert.match(String(functionArtifact!.handlerSource), /export default/)

    // Verify _headers for client cache (hashed bundles live under
    // /__ruvyxa/client/)
    const headersArtifact = output.artifacts?.find(
      (artifact) => artifact.path === 'deploy/cloudflare/assets/_headers',
    )
    assert.match(
      headersArtifact && 'contents' in headersArtifact ? String(headersArtifact.contents) : '',
      /\/__ruvyxa\/client\/\*\n {2}Cache-Control: public, max-age=31536000, immutable/,
    )

    // Opt-in project-scope wrangler.jsonc embeds project-relative paths only —
    // the file is committed, so an absolute build-machine path would break
    // every other machine.
    const optIn = await cloudflare({
      projectConfig: true,
      compatibilityDate: '2024-12-01',
    }).build({ root: 'D:\\work\\site', outDir: 'D:\\work\\site\\.ruvyxa' })
    const projectConfig = optIn.artifacts?.find((artifact) => artifact.path === 'wrangler.jsonc')
    assert.ok(projectConfig)
    assert.equal(projectConfig?.skipIfExists, true)
    const projectWrangler = JSON.parse(
      projectConfig && 'contents' in projectConfig ? String(projectConfig.contents) : '{}',
    )
    assert.equal(projectWrangler.main, '.ruvyxa/deploy/cloudflare/worker/index.mjs')
    assert.deepEqual(projectWrangler.assets, { directory: '.ruvyxa/deploy/cloudflare/assets' })
    assert.ok(projectWrangler.compatibility_date)

    // Default: no project-scope artifacts at all
    assert.equal(
      output.artifacts?.some((artifact) => artifact.scope === 'project'),
      false,
    )

    // Verify adapter metadata
    assert.deepEqual(
      {
        name: output.name,
        target: output.target,
        platform: output.platform,
        entry: output.entry,
        assetsDir: output.assetsDir,
        clientDir: output.clientDir,
        chunkManifest: output.chunkManifest,
      },
      {
        name: 'cloudflare',
        target: 'edge',
        platform: 'cloudflare',
        entry: '.ruvyxa/server/app',
        assetsDir: '.ruvyxa/assets',
        clientDir: '.ruvyxa/client',
        chunkManifest: '.ruvyxa/client/chunk-manifest.json',
      },
    )
  })

  it('declares supported strategies', () => {
    const adapter = cloudflare()
    assert.deepEqual(adapter.supports, ['ssr', 'ssg', 'csr', 'api'])
  })

  // The default used to be `new Date()`, so two builds of the same commit
  // produced different Workers, and a build machine ahead of the deploy
  // machine's workerd emitted a compatibility date wrangler rejects.
  it('pins a fixed default compatibility date', async () => {
    const compatibilityDate = async () => {
      const output = await cloudflare().build({ root: '.', outDir: '.ruvyxa' })
      const wrangler = output.artifacts?.find((artifact) =>
        artifact.path.endsWith('wrangler.jsonc'),
      )
      return JSON.parse(wrangler && 'contents' in wrangler ? String(wrangler.contents) : '{}')
        .compatibility_date
    }

    assert.equal(await compatibilityDate(), await compatibilityDate())
    assert.match(await compatibilityDate(), /^\d{4}-\d{2}-\d{2}$/)
    // A date ahead of the deploy machine's workerd is rejected by wrangler.
    assert.ok((await compatibilityDate()) <= new Date().toISOString().slice(0, 10))
  })

  it('forwards the runtime context and caches public assets', async () => {
    const output = await cloudflare().build({ root: '.', outDir: '.ruvyxa' })

    // waitUntil lives on the Workers execution context; dropping it stranded
    // any background work the shared handler schedules.
    const worker = output.artifacts?.find((artifact) => artifact.kind === 'function')
    assert.match(
      String(worker && 'handlerSource' in worker ? worker.handlerSource : ''),
      /handler\(request, ctx\)/,
    )

    // Workers default static assets to `max-age=0, must-revalidate`.
    const headers = output.artifacts?.find((artifact) => artifact.path.endsWith('_headers'))
    const contents = headers && 'contents' in headers ? String(headers.contents) : ''
    assert.match(contents, /\/\*\.webp\n {2}Cache-Control: public, max-age=3600, must-revalidate/)
    assert.doesNotMatch(contents, /^\/\*\.js$/m)
  })

  it('embeds validated edge middleware, i18n, and on-demand image wiring', async () => {
    const output = await cloudflare().build({
      root: '.',
      outDir: '.ruvyxa',
      buildInfo: {
        runtime: {
          middleware: { builtin: { timing: true, headers: { 'x-edge': 'yes' } } },
          image: { onDemand: true, maxWidth: 2048 },
        },
      },
    })
    const worker = output.artifacts?.find((artifact) => artifact.kind === 'function')
    const source = String(worker?.handlerSource ?? '')

    assert.match(source, /middleware: runtimePolicy\.middleware/)
    assert.match(source, /i18n: manifest\.i18n/)
    assert.match(source, /onDemand === true \? optimizeImage/)
    assert.match(source, /"maxWidth":2048/)
    assert.match(source, /cf: \{ image:/)
    assert.doesNotMatch(source, /node:/)
  })

  /**
   * `runtime/request-context.mjs` needs `node:async_hooks` to isolate
   * concurrent renders; without it the single-slot fallback refuses the second
   * overlapping request that reads cookies or headers. Cloudflare puts the
   * Node.js APIs behind `nodejs_compat` for every compatibility date before
   * 2026-08-04, which is the range this adapter's default sits in.
   */
  it('enables Node.js compatibility in every wrangler config it writes', async () => {
    const output = await cloudflare({ projectConfig: true }).build({
      root: '/srv/app',
      outDir: '/srv/app/.ruvyxa',
    })
    const wranglerArtifacts =
      output.artifacts?.filter((artifact) => artifact.path.endsWith('wrangler.jsonc')) ?? []
    assert.equal(wranglerArtifacts.length, 2)
    for (const artifact of wranglerArtifacts) {
      const config = JSON.parse(
        artifact && 'contents' in artifact ? String(artifact.contents) : '{}',
      )
      assert.deepEqual(config.compatibility_flags, ['nodejs_compat'], artifact.path)
    }
  })

  // The Worker wrapper is a hand-written translation like every other
  // platform's, and text assertions pass on the bugs it can actually have.
  it('tells cache.handler about an invalidation', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'ruvyxa-cloudflare-invalidate-'))
    try {
      const output = await cloudflare({ projectConfig: false }).build({ root, outDir: '.ruvyxa' })
      const artifact = output.artifacts?.find((item) => item.kind === 'function')
      const bundle = await deployFunction(root, {
        handlerSource: String(artifact && 'handlerSource' in artifact && artifact.handlerSource),
        manifest: echoManifest(),
        routeModules: invalidatingRouteModules(),
      })
      const ctx = { waitUntil() {} }
      const request = () => new Request('https://example.test/api/echo', { method: 'POST' })
      const worker = bundle.default as {
        fetch(request: Request, env: unknown, ctx: unknown): Promise<Response>
      }
      const answer = () => worker.fetch(request(), {}, ctx)
      assert.equal((await answer()).status, 200)
      // The second answer lists what the first request had told the store by
      // the time it was answered.
      assert.deepEqual(await (await answer()).json(), ['tag posts', 'delete 1'])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('serves a request through the deployed worker bundle', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'ruvyxa-cloudflare-worker-'))
    try {
      const output = await cloudflare({ projectConfig: false }).build({ root, outDir: '.ruvyxa' })
      const artifact = output.artifacts?.find((item) => item.kind === 'function')
      assert.ok(artifact && 'handlerSource' in artifact && artifact.handlerSource)

      const bundle = await deployFunction(root, {
        handlerSource: String(artifact.handlerSource),
        manifest: echoManifest(),
        routeModules: echoRouteModules(),
      })
      const worker = bundle.default as {
        fetch(request: Request, env: unknown, ctx: unknown): Promise<Response>
      }
      assert.equal(typeof worker?.fetch, 'function', 'a Worker exports a default fetch handler')

      // `ctx` carries waitUntil, which the shared handler hands background work
      // to. Recorded rather than stubbed away, so a wrapper that forwards the
      // wrong argument stops being invisible.
      const deferred: Promise<unknown>[] = []
      const ctx = {
        waitUntil(promise: Promise<unknown>) {
          deferred.push(promise)
        },
      }

      const echoed = await worker.fetch(
        new Request('https://example.test/api/echo', {
          method: 'POST',
          headers: { 'content-type': 'text/plain' },
          body: 'streamed-payload',
        }),
        {},
        ctx,
      )
      assert.equal(echoed.status, 200)
      assert.equal(await echoed.text(), 'streamed-payload')
      assert.deepEqual(echoed.headers.getSetCookie(), ECHO_COOKIES)

      const binary = await worker.fetch(
        new Request('https://example.test/api/echo', {
          method: 'POST',
          headers: { 'x-binary': '1' },
        }),
        {},
        ctx,
      )
      assert.deepEqual(Buffer.from(await binary.arrayBuffer()), ECHO_BINARY_BODY)

      const missing = await worker.fetch(
        new Request('https://example.test/api/absent', { method: 'POST' }),
        {},
        ctx,
      )
      assert.equal(missing.status, 404)

      // `waitUntil` exists for ISR revalidation, which this adapter does not
      // support at all, so an API response that scheduled background work would
      // be work the platform is never told to wait for.
      assert.deepEqual(deferred, [], 'an API response schedules no background work')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

describe('cloudflare ISR', () => {
  /** The generated Worker source, as the adapter would write it. */
  async function workerSource(options: Parameters<typeof cloudflare>[0] = {}) {
    const output = await cloudflare(options).build({ root: '.', outDir: '.ruvyxa' })
    const worker = output.artifacts?.find(
      (artifact) => artifact.path === 'deploy/cloudflare/worker',
    )
    return String((worker as { handlerSource?: string })?.handlerSource ?? '')
  }

  async function wranglerConfig(options: Parameters<typeof cloudflare>[0] = {}) {
    const output = await cloudflare(options).build({ root: '.', outDir: '.ruvyxa' })
    const file = output.artifacts?.find(
      (artifact) => artifact.path === 'deploy/cloudflare/wrangler.jsonc',
    )
    return JSON.parse(String((file as { contents?: string })?.contents ?? '{}'))
  }

  it('does not claim ISR without somewhere to store a document', async () => {
    // A Worker has no filesystem. Claiming the capability anyway would deploy
    // one that re-renders every request and reports a cache hit, which is worse
    // than the build stopping.
    assert.deepEqual(cloudflare({}).supports, ['ssr', 'ssg', 'csr', 'api'])
    const source = await workerSource()
    assert.match(source, /isrStore = null/)
    assert.ok(!source.includes('env.'), 'no binding is read when none was named')
    assert.equal(Object.hasOwn(await wranglerConfig(), 'kv_namespaces'), false)
  })

  it('gains ISR and PPR when a KV binding is named', async () => {
    const options = { isr: { kvBinding: 'RUVYXA_ISR' } }
    assert.deepEqual(cloudflare(options).supports, ['ssr', 'ssg', 'csr', 'api', 'isr', 'ppr'])

    const source = await workerSource(options)
    assert.match(source, /isrStore = env\.RUVYXA_ISR/)
    assert.match(source, /getWithMetadata/)
    assert.match(source, /isrStore\.put\(/)
    // Freshness is decided from the stored stamp, not from KV's own expiry:
    // ISR serves a stale document while it refreshes behind the response, so
    // the entry has to outlive the moment it goes stale.
    assert.match(source, /storedAt/)
    assert.match(source, /expirationTtl/)
    assert.match(source, /"isr","ppr"/)
  })

  it('declares the namespace in wrangler config, with the id left to the project', async () => {
    const config = await wranglerConfig({ isr: { kvBinding: 'RUVYXA_ISR' } })
    assert.deepEqual(config.kv_namespaces?.[0]?.binding, 'RUVYXA_ISR')
    // A namespace id belongs to one account; a generated file must not carry a
    // real one, and must say how to get it.
    assert.match(String(config.kv_namespaces?.[0]?.id), /wrangler kv namespace create RUVYXA_ISR/)
  })

  it('refuses a binding name that would not parse as one', async () => {
    for (const kvBinding of ['', ' ', '2FAST', 'has-dash', 'has space']) {
      assert.throws(
        () => cloudflare({ isr: { kvBinding } }),
        /RUV2001/,
        `${JSON.stringify(kvBinding)} must be refused`,
      )
    }
    assert.doesNotThrow(() => cloudflare({ isr: { kvBinding: '_ok$Binding9' } }))
  })
})

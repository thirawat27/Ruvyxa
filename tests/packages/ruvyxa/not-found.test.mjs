/**
 * What a visitor gets from a page that calls `notFound()`.
 *
 * The routes are compiled and served the way a build compiles and serves them.
 * React runs no error boundary while it renders on a server, so nothing in the
 * route's own tree turns the signal into a page, and a host that forgets it
 * answers 500.
 */
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { after, describe, it } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

const workspaceRoot = path.resolve(fileURLToPath(new URL('../../..', import.meta.url)))
const load = (file) =>
  import(pathToFileURL(path.join(workspaceRoot, 'packages/ruvyxa/runtime', file)).href)
const { materializeRouteModules } = await load('route-registry.mjs')
const { createHandler } = await load('serverless-handler.mjs')

// Inside the workspace, where the compiler can find React.
const scratch = path.join(workspaceRoot, '.test-build')
await mkdir(scratch, { recursive: true })
const root = await mkdtemp(path.join(scratch, 'not-found-'))
after(() => rm(root, { recursive: true, force: true }))

const signal = "throw Object.assign(new Error('RUVYXA_NOT_FOUND'), { __ruvyxaNotFound: true })"
const page = (before = '') => `${before}
export const meta = ({ params }) => ({ title: 'Post ' + params.slug })
export default async function Page({ params }) {
  await null
  if (params.slug === 'missing') ${signal}
  if (params.slug === 'broken') throw new Error('broken page')
  return <main>post {params.slug}</main>
}`
const files = {
  'layout.tsx': `export const meta = { title: 'The site' }
export default function Layout({ children }) {
  return <html lang="en"><body><nav>menu</nav>{children}</body></html>
}`,
  'with/[slug]/page.tsx': page(),
  'with/not-found.tsx': 'export default () => <h1>No such post</h1>',
  'without/[slug]/page.tsx': page(),
  'slow/[slug]/page.tsx': page(),
  'slow/loading.tsx': 'export default () => <p>loading</p>',
  'slow/not-found.tsx': 'export default () => <h1>No such post</h1>',
  'server/[slug]/page.tsx': page('export const serverComponents = true'),
  'server/not-found.tsx': "'use client'\nexport default () => <h1>No such post</h1>",
  'bare/[slug]/page.tsx': page('export const serverComponents = true'),
}
for (const [name, source] of Object.entries(files)) {
  const file = path.join(root, 'app', name)
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, source)
}

const routes = ['with', 'without', 'slow', 'server', 'bare'].map((name) => ({
  id: `app/${name}/[slug]/page`,
  path: `/${name}/[slug]`,
  kind: 'page',
  file: `app/${name}/[slug]/page.tsx`,
  render: {
    // A stored strategy waits for the whole document; the others stream it.
    strategy: name === 'slow' ? 'isr' : 'ssr',
    serverComponents: name === 'server' || name === 'bare',
  },
}))
const { outfile } = await materializeRouteModules(
  { root, buildId: 'test', nodeEnv: 'production', cacheDir: path.join(root, 'cache') },
  { routes },
  path.join(root, 'out'),
  'node',
  { clientAssets: new Map(), styleHead: '', headDefaults: {} },
)
const registry = await import(pathToFileURL(outfile).href)
const stored = []
const handler = createHandler({
  routes,
  importPage: registry.loadRouteModule,
  importApi: async () => ({}),
  readPrerendered: async () => null,
  writePrerendered: async (pathname) => stored.push(pathname),
})
const get = async (url, headers = {}) => {
  const response = await handler(new Request(`http://localhost${url}`, { headers }))
  return { status: response.status, headers: response.headers, text: await response.text() }
}

describe('a page that calls notFound()', () => {
  for (const name of ['with', 'slow', 'server']) {
    it(`answers 404 with not-found.tsx inside the layout: /${name}`, async () => {
      const { status, headers, text } = await get(`/${name}/missing`)
      assert.equal(status, 404, text)
      assert.match(headers.get('content-type'), /^text\/html/)
      assert.match(text, /<nav>menu<\/nav>.*<h1>No such post<\/h1>/s)
      assert.match(text, /<title>The site<\/title>/, 'a missing post has no title of its own')
      assert.doesNotMatch(text, /Post missing/)
    })
  }

  for (const name of ['without', 'bare']) {
    it(`answers a plain 404 when the project has no not-found.tsx: /${name}`, async () => {
      const { status, text } = await get(`/${name}/missing`)
      assert.equal(status, 404)
      assert.equal(text, 'Not Found')
    })
  }

  it('is not stored in place of the page', async () => {
    await get('/slow/missing')
    assert.deepEqual(stored, [])
  })

  it('answers a navigation 404, so the router loads the document', async () => {
    const { status } = await get('/__ruvyxa/rsc?path=/server/missing', {
      'x-ruvyxa-rsc': '1',
      host: 'localhost',
      origin: 'http://localhost',
    })
    assert.equal(status, 404)
  })

  it('logs what a server component threw, and does not send it', async (context) => {
    const logged = context.mock.method(console, 'error', () => {})
    const { status, text } = await get('/server/broken')
    assert.equal(status, 500)
    assert.doesNotMatch(text, /broken page/)
    assert.match(logged.mock.calls.flatMap((call) => call.arguments).join(' '), /broken page/)
  })

  it('leaves a page that exists, and one that fails, as they were', async () => {
    for (const name of ['with', 'without', 'server', 'bare']) {
      const found = await get(`/${name}/hello`)
      assert.equal(found.status, 200, found.text)
      assert.match(found.text, /<title>Post hello<\/title>/)
      assert.equal((await get(`/${name}/broken`)).status, 500)
    }
  })
})

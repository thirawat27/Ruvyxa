/**
 * Ask `ruvyxa dev` and the built server the same questions and compare.
 *
 * The other smokes check each host against a list of expected answers, so a
 * difference nobody thought to list goes unseen. Here the other host is the
 * expected answer: status, headers, and what a reader sees on the page.
 *
 *     node scripts/smoke-host-parity.mjs <built-project> <port>
 *
 * `RUVYXA_CLI` names the binary. The built server listens on `<port> + 1`.
 */
import { spawn } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import path from 'node:path'

const [projectArg, portArg] = process.argv.slice(2)
const cli = process.env.RUVYXA_CLI
if (!projectArg || !portArg || !cli) {
  console.error('usage: RUVYXA_CLI=<binary> node scripts/smoke-host-parity.mjs <project> <port>')
  process.exit(2)
}
const project = path.resolve(projectArg)
const HOSTS = { dev: Number(portArg), start: Number(portArg) + 1 }

/**
 * Headers whose value belongs to one host's bytes or clock. Everything else a
 * response carries is the contract being compared.
 */
const OWN_HEADERS = new Set([
  'connection',
  'content-length',
  'date',
  'etag',
  'keep-alive',
  'last-modified',
  'transfer-encoding',
  'x-request-id',
  'x-response-time',
  // Which of a revalidating page's copies answered: `dev` stores none.
  'x-ruvyxa-isr',
])

const children = []
for (const [command, port] of Object.entries(HOSTS)) {
  const child = spawn(cli, [command, '--root', project, '--port', String(port)], {
    env: { ...process.env, HOST: '127.0.0.1', PORT: String(port), RUVYXA_DRAIN_DELAY: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.output = ''
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', (chunk) => (child.output += chunk))
  }
  children.push(child)
}

let failures = 0
try {
  await Promise.all(Object.values(HOSTS).map(ready))
  const requests = questions()
  for (const question of requests) {
    const [dev, start] = await Promise.all(Object.values(HOSTS).map((port) => ask(port, question)))
    const differences = compare(dev, start)
    const name = `${question.method ?? 'GET'} ${question.path}${question.note ? ` (${question.note})` : ''}`
    if (differences.length === 0) {
      console.log(`[ok] ${dev.status} ${name}`)
      continue
    }
    failures++
    console.error(`[fail] ${name}`)
    for (const difference of differences) console.error(`       ${difference}`)
  }
  console.log(`${requests.length - failures} of ${requests.length} answers agree`)
} catch (error) {
  failures++
  console.error(error)
  for (const child of children) console.error(child.output.slice(-4000))
} finally {
  for (const child of children) child.kill()
}
process.exitCode = failures === 0 ? 0 : 1

/** Every page and API route of the build, then the requests around them. */
function questions() {
  const manifest = JSON.parse(readFileSync(path.join(project, '.ruvyxa', 'manifest.json'), 'utf8'))
  const paths = manifest.routes.map((route) =>
    route.path.replace(/\[\[?(\.\.\.)?[^\]]+\]\]?/g, (_, rest) => (rest ? 'one/two' : 'sample')),
  )
  const page = manifest.routes.find((route) => route.kind === 'page').path
  const published = readdirSync(path.join(project, 'public')).filter((name) =>
    name.endsWith('.svg'),
  )
  const form = { 'content-type': 'application/x-www-form-urlencoded' }
  return [
    ...paths.map((path) => ({ path })),
    ...paths.map((path) => ({ path, method: 'HEAD' })),
    ...paths.map((path) => ({ path, method: 'POST', body: 'a=1', headers: form })),
    ...paths.map((path) => ({ path, method: 'OPTIONS' })),
    ...published.map((name) => ({ path: `/${name}` })),
    { path: '/no-such-page' },
    { path: '/no-such-file.png' },
    { path: `${page}?a=1&b=%20` },
    { path: '/%zz', note: 'malformed' },
    { path: '/a%2fb', note: 'encoded slash' },
    { path: '//example.com', note: 'double slash' },
    { path: '/__ruvyxa/health' },
    { path: '/__ruvyxa/action' },
    { path: '/__ruvyxa/action', method: 'POST', body: '{}' },
    {
      path: '/__ruvyxa/action?path=/no-such-page&name=x',
      method: 'POST',
      body: '{}',
      headers: { 'content-type': 'application/json' },
      note: 'no such route',
    },
    {
      path: '/__ruvyxa/action?path=/&name=x',
      method: 'POST',
      body: '{}',
      headers: { 'content-type': 'application/json', origin: 'https://elsewhere.example' },
      note: 'cross-site',
    },
    { path: '/__ruvyxa/rsc?path=/' },
    { path: '/__ruvyxa/flight?path=/' },
    { path: '/__ruvyxa/image' },
    { path: '/__ruvyxa/unknown' },
    { path: '/proxy-lab/blocked' },
    { path: page, headers: { cookie: 'theme=dark' }, note: 'with a cookie' },
    { path: page, method: 'DELETE' },
    { path: page, method: 'PUT', body: 'x' },
  ]
}

function ask(port, { path: target, method = 'GET', headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const call = httpRequest(
      { host: '127.0.0.1', port, path: target, method, headers: { ...headers } },
      (response) => {
        const chunks = []
        response.on('data', (chunk) => chunks.push(chunk))
        response.on('error', reject)
        response.on('end', () =>
          resolve({
            status: response.statusCode,
            headers: response.headers,
            body: Buffer.concat(chunks).toString('utf8').replaceAll(String(port), 'PORT'),
          }),
        )
      },
    )
    call.on('error', reject)
    call.setTimeout(60_000, () => call.destroy(new Error(`${method} ${target} timed out`)))
    call.end(body)
  })
}

function compare(dev, start) {
  const differences = []
  if (dev.status !== start.status)
    differences.push(`status: dev ${dev.status}, start ${start.status}`)
  for (const name of new Set([...Object.keys(dev.headers), ...Object.keys(start.headers)])) {
    if (OWN_HEADERS.has(name)) continue
    // `dev` answers a thrown error with its overlay, which is not the document
    // the built server negotiates an encoding for.
    if (name === 'vary' && dev.status === 500 && start.status === 500) continue
    const [left, right] = [dev.headers[name], start.headers[name]].map((value) => String(value))
    if (left !== right) differences.push(`${name}: dev ${left}, start ${right}`)
  }
  const [left, right] = [dev, start].map(visible)
  if (left !== right) {
    let at = 0
    while (left[at] === right[at]) at++
    const around = (text) => JSON.stringify(text.slice(Math.max(0, at - 40), at + 80))
    differences.push(`body: dev ${around(left)}`, `      start ${around(right)}`)
  }
  return differences
}

/**
 * A document as its reader gets it: markup without the scripts and styles each
 * host links in its own way, and without clocks.
 */
function visible({ headers, body }) {
  const text = body
    .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, 'TIME')
    .replace(/\b\d{1,2}:\d\d:\d\d( [AP]M)?\b/g, 'TIME')
  if (!String(headers['content-type']).includes('text/html')) return text
  return (
    withoutAssets(text)
      // React says why a boundary failed only in development.
      .replace(/<template data-(?:msg|dgst|stck)[^>]*>/g, '<template>')
      .replace(/\.[0-9a-f]{8,}\./g, '.HASH.')
      .trim()
  )
}

/** What lies outside the elements each host links, read once from left to right as a browser does. */
function withoutAssets(html) {
  const assets =
    /<(?:script\b[\s\S]*?<\/script\b[^>]*|style\b[\s\S]*?<\/style\b[^>]*|link\b[^>]*)>/gi
  const kept = []
  let end = 0
  for (const asset of html.matchAll(assets)) {
    kept.push(html.slice(end, asset.index))
    end = asset.index + asset[0].length
  }
  kept.push(html.slice(end))
  return kept.join('')
}

async function ready(port) {
  const deadline = Date.now() + 120_000
  for (;;) {
    try {
      if ((await ask(port, { path: '/__ruvyxa/health' })).status === 200) return
    } catch (error) {
      if (Date.now() > deadline) throw error
    }
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
}

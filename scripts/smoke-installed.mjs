#!/usr/bin/env node
/**
 * Use Ruvyxa the way somebody who installed it does, and check the answers.
 *
 * Every other smoke runs an app inside this repository, where `ruvyxa` is a
 * workspace link and the CLI finds its runtime in `packages/`. This one installs
 * packages into an empty directory outside the repository, scaffolds the four
 * starters with the installed `create-ruvyxa`, and drives them: each CLI
 * command, the pages, the forms, the API, an edit under `dev`, a burst of
 * requests, and a stop. A 2.0.0 whose suites were all green answered the first
 * button of the `crud` starter with raw JSON, because no lane ever pressed it.
 *
 * Usage:
 *
 *     node scripts/smoke-installed.mjs               the tarballs `pnpm pack:smoke` left
 *     node scripts/smoke-installed.mjs --npm 2.0.0   that version, from the registry
 *     … --adapters                                   also deploy to every adapter and run it
 *
 * Every scenario runs even when another fails, and the exit code is 1 if any did.
 */
import { spawn, spawnSync } from 'node:child_process'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { request } from 'node:http'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

const repoRoot = path.resolve(import.meta.dirname, '..')
const windows = process.platform === 'win32'
const npmIndex = process.argv.indexOf('--npm')
const npmVersion = npmIndex === -1 ? null : process.argv[npmIndex + 1]
const withAdapters = process.argv.includes('--adapters')
const COMMAND_TIMEOUT_MS = 180_000
const TEMPLATES = ['minimal', 'blog', 'crud', 'api']

// `realpath`: macOS hands out `/var/…`, a link to `/private/var/…`.
const work = realpathSync(mkdtempSync(path.join(tmpdir(), 'ruvyxa-installed-')))
const running = new Set()
const failures = []

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

/** The child environment: nothing that points an installed CLI back at this repository. */
function cleanEnv(extra) {
  const env = { ...process.env, NO_COLOR: '1', RUVYXA_TELEMETRY: '0', ...extra }
  for (const name of ['RUVYXA_CLI', 'RUVYXA_RUNTIME', 'NODE_ENV', 'PORT', 'HOST']) {
    if (extra?.[name] === undefined) delete env[name]
  }
  return env
}

function launch(command, args, { cwd, env } = {}) {
  // Its own process group on POSIX, so a signal reaches the launcher, the native
  // CLI, and the server below it together — which is what Ctrl-C does.
  const child = spawn(command, args, {
    cwd,
    env: cleanEnv(env),
    detached: !windows,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const handle = { child, output: '', code: undefined }
  running.add(handle)
  child.stdout.on('data', (chunk) => (handle.output += chunk))
  child.stderr.on('data', (chunk) => (handle.output += chunk))
  handle.exited = new Promise((resolve) => {
    const settle = (code) => {
      handle.code = code
      running.delete(handle)
      resolve(code)
    }
    child.once('error', (error) => {
      handle.output += error.message
      settle(-1)
    })
    child.once('close', (code) => settle(code ?? -1))
  })
  return handle
}

function kill(handle) {
  if (!running.has(handle) || handle.child.pid === undefined) return
  if (windows) {
    spawnSync('taskkill', ['/pid', String(handle.child.pid), '/T', '/F'], { stdio: 'ignore' })
    return
  }
  try {
    process.kill(-handle.child.pid, 'SIGKILL')
  } catch {
    // The group is already gone, which is the outcome wanted.
  }
}

/** Run to completion and return the output; `expect` is the exit code that counts as success. */
async function run(command, args, { expect = 0, timeoutMs = COMMAND_TIMEOUT_MS, ...options } = {}) {
  const handle = launch(command, args, options)
  const timer = setTimeout(() => kill(handle), timeoutMs)
  const code = await handle.exited
  clearTimeout(timer)
  assert(
    code === expect,
    `\`${path.basename(command)} ${args.join(' ')}\` exited ${code}, expected ${expect}\n${handle.output.slice(-3000)}`,
  )
  return handle.output
}

function npm(args, options) {
  const cli = path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js')
  return windows ? run(process.execPath, [cli, ...args], options) : run('npm', args, options)
}

const installed = (...parts) => path.join(work, 'node_modules', ...parts)
const cliArgs = (args) => [installed('ruvyxa', 'bin', 'ruvyxa.js'), ...args]
const ruvyxa = (app, args, options) =>
  run(process.execPath, cliArgs(args), { cwd: path.join(work, app), ...options })

async function freePort() {
  const server = createServer()
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const { port } = server.address()
  await new Promise((resolve) => server.close(resolve))
  return port
}

/** Run a server, wait for its first answer, hand it to `body`, and stop it however that ends. */
async function withServer(label, command, args, options, body) {
  const port = await freePort()
  const origin = `http://127.0.0.1:${port}`
  const handle = launch(command, args(port), { ...options, env: options.env?.(port) })
  try {
    const deadline = Date.now() + 90_000
    for (;;) {
      assert(handle.code === undefined, `${label} exited ${handle.code}\n${handle.output}`)
      assert(Date.now() < deadline, `${label} never answered\n${handle.output}`)
      const up = await fetch(origin, { signal: AbortSignal.timeout(10_000) }).catch(() => null)
      if (up) {
        await up.arrayBuffer()
        break
      }
      await sleep(200)
    }
    await body({ origin, port, handle })
  } catch (error) {
    throw new Error(
      `${label}: ${error.message}\n--- server output\n${handle.output.slice(-3000)}`,
      {
        cause: error,
      },
    )
  } finally {
    kill(handle)
    await handle.exited
  }
}

const serve = (mode, app, body) =>
  withServer(
    `ruvyxa ${mode} (${app})`,
    process.execPath,
    (port) => cliArgs([mode, '--host', '127.0.0.1', '--port', String(port)]),
    { cwd: path.join(work, app) },
    body,
  )

async function get(origin, pathname, expected = 200) {
  const response = await fetch(origin + pathname, { redirect: 'manual' })
  const text = await response.text()
  assert(
    response.status === expected,
    `GET ${pathname} answered ${response.status}: ${text.slice(0, 200)}`,
  )
  return text
}

/**
 * Submit a `<form method="post">` as a browser does, up to but not including the
 * redirect. Not `fetch()`: that announces itself in `Sec-Fetch-Mode`, and whether
 * the caller is a `fetch()` is exactly what decides the answer.
 */
function submit(origin, action, fields, { from, headers } = {}) {
  return new Promise((resolve, reject) => {
    const call = request(
      origin + action,
      {
        method: 'POST',
        headers: {
          accept: 'text/html,application/xhtml+xml,*/*;q=0.8',
          'content-type': 'application/x-www-form-urlencoded',
          'sec-fetch-mode': 'navigate',
          origin,
          ...(from && { referer: origin + from }),
          ...headers,
        },
      },
      (response) => {
        let text = ''
        response.setEncoding('utf8')
        response.on('data', (chunk) => (text += chunk))
        response.on('error', reject)
        response.on('end', () =>
          resolve({ status: response.statusCode, location: response.headers.location, text }),
        )
      },
    )
    call.on('error', reject)
    call.end(new URLSearchParams(fields).toString())
  })
}

/** Every script and stylesheet a page names has to exist, or the page never hydrates. */
async function checkAssets(origin, pathname) {
  const html = await get(origin, pathname)
  const assets = [
    ...html.matchAll(/<script[^>]*\ssrc="(\/[^"]+)"/g),
    ...html.matchAll(/<link[^>]*\srel="(?:stylesheet|modulepreload)"[^>]*\shref="(\/[^"]+)"/g),
  ].map((match) => match[1])
  assert(assets.length > 0, `${pathname} names no script`)
  await Promise.all(assets.map((asset) => get(origin, asset.replaceAll('&amp;', '&'))))
}

async function checkTasks({ origin }) {
  const action = (name) => `/__ruvyxa/action?path=/tasks&name=${name}`
  const title = `ซื้อนม <b>${Date.now()}</b>`
  const escaped = title.replaceAll('<', '&lt;').replaceAll('>', '&gt;')

  const created = await submit(origin, action('createTask'), { title }, { from: '/tasks' })
  assert(
    created.status === 303 && created.location === '/tasks',
    `the Add button answered ${created.status} → ${created.location}: ${created.text.slice(0, 200)}`,
  )
  const listed = await get(origin, '/tasks')
  assert(listed.includes(escaped), 'the new task is not in the list')
  assert(!listed.includes(title), 'the new task was written into the page unescaped')

  // Tasks are listed newest first, so the first form on the page is the new one's.
  const id = [...listed.matchAll(/name="id" value="([^"]+)"/g)][0]?.[1]
  assert(id, 'the new task has no form of its own')
  await submit(origin, action('deleteTask'), { id }, { from: '/tasks' })
  assert(!(await get(origin, '/tasks')).includes(escaped), 'the deleted task is still listed')

  const empty = await submit(origin, action('createTask'), { title: ' ' })
  assert(empty.status === 400, `an empty title answered ${empty.status}`)
  const foreign = await submit(
    origin,
    action('createTask'),
    { title },
    { headers: { origin: 'https://elsewhere.example' } },
  )
  assert(foreign.status === 403, `a cross-site form answered ${foreign.status}`)
}

async function checkContactForm({ origin }) {
  const action = '/__ruvyxa/action?path=/form-example&name=submitContact'
  assert(
    (await get(origin, '/form-example')).includes('submitContact'),
    'the form was not rendered',
  )
  const sent = await submit(
    origin,
    action,
    { email: 'someone@example.com', message: 'a long enough message' },
    { from: '/form-example' },
  )
  assert(sent.status === 303, `a valid form answered ${sent.status}: ${sent.text.slice(0, 200)}`)
  const refused = await submit(origin, action, { email: 'nobody', message: 'short' })
  assert(refused.status === 400, `an invalid form answered ${refused.status}`)
}

async function checkApi({ origin }) {
  const call = async (method, pathname, expected, body) => {
    const response = await fetch(origin + pathname, {
      method,
      ...(body !== undefined && { body, headers: { 'content-type': 'application/json' } }),
    })
    const text = await response.text()
    assert(
      response.status === expected,
      `${method} ${pathname} answered ${response.status}, expected ${expected}: ${text.slice(0, 200)}`,
    )
    return text.startsWith('{') ? JSON.parse(text) : text
  }
  assert((await call('GET', '/api/health', 200)).status === 'ok', 'the health route is not ok')
  const { item } = await call('POST', '/api/items', 201, JSON.stringify({ name: 'กาแฟ' }))
  assert(item.name === 'กาแฟ', `the created item came back as ${item.name}`)
  const one = `/api/items/${item.id}`
  await call('PUT', one, 200, JSON.stringify({ name: 'ชา' }))
  assert((await call('GET', one, 200)).item.name === 'ชา', 'the update was not kept')
  await call('DELETE', one, 200)
  await call('GET', one, 404)
  await call('POST', '/api/items', 400, '{broken')
  await call('PATCH', '/api/items', 405)
}

/** A page added, edited, broken, and repaired while `ruvyxa dev` is running. */
async function checkLiveEdit({ origin }, app) {
  const directory = path.join(work, app, 'app', 'edited')
  const file = path.join(directory, 'page.tsx')
  const page = (text) => `export default function Page() {\n  return <p>${text}</p>\n}\n`
  const until = async (label, accept) => {
    const deadline = Date.now() + 30_000
    for (;;) {
      const response = await fetch(`${origin}/edited`)
      const text = await response.text()
      if (accept(response.status, text)) return
      assert(Date.now() < deadline, `${label}: still ${response.status} ${text.slice(0, 200)}`)
      await sleep(150)
    }
  }
  mkdirSync(directory, { recursive: true })
  try {
    writeFileSync(file, page('first version'))
    await until('a new page', (status, text) => status === 200 && text.includes('first version'))
    writeFileSync(file, page('second version'))
    await until('an edit', (status, text) => status === 200 && text.includes('second version'))
    writeFileSync(file, 'export default function Page( {')
    await until('a syntax error', (status) => status === 500)
    writeFileSync(file, page('repaired version'))
    await until('the repair', (status, text) => status === 200 && text.includes('repaired version'))
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

/** Many visitors at once, then a page that still answers. */
async function checkBurst({ origin }, paths) {
  const queue = Array.from({ length: 400 }, (_, index) => paths[index % paths.length])
  await Promise.all(
    Array.from({ length: 40 }, async () => {
      for (let next = queue.pop(); next; next = queue.pop()) await get(origin, next)
    }),
  )
  await get(origin, paths[0])
}

/** Ctrl-C: every process of the command goes, and the port is free for the next one. */
async function checkInterrupt({ origin, handle }) {
  if (windows) return
  process.kill(-handle.child.pid, 'SIGINT')
  const stopped = await Promise.race([handle.exited.then(() => true), sleep(20_000, false)])
  assert(stopped, 'the command was still running 20 seconds after Ctrl-C')
  const answered = await fetch(origin).then(
    () => true,
    () => false,
  )
  assert(!answered, 'the server still answers after Ctrl-C')
}

const scenarios = {
  async minimal() {
    await ruvyxa('minimal', ['build'])
    await serve('start', 'minimal', async (server) => {
      await checkAssets(server.origin, '/')
      await get(server.origin, '/no-such-page', 404)
      await get(server.origin, '/%zz', 400)
      await checkInterrupt(server)
    })
    await serve('preview', 'minimal', ({ origin }) => get(origin, '/'))
    await serve('dev', 'minimal', async (server) => {
      await checkAssets(server.origin, '/')
      await checkLiveEdit(server, 'minimal')
      await checkInterrupt(server)
    })
  },

  async blog() {
    await ruvyxa('blog', ['build'])
    const checkPosts = async ({ origin }) => {
      const index = await get(origin, '/blog')
      const posts = [...new Set([...index.matchAll(/href="(\/blog\/[^"]+)"/g)].map((m) => m[1]))]
      assert(posts.length > 1, 'the blog lists no posts')
      for (const post of posts) await checkAssets(origin, post)
      await get(origin, '/blog/no-such-post', 404)
      return posts
    }
    await serve('start', 'blog', async (server) => {
      await checkBurst(server, ['/', '/about', '/blog', ...(await checkPosts(server))])
    })
    await serve('dev', 'blog', checkPosts)
  },

  async crud() {
    await ruvyxa('crud', ['adds', 'form', 'data-table'])
    await run(process.execPath, [installed('typescript', 'bin', 'tsc'), '--noEmit'], {
      cwd: path.join(work, 'crud'),
    })
    await ruvyxa('crud', ['build'])
    for (const mode of ['start', 'dev']) {
      await serve(mode, 'crud', async (server) => {
        await checkTasks(server)
        await checkContactForm(server)
      })
    }
  },

  async api() {
    await ruvyxa('api', ['build'])
    for (const mode of ['start', 'dev']) await serve(mode, 'api', checkApi)
  },

  async commands() {
    // A copy of its own: `clean` and `bench` would pull the build out from under a server.
    cpSync(path.join(work, 'crud'), path.join(work, 'commands'), { recursive: true })
    const command = (...args) => ruvyxa('commands', args)
    assert((await command('--help')).includes('test:parity'), '--help lists no commands')
    const routes = JSON.parse(await command('routes', '--json'))
    assert(JSON.stringify(routes).includes('/tasks'), 'routes --json does not list /tasks')
    assert((await command('trace', '/tasks')).includes('ssr'), 'trace does not name the strategy')
    for (const args of [['doctor'], ['analyze'], ['analyze', '--html'], ['check']]) {
      await command(...args)
    }
    for (const args of [['test:parity'], ['bench']]) await command(...args)
    await command('clean')
    assert(!existsSync(path.join(work, 'commands', '.ruvyxa')), 'clean left .ruvyxa behind')
    await ruvyxa('commands', ['start', '--port', String(await freePort())], { expect: 1 })
    await ruvyxa('commands', ['adds', 'no-such-scaffold'], { expect: 2 })
  },
}

/** Build for one platform and ask its output the questions the deploy smokes ask. */
function deployment(lane, { adapter = lane, runtime = 'node', drops = [], args }) {
  return async () => {
    const root = `deploy/.${lane}`
    await run(process.execPath, [
      path.join(repoRoot, 'scripts/edge-fixture.mjs'),
      path.join(work, 'deploy'),
      '--out',
      `.${lane}`,
      ...drops.flatMap((route) => ['--drop', route]),
    ])
    await ruvyxa('.', ['build', '--root', root, '--runtime', runtime, '--adapter', adapter])
    const [directory, ...rest] = args.map((part) => path.join(work, root, part))
    await run(
      process.execPath,
      [
        path.join(repoRoot, 'scripts/smoke-runtime-adapter.mjs'),
        lane,
        directory,
        String(await freePort()),
        ...rest,
      ],
      { cwd: work, env: { RUVYXA_CLI: nativeCli() } },
    )
  }
}

function nativeCli() {
  const name = windows ? 'ruvyxa.exe' : 'ruvyxa'
  const platform = `${process.platform}-${process.arch}`
  return [
    installed('ruvyxa', 'native-bin', platform, name),
    installed('@ruvyxa', `cli-${platform}`, 'bin', name),
  ].find((file) => existsSync(file))
}

/** `ruvyxa adds axum`, compiled and serving the static build it was made for. */
async function axumHost() {
  cpSync(path.join(work, 'minimal'), path.join(work, 'axum'), { recursive: true })
  // The static target has no server, so the page says it does not need one.
  const page = path.join(work, 'axum', 'app', 'page.tsx')
  writeFileSync(page, `${readFileSync(page, 'utf8')}\nexport const dynamic = 'force-static'\n`)
  await ruvyxa('axum', ['adds', 'axum'])
  await ruvyxa('axum', ['build', '--adapter', 'static'])
  if (npmVersion === null) {
    // The release being tested is not on crates.io yet.
    const crate = path.join(repoRoot, 'crates/ruvyxa_axum').replaceAll('\\', '/')
    const manifest = path.join(work, 'axum', 'Cargo.toml')
    writeFileSync(
      manifest,
      `${readFileSync(manifest, 'utf8')}\n[patch.crates-io]\nruvyxa-axum = { path = "${crate}" }\n`,
    )
  }
  const target = path.join(work, 'axum', 'target')
  await run('cargo', ['build'], {
    cwd: path.join(work, 'axum'),
    env: { CARGO_TARGET_DIR: target },
    timeoutMs: 600_000,
  })
  await withServer(
    'the axum host',
    path.join(target, 'debug', windows ? 'app-server.exe' : 'app-server'),
    () => [],
    { cwd: path.join(work, 'axum'), env: (port) => ({ HOST: '127.0.0.1', PORT: String(port) }) },
    async ({ origin }) => {
      await checkAssets(origin, '/')
      assert((await get(origin, '/api/health')).includes('ok'), 'the Rust route is not ok')
      await get(origin, '/no-such-page', 404)
    },
  )
}

const deployments = {
  node: deployment('node', { args: ['.ruvyxa/deploy/node'] }),
  start: deployment('start', { adapter: 'node', args: ['.'] }),
  bun: deployment('bun', { runtime: 'bun', args: ['.ruvyxa/deploy/bun'] }),
  deno: deployment('deno', { runtime: 'deno', args: ['.ruvyxa/deploy/deno'] }),
  railway: deployment('railway', { args: ['.ruvyxa/deploy/railway'] }),
  render: deployment('render', { args: ['.ruvyxa/deploy/render'] }),
  cloudflare: deployment('edge', {
    adapter: 'cloudflare',
    drops: ['cached', 'ppr'],
    args: ['.ruvyxa/deploy/cloudflare/worker'],
  }),
  vercel: deployment('vercel', {
    args: [
      '.vercel/output/functions/__ruvyxa_handler.func',
      '.vercel/output/static',
      '.vercel/output/config.json',
    ],
  }),
  netlify: deployment('netlify', {
    args: [
      '.ruvyxa/deploy/netlify/functions/ruvyxa-handler',
      '.ruvyxa/deploy/netlify/publish',
      'netlify.toml',
    ],
  }),
  aws: deployment('aws', {
    args: [
      '.amplify-hosting/compute/default',
      '.amplify-hosting/static',
      '.amplify-hosting/deploy-manifest.json',
    ],
  }),
  firebase: deployment('firebase', {
    args: [
      '.ruvyxa/deploy/firebase/functions',
      '.ruvyxa/deploy/firebase/public',
      '.ruvyxa/deploy/firebase/firebase.json',
    ],
  }),
  static: deployment('static', {
    drops: ['api/health', 'cached', 'rsc', 'ppr'],
    args: ['.ruvyxa/static', '.ruvyxa/static'],
  }),
  axum: axumHost,
}

/** What `npm install` is asked for: a version, or the tarball packed from this tree. */
function packageSource() {
  if (npmVersion !== null) return () => npmVersion
  const directory = path.join(repoRoot, '.npm-pack')
  assert(existsSync(directory), 'no tarballs in .npm-pack: run `pnpm pack:smoke` first')
  const tarballs = new Map(
    readdirSync(directory)
      .filter((name) => name.endsWith('.tgz'))
      .map((name) => [name.replace(/-\d+\.\d+\.\d+.*\.tgz$/, ''), path.join(directory, name)]),
  )
  return (name) => {
    const tarball = tarballs.get(name.replace('@', '').replace('/', '-'))
    assert(tarball, `.npm-pack holds no tarball of ${name}`)
    return `file:${tarball.replaceAll('\\', '/')}`
  }
}

/** One install at the root of the work directory; every app below resolves up into it. */
async function install() {
  const source = packageSource()
  const dependencies = {}
  for (const manifest of ['templates/crud', 'examples/deploy-smoke']) {
    const read = JSON.parse(readFileSync(path.join(repoRoot, manifest, 'package.json'), 'utf8'))
    Object.assign(dependencies, read.dependencies, read.devDependencies)
  }
  const { dependencies: framework } = JSON.parse(
    readFileSync(path.join(repoRoot, 'packages/ruvyxa/package.json'), 'utf8'),
  )
  const own = [...Object.keys(framework), 'create-ruvyxa', 'ruvyxa'].filter(
    (name) => name.startsWith('@ruvyxa/') || name.endsWith('ruvyxa'),
  )
  for (const name of own) dependencies[name] = source(name)
  writeFileSync(
    path.join(work, 'package.json'),
    JSON.stringify({ name: 'installed', private: true, type: 'module', dependencies }, null, 2),
  )
  await npm(['install', '--no-audit', '--no-fund', '--prefer-offline'], {
    cwd: work,
    timeoutMs: 300_000,
  })
  for (const template of TEMPLATES) {
    const args = [installed('create-ruvyxa', 'bin', 'create-ruvyxa.js'), template]
    await run(process.execPath, [...args, '--template', template], { cwd: work })
  }
}

/** Run the named scenarios, at most `width` at a time, and report each as it ends. */
async function runAll(tasks, width) {
  const queue = Object.entries(tasks)
  await Promise.all(
    Array.from({ length: width }, async () => {
      for (let next = queue.shift(); next; next = queue.shift()) {
        const [name, scenario] = next
        const started = Date.now()
        try {
          await scenario()
          console.log(`[ok] ${name} · ${((Date.now() - started) / 1000).toFixed(1)}s`)
        } catch (error) {
          failures.push(name)
          console.error(`[FAIL] ${name}\n${error.message}\n`)
        }
      }
    }),
  )
}

try {
  await install()
  console.log(`[ok] installed ${npmVersion ?? 'the packed tarballs'} and scaffolded every starter`)
  await runAll(scenarios, 3)
  if (withAdapters) {
    mkdirSync(path.join(work, 'deploy'))
    for (const entry of ['app', 'public', 'ruvyxa.config.ts', 'package.json', 'tsconfig.json']) {
      cpSync(
        path.join(repoRoot, 'examples/deploy-smoke', entry),
        path.join(work, 'deploy', entry),
        {
          recursive: true,
        },
      )
    }
    await runAll(deployments, 4)
  }
} catch (error) {
  failures.push('setup')
  console.error(`[FAIL] setup\n${error.message}`)
} finally {
  for (const handle of running) kill(handle)
  rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 })
}

if (failures.length > 0) {
  console.error(`installed smoke failed: ${failures.join(', ')}`)
  process.exitCode = 1
} else {
  console.log(
    `installed smoke passed${windows ? ' (Ctrl-C is checked on Linux and macOS only)' : ''}.`,
  )
}

/**
 * Use the demo application in a real browser, against either request host.
 *
 * The other smokes read what a server sends. Everything a visitor does after
 * that — hydration, a click that swaps the page without a document load, a
 * server function called from a button — runs in code no HTTP client executes,
 * and it was covered only by stubs of `window`. A slow page painting over the
 * page that replaced it, and a refresh that threw on every server-components
 * route, both shipped with every other lane green.
 *
 * Usage:
 *
 *     node scripts/smoke-browser.mjs <dev|node> <appRoot> <port>
 *
 * `dev` starts `ruvyxa dev`; `node` starts the server a build with
 * `--adapter node` left in `<appRoot>/.ruvyxa/deploy/node`. `RUVYXA_CLI` names
 * a prebuilt CLI and `RUVYXA_BROWSER` a Chromium-family browser; without the
 * second, the usual install locations are searched.
 *
 * The browser is driven over the DevTools protocol with Node's own `WebSocket`,
 * so the lane adds no dependency and downloads nothing.
 */
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const [mode, appRootArg, portArg] = process.argv.slice(2)
if (!['dev', 'node'].includes(mode) || !appRootArg || !portArg) {
  console.error('usage: node scripts/smoke-browser.mjs <dev|node> <appRoot> <port>')
  process.exit(1)
}

const repoRoot = path.resolve(import.meta.dirname, '..')
const appRoot = path.resolve(appRootArg)
const origin = `http://127.0.0.1:${portArg}`
const STEP_TIMEOUT_MS = 30_000

let output = ''
const children = []

function ok(message) {
  console.log(`[ok] browser (${mode}) · ${message}`)
}

function launch(command, args, options) {
  const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], ...options })
  child.stdout.on('data', (chunk) => (output += chunk))
  child.stderr.on('data', (chunk) => (output += chunk))
  children.push(child)
  return child
}

function startServer() {
  const env = { ...process.env, NO_COLOR: '1', RUVYXA_TELEMETRY: '0' }
  if (mode === 'node') {
    return launch(process.execPath, [path.join('server', 'index.mjs')], {
      cwd: path.join(appRoot, '.ruvyxa', 'deploy', 'node'),
      env: { ...env, HOST: '127.0.0.1', PORT: portArg },
    })
  }
  const args = ['dev', '--root', appRoot, '--host', '127.0.0.1', '--port', portArg]
  return process.env.RUVYXA_CLI
    ? launch(process.env.RUVYXA_CLI, args, { cwd: repoRoot, env })
    : launch('cargo', ['run', '-q', '-p', 'ruvyxa_cli', '--', ...args], { cwd: repoRoot, env })
}

function browserExecutable() {
  const programFiles = [process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)']].filter(Boolean)
  const candidates = [
    process.env.RUVYXA_BROWSER,
    ...programFiles.map((root) => path.join(root, 'Google/Chrome/Application/chrome.exe')),
    ...programFiles.map((root) => path.join(root, 'Microsoft/Edge/Application/msedge.exe')),
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ]
  const found = candidates.find((candidate) => candidate && existsSync(candidate))
  // Not a skip: a lane that passes without a browser has checked nothing.
  if (!found) throw new Error('no Chromium-family browser found; name one with RUVYXA_BROWSER')
  return found
}

async function until(check, label, { timeoutMs = STEP_TIMEOUT_MS, needs } = {}) {
  const deadline = Date.now() + timeoutMs
  let last
  while (Date.now() < deadline) {
    if (needs && (needs.exitCode !== null || needs.signalCode !== null)) {
      throw new Error(`a process exited with ${needs.exitCode} while waiting for ${label}`)
    }
    try {
      last = await check()
      if (last) return last
    } catch (error) {
      last = error
    }
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  throw new Error(`timed out waiting for ${label}; last saw ${last}`)
}

/** One page, driven over the DevTools protocol. */
async function openPage(profile) {
  const browser = launch(browserExecutable(), [
    '--headless=new',
    '--remote-debugging-port=0',
    `--user-data-dir=${profile}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    // Hosted Linux runners refuse the user namespace the sandbox needs. The
    // only pages this profile opens are the demo's own.
    ...(process.platform === 'linux' ? ['--no-sandbox'] : []),
    'about:blank',
  ])
  let announced = ''
  browser.stderr.on('data', (chunk) => (announced += chunk))
  const endpoint = await until(
    () => /DevTools listening on (ws:\/\/\S+)/.exec(announced)?.[1],
    'the browser to start',
    { needs: browser },
  )

  const socket = new WebSocket(endpoint)
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true })
    socket.addEventListener('error', () => reject(new Error('DevTools refused')), { once: true })
  })

  let nextId = 0
  const waiting = new Map()
  const handlers = new Map()
  socket.addEventListener('message', (event) => {
    const message = JSON.parse(String(event.data))
    if (message.id === undefined) {
      const handler = handlers.get(message.method)
      if (typeof handler === 'function') handler(message.params)
      return
    }
    const { resolve, reject } = waiting.get(message.id)
    waiting.delete(message.id)
    if (message.error) reject(new Error(message.error.message))
    else resolve(message.result)
  })
  let sessionId
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++nextId
      waiting.set(id, { resolve, reject })
      socket.send(JSON.stringify({ id, method, params, sessionId }))
    })

  const { targetId } = await send('Target.createTarget', { url: 'about:blank' })
  ;({ sessionId } = await send('Target.attachToTarget', { targetId, flatten: true }))
  await Promise.all([send('Page.enable'), send('Runtime.enable')])

  /** Everything the page complained about, which no step may cause. */
  const problems = []
  handlers.set('Runtime.exceptionThrown', ({ exceptionDetails }) =>
    problems.push(exceptionDetails.exception?.description ?? exceptionDetails.text),
  )
  handlers.set('Runtime.consoleAPICalled', ({ type, args }) => {
    if (type === 'error') {
      problems.push(args.map((arg) => arg.value ?? arg.description ?? '').join(' '))
    }
  })

  async function evaluate(expression) {
    const { result, exceptionDetails } = await send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    })
    if (exceptionDetails) {
      throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text)
    }
    return result.value
  }

  return {
    evaluate,
    send,
    problems,
    on: (method, handler) => handlers.set(method, handler),
    async goto(pathname) {
      await send('Page.navigate', { url: `${origin}${pathname}` })
      await until(
        () =>
          evaluate(`location.href === ${JSON.stringify(origin + pathname)}
          && document.readyState === 'complete' && window.__RUVYXA_HYDRATED === true`),
        `${pathname} to hydrate`,
      )
      // Survives a soft navigation and nothing else.
      await evaluate('void (window.__sameDocument = true)')
    },
    click: (selector) =>
      evaluate(`(() => {
        const target = document.querySelector(${JSON.stringify(selector)})
        if (!target) throw new Error('nothing matches ' + ${JSON.stringify(selector)})
        target.click()
      })()`),
    heading: () => evaluate(`document.querySelector('h1')?.textContent`),
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

async function assertSoft(page, what) {
  assert(await page.evaluate('window.__sameDocument === true'), `${what} reloaded the document`)
}

async function checkHydration(page) {
  await page.goto('/csr-page')
  await page.click('.csr-content button')
  await until(
    async () => (await page.evaluate(`document.querySelector('strong').textContent`)) === '1',
    'a client-rendered page to answer a click',
  )
  ok('a client-rendered page is interactive')
}

async function checkNavigation(page) {
  await page.goto('/')
  await page.click('.nav-links a[href="/about"]')
  await until(async () => (await page.heading()) === 'About', 'the About page')
  await assertSoft(page, 'a link')
  assert((await page.evaluate('location.pathname')) === '/about', 'the URL did not follow the page')
  await page.evaluate('history.back()')
  await until(async () => (await page.heading()) === 'Ruvyxa Framework Demo', 'the previous page')
  await assertSoft(page, 'the back button')
  ok('a link and the back button swap pages without a document load')
}

/** Click a page whose bundle is slow, then another; the second must stay. */
async function checkSupersededNavigation(page) {
  const about = await page.evaluate(`fetch('/__ruvyxa/client/route-manifest.json')
    .then((response) => response.json())
    .then(({ routes }) => routes.find((route) => route.path === '/about').src)`)
  const held = []
  let release = false
  page.on('Fetch.requestPaused', ({ requestId, request }) => {
    const url = new URL(request.url)
    if (!release && url.pathname + url.search === about) held.push(requestId)
    else void page.send('Fetch.continueRequest', { requestId })
  })
  await page.send('Fetch.enable', { patterns: [{ urlPattern: `${origin}/__ruvyxa/client*` }] })
  await page.send('Network.enable')
  await page.send('Network.setCacheDisabled', { cacheDisabled: true })

  await page.goto('/')
  await page.click('.nav-links a[href="/about"]')
  await until(() => held.length > 0, 'the slow bundle to be requested')
  await page.click('.nav-links a[href="/blog"]')
  await until(async () => (await page.heading()) === 'Blog', 'the Blog page')

  release = true
  for (const requestId of held) await page.send('Fetch.continueRequest', { requestId })
  await until(
    () => page.evaluate(`'/about' in globalThis.__RUVYXA_ROUTES__`),
    'the slow bundle to arrive',
  )
  // Long enough for React to paint whatever the late bundle asked for.
  await new Promise((resolve) => setTimeout(resolve, 300))
  assert((await page.heading()) === 'Blog', 'a slow page painted over the one that replaced it')
  await assertSoft(page, 'the superseded navigation')
  await page.send('Fetch.disable')
  await page.send('Network.setCacheDisabled', { cacheDisabled: false })
  ok('a slow page cannot paint over the page that replaced it')
}

async function checkServerComponents(page) {
  const clicked = () => page.evaluate(`document.querySelector('.counter')?.textContent`)
  await page.goto('/hooks')
  await page.click('.nav-links a[href="/server-components"]')
  await until(async () => (await page.heading()) === 'Server Components', 'the RSC page')
  await assertSoft(page, 'a link into a server-components route')

  await page.click('.counter')
  await until(
    () =>
      page.evaluate(
        `document.querySelector('.counter-total').textContent.startsWith('server answered')`,
      ),
    'a server function to answer',
  )
  await page.evaluate('globalThis.__RUVYXA_ROUTER_INSTANCE__.retry()')
  await page.evaluate('globalThis.__RUVYXA_ROUTER_INSTANCE__.refresh()')
  await until(
    () => page.evaluate('!globalThis.__RUVYXA_ROUTER_INSTANCE__.getPending()'),
    'the refresh to finish',
  )
  assert((await clicked()) === 'clicked 1 times', 'a refresh lost the state of a client component')
  await assertSoft(page, 'a refresh')

  await page.click('[data-release-form] button')
  await until(
    () =>
      page.evaluate(
        `document.querySelector('[data-release-answer]').textContent !== 'nothing looked up yet'`,
      ),
    'the form action to answer',
  )
  ok('a server-components page navigates, calls the server, and refreshes in place')
}

async function checkAction(page) {
  await page.goto('/todos')
  // Gone once a new document replaced this one, which is how a submitted form
  // answers; the page it lands on is the same page, so its URL proves nothing.
  await page.evaluate(`window.beforeSubmit = true`)
  await page.click('form button')
  await until(
    () =>
      page.evaluate(
        `window.beforeSubmit === undefined && location.pathname === '/todos' &&
          document.querySelector('form button') !== null`,
      ),
    'the form to come back to its page',
  )
  ok('a plain form reaches its action and comes back to its page')
}

async function checkIsr(page) {
  await page.goto('/isr-page')
  if (mode === 'node') {
    const stamps = await page.evaluate(`Promise.all([1, 2].map(async () =>
      /rendered at: <code[^>]*>([^<]+)/.exec(
        (await (await fetch('/isr-page')).text()).replaceAll('<!-- -->', ''))?.[1]))`)
    assert(stamps[0] && stamps[0] === stamps[1], `ISR did not reuse its page: ${stamps}`)
  }
  ok('an ISR page is served and hydrates')
}

async function stop(child) {
  if (child.exitCode !== null || child.signalCode !== null) return
  const exited = new Promise((resolve) => child.once('exit', resolve))
  // `ruvyxa dev` and the browser both have children of their own, and Windows
  // ends only the process it is told to.
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore' })
  } else {
    child.kill('SIGTERM')
  }
  await exited
}

const profile = mkdtempSync(path.join(tmpdir(), 'ruvyxa-browser-'))
try {
  const server = startServer()
  await until(async () => (await fetch(`${origin}/`)).ok, 'the server', {
    timeoutMs: 240_000,
    needs: server,
  })
  const page = await openPage(profile)
  for (const check of [
    checkHydration,
    checkNavigation,
    checkSupersededNavigation,
    checkServerComponents,
    checkAction,
    checkIsr,
  ]) {
    await check(page)
    assert(page.problems.length === 0, `${check.name} logged:\n${page.problems.join('\n')}`)
  }
} catch (error) {
  console.error(`[fail] browser (${mode}) · ${error.message}\n--- output ---\n${output}`)
  process.exitCode = 1
} finally {
  for (const child of children) await stop(child)
  rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}

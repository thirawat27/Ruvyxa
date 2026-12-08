/**
 * `<CollabProvider>`, rendered.
 *
 * The provider created its client in `useMemo`, and creating one opens the
 * socket — so a socket was opened during render. React may render and discard
 * (concurrent rendering, StrictMode's double render), and a discarded render's
 * socket was never closed. Under StrictMode the mount-cleanup-mount cycle also
 * closed the one client the tree kept using, leaving the room dead in
 * development. The client is created by an effect now, and closed by its
 * cleanup.
 *
 * `happy-dom` and `react-dom` are borrowed from `@ruvyxa/react`, which already
 * depends on both for its own rendered suites, rather than added to this
 * package for one test.
 */
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { pathToFileURL } from 'node:url'

import { repoPath } from '../../repo-root.ts'

const borrowed = createRequire(repoPath('packages/@ruvyxa/react/package.json'))
const load = (specifier: string) => import(pathToFileURL(borrowed.resolve(specifier)).href)

const { Window } = await load('happy-dom')
const window = new Window()
const globals = globalThis as Record<string, unknown>
globals.window = window
globals.document = window.document
globals.HTMLElement = window.HTMLElement
globals.IS_REACT_ACT_ENVIRONMENT = true

const React = await load('react')
const { createRoot } = await load('react-dom/client')
const { renderToString } = await load('react-dom/server')
const { CollabProvider, useCollabRoom } =
  await import('../../../packages/@ruvyxa/realtime/dist/react.js')

class FakeSocket {
  readyState = 1
  closed = false
  private listeners = new Map<string, Array<(event: unknown) => void>>()

  addEventListener(type: string, listener: (event: unknown) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener])
  }

  send() {}

  close() {
    this.closed = true
    this.readyState = 3
  }

  deliver(frame: Record<string, unknown>) {
    for (const listener of this.listeners.get('message') ?? []) {
      listener({ data: JSON.stringify({ version: 1, ...frame }) })
    }
  }
}

let sockets: FakeSocket[]
let seen: Array<{ connected: boolean }>

const webSocket = () => {
  const socket = new FakeSocket()
  sockets.push(socket)
  return socket
}

function Probe() {
  seen.push(useCollabRoom())
  return null
}

function tree(strict: boolean) {
  const provider = React.createElement(
    CollabProvider,
    { room: 'doc:1', webSocket } as never,
    React.createElement(Probe),
  )
  return strict ? React.createElement(React.StrictMode, null, provider) : provider
}

beforeEach(() => {
  sockets = []
  seen = []
})

describe('CollabProvider', () => {
  let root: { render(node: unknown): void; unmount(): void } | undefined

  afterEach(async () => {
    if (root) await React.act(async () => root?.unmount())
    root = undefined
  })

  it('opens no socket while rendering', () => {
    const html = renderToString(tree(false))
    assert.equal(html, '')
    assert.equal(sockets.length, 0, 'a render that is discarded must not leave a socket behind')
    assert.equal(seen.at(-1)?.connected, false)
  })

  it('keeps exactly one live room under StrictMode, and closes it on unmount', async () => {
    root = createRoot(window.document.createElement('div'))
    await React.act(async () => root?.render(tree(true)))

    const live = sockets.filter((socket) => !socket.closed)
    assert.equal(live.length, 1, `expected one open socket, saw ${sockets.length} opened`)

    await React.act(async () => {
      live[0].deliver({ type: 'welcome', peer: 'p1', peers: {}, state: {}, roomVersion: 0 })
    })
    assert.equal(seen.at(-1)?.connected, true, 'the tree reads the client that is connected')

    await React.act(async () => root?.unmount())
    root = undefined
    assert.equal(
      sockets.every((socket) => socket.closed),
      true,
      'unmounting closes every socket it opened',
    )
  })
})

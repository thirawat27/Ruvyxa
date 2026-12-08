/**
 * `useRuvyxaLoader`, rendered.
 *
 * This suite used to read the hook's source text, which passes on an inverted
 * comparison or a dropped guard as long as the text still matches. It mounts the
 * hook in a real React root over a `happy-dom` document instead and asserts
 * what a component sees, so the hook's internals can change while its contract
 * is held.
 */

import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'node:test'

import { Window } from 'happy-dom'

const window = new Window()
globalThis.window = window
globalThis.document = window.document
globalThis.HTMLElement = window.HTMLElement
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const { act, createElement } = await import('react')
const { createRoot } = await import('react-dom/client')
const { useRuvyxaLoader } = await import('../dist/use-loader.js')

/** A promise the test settles by hand. */
function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

/** Let every queued microtask and the renders they cause finish. */
async function flush() {
  await act(async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve()
  })
}

let container
let root
/** Every value the hook returned, latest last. */
let seen

function Probe({ loader, options }) {
  seen.push(useRuvyxaLoader(loader, options))
  return null
}

async function render(loader, options) {
  await act(async () => {
    root.render(createElement(Probe, { loader, options }))
  })
}

const latest = () => seen[seen.length - 1]

beforeEach(() => {
  seen = []
  container = document.createElement('div')
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => root.unmount())
})

describe('useRuvyxaLoader, rendered', () => {
  it('starts loading, then exposes the resolved data', async () => {
    const pending = deferred()
    await render(() => pending.promise)
    assert.equal(latest().loading, true)
    assert.equal(latest().data, undefined)

    pending.resolve('value')
    await flush()
    assert.deepEqual(
      { data: latest().data, loading: latest().loading, error: latest().error },
      { data: 'value', loading: false, error: undefined },
    )
  })

  it('does not call the loader and is not loading while disabled', async () => {
    let calls = 0
    await render(
      () => {
        calls++
        return Promise.resolve(1)
      },
      { enabled: false },
    )
    await flush()
    assert.equal(calls, 0)
    assert.equal(latest().loading, false)
  })

  it('reports a rejection as an Error and stops loading', async () => {
    await render(() => Promise.reject(new Error('boom')))
    await flush()
    assert.equal(latest().loading, false)
    assert.equal(latest().error?.message, 'boom')
  })

  it('normalizes a synchronous throw and a non-Error rejection', async () => {
    await render(() => {
      throw new Error('sync')
    })
    await flush()
    assert.equal(latest().error?.message, 'sync')

    await act(async () => root.unmount())
    root = createRoot(container)
    seen = []
    await render(() => Promise.reject('plain string'))
    await flush()
    assert.ok(latest().error instanceof Error)
    assert.equal(latest().error.message, 'plain string')
  })

  it('refetches when a dependency changes, and not when it is equal', async () => {
    let calls = 0
    const loader = () => Promise.resolve(++calls)
    await render(loader, { deps: ['a'] })
    await flush()
    assert.equal(calls, 1)

    await render(loader, { deps: ['a'] })
    await flush()
    assert.equal(calls, 1, 'an equal dependency list is not a change')

    await render(loader, { deps: ['b'] })
    await flush()
    assert.equal(calls, 2)
    assert.equal(latest().data, 2)
  })

  it('refetches when the dependency list changes length, without throwing', async () => {
    let calls = 0
    const loader = () => Promise.resolve(++calls)
    await render(loader, { deps: ['a'] })
    await flush()
    await render(loader, { deps: ['a', 'b'] })
    await flush()
    assert.equal(calls, 2)
    await render(loader, { deps: [] })
    await flush()
    assert.equal(calls, 3)
  })

  it('treats a new inline loader as the same request, but runs the latest one', async () => {
    let calls = 0
    await render(() => Promise.resolve(`first-${++calls}`))
    await flush()
    await render(() => Promise.resolve(`second-${++calls}`))
    await flush()
    assert.equal(calls, 1, 'a fresh function identity alone must not refetch')

    await act(async () => latest().refetch())
    await flush()
    assert.equal(latest().data, 'second-2', 'refetch runs the loader from the latest render')
  })

  it('ignores an older request that settles after a newer one', async () => {
    const first = deferred()
    const second = deferred()
    const queue = [first, second]
    const loader = () => queue.shift().promise
    await render(loader, { deps: [1] })
    await render(loader, { deps: [2] })

    second.resolve('new')
    await flush()
    first.resolve('old')
    await flush()
    assert.equal(latest().data, 'new')
    assert.equal(latest().loading, false)
  })

  it('clears a previous error when a refetch starts', async () => {
    let fail = true
    const loader = () => (fail ? Promise.reject(new Error('once')) : Promise.resolve('ok'))
    await render(loader)
    await flush()
    assert.equal(latest().error?.message, 'once')

    fail = false
    await act(async () => latest().refetch())
    await flush()
    assert.equal(latest().error, undefined)
    assert.equal(latest().data, 'ok')
  })

  it('retires an in-flight request when the hook is disabled', async () => {
    const pending = deferred()
    const loader = () => pending.promise
    await render(loader)
    assert.equal(latest().loading, true)

    await render(loader, { enabled: false })
    assert.equal(latest().loading, false)
    pending.resolve('late')
    await flush()
    assert.equal(latest().data, undefined, 'a disabled hook must not apply a late result')
    assert.equal(latest().loading, false)
  })

  it('makes refetch a no-op that stops loading while disabled', async () => {
    let calls = 0
    await render(() => Promise.resolve(++calls), { enabled: false })
    await act(async () => latest().refetch())
    await flush()
    assert.equal(calls, 0)
    assert.equal(latest().loading, false)
  })

  it('starts loading again when it is re-enabled', async () => {
    let calls = 0
    const loader = () => Promise.resolve(++calls)
    await render(loader, { enabled: false })
    await render(loader, { enabled: true })
    await flush()
    assert.equal(calls, 1)
    assert.equal(latest().data, 1)
    assert.equal(latest().loading, false)
  })

  it('does not update state after unmount', async () => {
    const pending = deferred()
    const errors = []
    const original = console.error
    console.error = (...args) => errors.push(args)
    try {
      await render(() => pending.promise)
      await act(async () => root.unmount())
      root = createRoot(container)
      pending.resolve('after unmount')
      await flush()
    } finally {
      console.error = original
    }
    assert.deepEqual(errors, [])
  })
})

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { getRouterInstance } from '../dist/router.js'

function deferred() {
  let resolve
  const promise = new Promise((complete) => {
    resolve = complete
  })
  return { promise, resolve }
}

function routeModuleSource(route, gate) {
  const source = `
    await globalThis[${JSON.stringify(gate)}]
    globalThis.__RUVYXA_ROUTES__[${JSON.stringify(route)}] = (context) => context
  `
  return `data:text/javascript,${encodeURIComponent(source)}`
}

/**
 * Minimal `document`/`CSS` stand-ins covering exactly what `prefetch` touches:
 * an href-keyed `modulepreload` lookup and an appendable head. A real DOM is
 * not needed to observe how many hints the router emits.
 */
function stubPreloadDocument() {
  const links = []
  return {
    links,
    document: {
      head: {
        append(node) {
          links.push(node)
        },
      },
      createElement() {
        return { rel: '', href: '' }
      },
      querySelector(selector) {
        const match = /^link\[rel="modulepreload"\]\[href="(.*)"\]$/.exec(selector)
        if (!match) return null
        const href = match[1].replaceAll('\\', '')
        return links.find((link) => link.rel === 'modulepreload' && link.href === href) ?? null
      },
    },
  }
}

/** Install a minimal browser-ish global environment and restore it after. */
function withGlobals(values, run) {
  const keys = [
    'window',
    'document',
    'CSS',
    '__RUVYXA_ROUTES__',
    '__RUVYXA_RSC_ROUTES__',
    '__RUVYXA_ROOT__',
    '__RUVYXA_ROUTE_MANIFEST__',
    '__RUVYXA_ROUTE_PARAMS__',
    '__RUVYXA_REQUEST_PATH__',
    '__RUVYXA_ROUTE_PATTERN__',
    '__RUVYXA_ROUTE_ARTIFACTS__',
    '__RUVYXA_ROUTER_INSTANCE__',
    '__RUVYXA_INTERCEPTS__',
  ]
  const previous = new Map(
    keys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
  )
  for (const key of keys) delete globalThis[key]
  Object.assign(globalThis, values)
  const restore = () => {
    for (const key of keys) delete globalThis[key]
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
    }
  }
  try {
    const result = run()
    if (result && typeof result.then === 'function') return result.finally(restore)
    restore()
    return result
  } catch (error) {
    restore()
    throw error
  }
}

function browserWindow(pathname) {
  return {
    location: {
      href: `https://example.test${pathname}`,
      origin: 'https://example.test',
      pathname,
      search: '',
      assign() {},
      replace() {},
    },
    history: { pushState() {}, replaceState() {}, back() {}, forward() {} },
    addEventListener() {},
    scrollTo() {},
  }
}

describe('client router initial route', () => {
  it('seeds the route from the published pattern so refresh works on a dynamic route', () => {
    // Regression: the snapshot's `route` used to come from
    // `__RUVYXA_REQUEST_PATH__` (a concrete URL), so looking the route up in
    // `__RUVYXA_ROUTES__` — which is keyed by pattern — always missed, and
    // `refresh()` rendered nothing without reporting anything.
    const rendered = []
    withGlobals(
      {
        window: browserWindow('/blog/hello'),
        __RUVYXA_REQUEST_PATH__: '/blog/hello',
        __RUVYXA_ROUTE_PATTERN__: '/blog/[slug]',
        __RUVYXA_ROUTE_PARAMS__: { slug: 'hello' },
        __RUVYXA_ROUTES__: {
          '/blog/[slug]': (context) => ({ tree: context.route }),
        },
        __RUVYXA_ROOT__: {
          render(tree) {
            rendered.push(tree)
          },
        },
      },
      () => {
        const router = getRouterInstance()

        assert.equal(router.getSnapshot().route, '/blog/[slug]')
        assert.equal(router.getSnapshot().pathname, '/blog/hello')
        assert.deepEqual(router.getSnapshot().params, { slug: 'hello' })

        router.refresh()
        assert.deepEqual(rendered, [{ tree: '/blog/[slug]' }])
      },
    )
  })

  it('falls back to matching the manifest when no pattern global is present', () => {
    // Keeps a document built by an older bundle working.
    withGlobals(
      {
        window: browserWindow('/blog/hello'),
        __RUVYXA_REQUEST_PATH__: '/blog/hello',
        __RUVYXA_ROUTE_MANIFEST__: {
          routes: [{ path: '/blog/[slug]', src: '/chunks/blog.js' }],
        },
      },
      () => {
        assert.equal(getRouterInstance().getSnapshot().route, '/blog/[slug]')
      },
    )
  })

  it('reports a refresh that cannot find its bundle instead of doing nothing', () => {
    withGlobals(
      {
        window: browserWindow('/blog/hello'),
        __RUVYXA_REQUEST_PATH__: '/blog/hello',
        __RUVYXA_ROUTE_PATTERN__: '/blog/[slug]',
        __RUVYXA_ROUTES__: {},
        __RUVYXA_ROOT__: { render() {} },
      },
      () => {
        assert.throws(() => getRouterInstance().refresh(), /not registered/)
      },
    )
  })
})

describe('client router prefetch hints', () => {
  it('emits one modulepreload per module when routes share a chunk', async () => {
    const keys = [
      'window',
      'document',
      'CSS',
      '__RUVYXA_ROUTES__',
      '__RUVYXA_ROUTE_MANIFEST__',
      '__RUVYXA_ROUTER_INSTANCE__',
    ]
    const previous = new Map(
      keys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
    )

    try {
      const preload = stubPreloadDocument()
      globalThis.window = {
        location: {
          href: 'https://example.test/',
          origin: 'https://example.test',
          pathname: '/',
          search: '',
          assign() {},
          replace() {},
        },
        history: { pushState() {}, replaceState() {}, back() {}, forward() {} },
        addEventListener() {},
        scrollTo() {},
      }
      globalThis.document = preload.document
      globalThis.CSS = { escape: (value) => value }
      globalThis.__RUVYXA_ROUTES__ = {}
      globalThis.__RUVYXA_ROUTE_MANIFEST__ = {
        routes: [
          { path: '/a', src: '/chunks/a.js', sharedChunks: [{ src: '/chunks/vendor.js' }] },
          { path: '/b', src: '/chunks/b.js', sharedChunks: [{ src: '/chunks/vendor.js' }] },
        ],
      }
      delete globalThis.__RUVYXA_ROUTER_INSTANCE__

      const router = getRouterInstance()
      // `prefetch` resolves the manifest first, so each call finishes its work
      // in a microtask rather than inline.
      router.prefetch('/a')
      await Promise.resolve()
      router.prefetch('/b')
      await Promise.resolve()
      // A repeat of an already hinted route must stay a no-op.
      router.prefetch('/a')
      await Promise.resolve()

      const hinted = preload.links.map((link) => link.href)
      assert.deepEqual([...hinted].sort(), ['/chunks/a.js', '/chunks/b.js', '/chunks/vendor.js'])
    } finally {
      for (const [key, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor)
        else delete globalThis[key]
      }
    }
  })
})

describe('client router navigation state', () => {
  /**
   * `retry()` is the button a user presses after a failed load, and a failed
   * retry left the pending flag cleared without telling anybody.
   * `useSyncExternalStore` only re-reads a snapshot when it is notified, so the
   * `true` React last rendered stood: a spinner that never stopped and a submit
   * button that never re-enabled, at the exact moment the user was most likely
   * to press it again. Every other failure path in the router pairs the clear
   * with an emit; this asserts the pair rather than the flag, because reading
   * `getPending()` alone passes on the broken version.
   */
  it('notifies subscribers when a retry fails, not only when it succeeds', async () => {
    const previousFetch = Object.getOwnPropertyDescriptor(globalThis, 'fetch')
    globalThis.fetch = () => Promise.reject(new Error('flight fetch failed'))
    try {
      await withGlobals(
        {
          window: browserWindow('/blog/hello'),
          __RUVYXA_REQUEST_PATH__: '/blog/hello',
          __RUVYXA_ROUTE_PATTERN__: '/blog/[slug]',
          __RUVYXA_ROUTE_PARAMS__: { slug: 'hello' },
          __RUVYXA_ROUTES__: { '/blog/[slug]': (context) => ({ tree: context.route }) },
          __RUVYXA_ROOT__: { render() {} },
          __RUVYXA_ROUTE_MANIFEST__: {
            routes: [
              {
                path: '/blog/[slug]',
                src: '/chunks/blog.js',
                flight: true,
                artifactVersion: 'v1',
              },
            ],
          },
        },
        async () => {
          const router = getRouterInstance()
          // What a subscriber would have read at each notification, which is
          // the only thing `useSyncExternalStore` ever sees.
          const seen = []
          router.subscribe(() => seen.push(router.getPending()))

          await assert.rejects(router.retry(), /flight fetch failed/)

          assert.equal(router.getPending(), false)
          assert.deepEqual(
            seen,
            [true, false],
            'a retry must announce both that it started and that it stopped',
          )
        },
      )
    } finally {
      if (previousFetch) Object.defineProperty(globalThis, 'fetch', previousFetch)
      else delete globalThis.fetch
    }
  })

  it('falls back to a document navigation when a cached route artifact is stale', async () => {
    const assigned = []
    await withGlobals(
      {
        window: {
          ...browserWindow('/'),
          location: {
            ...browserWindow('/').location,
            assign: (href) => assigned.push(href),
          },
        },
        __RUVYXA_ROUTES__: { '/stale': () => null },
        __RUVYXA_ROUTE_ARTIFACTS__: { '/stale': 'old' },
        __RUVYXA_ROOT__: { render() {} },
        __RUVYXA_ROUTE_MANIFEST__: {
          routes: [{ path: '/stale', src: '/chunks/stale.js', artifactVersion: 'current' }],
        },
      },
      async () => {
        const router = getRouterInstance()
        await router.navigate('/stale')
        assert.equal(assigned.length, 1)
      },
    )
  })

  it('keeps pending true when a stale route load finishes before the current navigation', async () => {
    const keys = [
      'window',
      '__RUVYXA_ROUTES__',
      '__RUVYXA_ROOT__',
      '__RUVYXA_ROUTE_PARAMS__',
      '__RUVYXA_REQUEST_PATH__',
      '__RUVYXA_ROUTE_MANIFEST__',
      '__RUVYXA_ROUTER_INSTANCE__',
      '__RUVYXA_TEST_ROUTE_A__',
      '__RUVYXA_TEST_ROUTE_B__',
    ]
    const previous = new Map(
      keys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
    )
    const routeA = deferred()
    const routeB = deferred()

    try {
      globalThis.window = {
        location: {
          href: 'https://example.test/',
          origin: 'https://example.test',
          pathname: '/',
          search: '',
          assign() {},
          replace() {},
        },
        history: {
          pushState() {},
          replaceState() {},
          back() {},
          forward() {},
        },
        addEventListener() {},
        scrollTo() {},
      }
      globalThis.__RUVYXA_ROUTES__ = {}
      globalThis.__RUVYXA_ROOT__ = { render() {} }
      globalThis.__RUVYXA_REQUEST_PATH__ = '/'
      globalThis.__RUVYXA_ROUTE_MANIFEST__ = {
        routes: [
          {
            path: '/slow-a',
            src: routeModuleSource('/slow-a', '__RUVYXA_TEST_ROUTE_A__'),
          },
          {
            path: '/slow-b',
            src: routeModuleSource('/slow-b', '__RUVYXA_TEST_ROUTE_B__'),
          },
        ],
      }
      globalThis.__RUVYXA_TEST_ROUTE_A__ = routeA.promise
      globalThis.__RUVYXA_TEST_ROUTE_B__ = routeB.promise
      delete globalThis.__RUVYXA_ROUTER_INSTANCE__

      const router = getRouterInstance()
      const firstNavigation = router.navigate('/slow-a')
      await Promise.resolve()
      await Promise.resolve()
      assert.equal(router.getPending(), true)

      const secondNavigation = router.navigate('/slow-b')
      await Promise.resolve()
      await Promise.resolve()
      assert.equal(router.getPending(), true)

      routeA.resolve()
      await firstNavigation
      assert.equal(router.getPending(), true)

      routeB.resolve()
      await secondNavigation
      assert.equal(router.getPending(), false)
      assert.equal(router.getSnapshot().pathname, '/slow-b')
    } finally {
      routeA.resolve()
      routeB.resolve()
      for (const [key, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor)
        else delete globalThis[key]
      }
    }
  })
})

describe('client router navigation safety', () => {
  /** Globals for a router whose only observable act is `location.assign`. */
  function assigningGlobals(assigned) {
    const base = browserWindow('/')
    return {
      window: {
        ...base,
        location: { ...base.location, assign: (href) => assigned.push(href) },
      },
      __RUVYXA_ROUTES__: {},
      __RUVYXA_ROOT__: { render() {} },
      __RUVYXA_ROUTE_MANIFEST__: { routes: [] },
    }
  }

  /** Run `body` with `console.error` captured, restoring it afterwards. */
  async function withCapturedErrors(body) {
    const errors = []
    const previous = console.error
    console.error = (...args) => errors.push(args.join(' '))
    try {
      await body(errors)
    } finally {
      console.error = previous
    }
    return errors
  }

  it('refuses a javascript: navigation instead of handing it to the document', async () => {
    // `resolveNavigationTarget` has already parsed the URL and already decided
    // it is not ours; replaying the caller's raw string threw that away, and
    // `location.assign` on a `javascript:` URL executes it in this document.
    const assigned = []
    const errors = await withCapturedErrors(async () => {
      await withGlobals(assigningGlobals(assigned), async () => {
        const router = getRouterInstance()
        await router.navigate('javascript:globalThis.__ruvyxaPwned = 1')
      })
    })

    assert.deepEqual(assigned, [])
    assert.equal(globalThis.__ruvyxaPwned, undefined)
    assert.ok(
      errors.some((line) => line.includes('javascript:')),
      'the refusal is reported rather than silent',
    )
  })

  it('still hands mailto: to the browser', async () => {
    // The companion to the refusal: the fall-through exists for links the
    // browser owns, and over-refusing would break every one of them.
    const assigned = []
    await withGlobals(assigningGlobals(assigned), async () => {
      const router = getRouterInstance()
      await router.navigate('mailto:a@b.c')
    })

    assert.deepEqual(assigned, ['mailto:a@b.c'])
  })

  it('refuses every other scheme that executes or reads bytes in this origin', async () => {
    for (const href of [
      'data:text/html,<script>globalThis.__ruvyxaPwned = 1</script>',
      'blob:https://example.test/00000000-0000-0000-0000-000000000000',
      'vbscript:MsgBox(1)',
    ]) {
      const assigned = []
      await withCapturedErrors(async () => {
        await withGlobals(assigningGlobals(assigned), async () => {
          await getRouterInstance().navigate(href)
        })
      })
      assert.deepEqual(assigned, [], `${href} must not reach a navigation sink`)
    }
  })

  it('keeps the rest of the allow-list working, and passes the parsed value', async () => {
    for (const [href, expected] of [
      ['tel:+15550100', 'tel:+15550100'],
      ['sms:+15550100', 'sms:+15550100'],
      ['https://other.test/docs', 'https://other.test/docs'],
      // The parsed href, not the raw string: the scheme is case-insensitive
      // and the URL parser is the one component that already knows that.
      ['HTTPS://other.test/docs', 'https://other.test/docs'],
    ]) {
      const assigned = []
      await withGlobals(assigningGlobals(assigned), async () => {
        await getRouterInstance().navigate(href)
      })
      assert.deepEqual(assigned, [expected])
    }
  })

  it('refuses to prefetch a href it would refuse to navigate to', async () => {
    // The rule is written down once. `prefetch` already discarded anything
    // non-internal, but it must not be the only place that knows why.
    const preload = stubPreloadDocument()
    const assigned = []
    await withCapturedErrors(async () => {
      await withGlobals(
        { ...assigningGlobals(assigned), document: preload.document, CSS: { escape: (v) => v } },
        async () => {
          getRouterInstance().prefetch('javascript:globalThis.__ruvyxaPwned = 1')
          await Promise.resolve()
        },
      )
    })

    assert.deepEqual(preload.links, [])
    assert.deepEqual(assigned, [])
  })
})

describe('client router view transitions', () => {
  it('uses the native API only when the navigation opts in', async () => {
    const keys = [
      'window',
      'document',
      '__RUVYXA_ROUTES__',
      '__RUVYXA_ROOT__',
      '__RUVYXA_ROUTE_MANIFEST__',
      '__RUVYXA_ROUTER_INSTANCE__',
    ]
    const previous = new Map(
      keys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
    )
    const rendered = []
    let transitions = 0
    try {
      globalThis.window = browserWindow('/')
      globalThis.document = {
        startViewTransition(update) {
          transitions += 1
          update()
          return { updateCallbackDone: Promise.resolve() }
        },
      }
      globalThis.__RUVYXA_ROUTE_MANIFEST__ = {
        routes: [{ path: '/about', src: '/chunks/about.js' }],
      }
      globalThis.__RUVYXA_ROUTES__ = { '/about': (context) => context.pathname }
      globalThis.__RUVYXA_ROOT__ = { render: (tree) => rendered.push(tree) }

      const router = getRouterInstance()
      await router.navigate('/about', { viewTransition: true })

      assert.equal(transitions, 1)
      assert.deepEqual(rendered, ['/about'])
    } finally {
      for (const key of keys) delete globalThis[key]
      for (const [key, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      }
    }
  })
})

describe('intercepting routes', () => {
  /** A gallery that intercepts `/gallery/photo` into its `modal` slot. */
  function galleryGlobals(pathname, rendered, historyLog) {
    const window = browserWindow(pathname)
    window.history = {
      pushState(_state, _title, href) {
        historyLog.push(['push', href])
      },
      replaceState(_state, _title, href) {
        historyLog.push(['replace', href])
      },
      back() {},
      forward() {},
    }
    return {
      window,
      __RUVYXA_REQUEST_PATH__: pathname,
      __RUVYXA_ROUTE_PATTERN__: '/gallery',
      __RUVYXA_ROUTE_PARAMS__: {},
      __RUVYXA_ROUTE_MANIFEST__: {
        routes: [
          { path: '/gallery', src: '/gallery.js' },
          { path: '/gallery/photo', src: '/photo.js' },
          { path: '/settings', src: '/settings.js' },
        ],
      },
      __RUVYXA_INTERCEPTS__: {
        '/gallery': [{ level: 'app/gallery', name: 'modal', target: '/gallery/photo' }],
      },
      __RUVYXA_ROUTES__: {
        '/gallery': (context) => ({ ...context }),
        '/settings': (context) => ({ ...context }),
      },
      __RUVYXA_ROOT__: {
        render(tree) {
          rendered.push(tree)
        },
      },
    }
  }

  it('opens the overlay without leaving the mounted route', async () => {
    // The whole point: the bundle already running answers the navigation, so
    // the page underneath keeps its state and nothing is fetched. The tree is
    // rendered with the *mounted* pathname — `template.tsx` is keyed on it, and
    // a new one would remount the page the overlay sits on.
    const rendered = []
    const history = []
    await withGlobals(galleryGlobals('/gallery', rendered, history), async () => {
      const router = getRouterInstance()
      await router.navigate('/gallery/photo', {})

      assert.equal(rendered.length, 1)
      assert.equal(rendered[0].route, '/gallery', 'the mounted route does not change')
      assert.equal(rendered[0].pathname, '/gallery', 'the tree keeps the mounted pathname')
      assert.deepEqual(rendered[0].intercept, {
        level: 'app/gallery',
        name: 'modal',
        target: '/gallery/photo',
        params: {},
        path: '/gallery/photo',
      })
      assert.deepEqual(history, [['push', 'https://example.test/gallery/photo']])
      // The address bar moved, so anything reading the router agrees with it.
      assert.equal(router.getSnapshot().pathname, '/gallery/photo')
      assert.equal(router.getSnapshot().route, '/gallery')
    })
  })

  it('closes the overlay when the URL goes back to the mounted route', async () => {
    const rendered = []
    const history = []
    await withGlobals(galleryGlobals('/gallery', rendered, history), async () => {
      const router = getRouterInstance()
      await router.navigate('/gallery/photo', {})
      await router.navigate('/gallery', {})

      assert.equal(rendered.length, 2)
      assert.equal(rendered[1].intercept, undefined, 'the overlay is gone')
      assert.equal(rendered[1].route, '/gallery')
    })
  })

  it('does not intercept for a route that publishes no table', async () => {
    // A visitor arriving from anywhere else gets the real page. The overlay
    // lives in the gallery's bundle, so nothing else can render it — which is
    // also why a reload and a shared link show the page rather than the modal.
    const rendered = []
    const history = []
    const globals = galleryGlobals('/settings', rendered, history)
    globals.__RUVYXA_ROUTE_PATTERN__ = '/settings'
    globals.__RUVYXA_REQUEST_PATH__ = '/settings'
    await withGlobals(globals, async () => {
      const router = getRouterInstance()
      await router.navigate('/gallery/photo', {})
      // `/gallery/photo` has no registered tree factory here, so the router
      // falls through to a document load rather than overlaying anything.
      assert.deepEqual(
        rendered.map((tree) => tree.intercept),
        [],
      )
    })
  })

  it('never overlays a route on itself', async () => {
    // Standing on the real page and following a link to it again is a refresh,
    // not an interception — the table is inherited by every route below the
    // level, including the intercepted one.
    const rendered = []
    const history = []
    const globals = galleryGlobals('/gallery/photo', rendered, history)
    globals.__RUVYXA_ROUTE_PATTERN__ = '/gallery/photo'
    globals.__RUVYXA_REQUEST_PATH__ = '/gallery/photo'
    globals.__RUVYXA_INTERCEPTS__['/gallery/photo'] = [
      { level: 'app/gallery', name: 'modal', target: '/gallery/photo' },
    ]
    globals.__RUVYXA_ROUTES__['/gallery/photo'] = (context) => ({ ...context })
    await withGlobals(globals, async () => {
      const router = getRouterInstance()
      await router.navigate('/gallery/photo', {})
      for (const tree of rendered) {
        assert.equal(tree.intercept, undefined)
      }
    })
  })
})

/** A valid Flight envelope for `pathname`, as `/__ruvyxa/flight` would answer. */
function flightBody(pathname, tree = { at: pathname }) {
  return JSON.stringify({
    protocol: 'ruvyxa.flight',
    protocolVersion: 1,
    manifestVersion: 'v1',
    route: pathname,
    tree,
  })
}

/**
 * Replace `fetch` for one test with a recorder that answers Flight requests.
 *
 * `respond(path, signal)` decides each answer; the default answers at once.
 */
async function withFlightFetch(respond, run) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'fetch')
  const requests = []
  globalThis.fetch = (input, init = {}) => {
    const url = new URL(String(input))
    const path = url.searchParams.get('path')
    requests.push({ path, signal: init.signal })
    return respond ? respond(path, init.signal) : Promise.resolve(new Response(flightBody(path)))
  }
  try {
    return await run(requests)
  } finally {
    if (previous) Object.defineProperty(globalThis, 'fetch', previous)
    else delete globalThis.fetch
  }
}

const requestedPaths = (requests) => requests.map((request) => request.path)
const requestFor = (requests, path) => requests.find((request) => request.path === path)

/** Two registered routes, both with Flight payloads, plus a dynamic one. */
function flightGlobals(rendered = []) {
  return {
    window: browserWindow('/a'),
    __RUVYXA_REQUEST_PATH__: '/a',
    __RUVYXA_ROUTE_PATTERN__: '/a',
    __RUVYXA_ROUTE_PARAMS__: {},
    __RUVYXA_ROUTES__: {
      '/a': (context) => ({ route: '/a', flight: context.flight, pathname: context.pathname }),
      '/b': (context) => ({ route: '/b', flight: context.flight, pathname: context.pathname }),
      '/p/[id]': (context) => ({ route: '/p/[id]', flight: context.flight }),
    },
    __RUVYXA_ROUTE_ARTIFACTS__: { '/a': 'v1', '/b': 'v1', '/p/[id]': 'v1' },
    __RUVYXA_ROOT__: { render: (tree) => rendered.push(tree) },
    __RUVYXA_ROUTE_MANIFEST__: {
      routes: [
        { path: '/a', src: '/a.js', flight: true, artifactVersion: 'v1' },
        { path: '/b', src: '/b.js', flight: true, artifactVersion: 'v1' },
        { path: '/p/[id]', src: '/p.js', flight: true, artifactVersion: 'v1' },
      ],
    },
  }
}

/**
 * The Flight cache is a prefetch buffer, not a session-long store.
 *
 * It was keyed by `artifactVersion:pathname` and a resolved entry was reused
 * for as long as the tab lived, so going back to a page after changing its data
 * showed the payload from the first visit — until a full reload.
 */
describe('client router flight cache freshness', () => {
  it('fetches the payload again on a second visit', async () => {
    await withFlightFetch(null, (requests) =>
      withGlobals(flightGlobals(), async () => {
        const router = getRouterInstance()
        await router.navigate('/b')
        await router.navigate('/a')
        await router.navigate('/b')
        assert.deepEqual(
          requestedPaths(requests),
          ['/b', '/a', '/b'],
          'a payload a navigation already used must not answer the next one',
        )
      }),
    )
  })

  it('lets a prefetched payload go stale', async () => {
    const realNow = Date.now
    let clock = realNow()
    Date.now = () => clock
    try {
      await withFlightFetch(null, (requests) =>
        withGlobals(flightGlobals(), async () => {
          const router = getRouterInstance()
          router.prefetch('/b')
          await new Promise((resolve) => setTimeout(resolve, 0))
          clock += 31_000
          router.prefetch('/b')
          await new Promise((resolve) => setTimeout(resolve, 0))
          assert.equal(requests.length, 2, 'a 31-second-old prefetch is not fresh')
        }),
      )
    } finally {
      Date.now = realNow
    }
  })

  it('drops cached payloads on refresh', async () => {
    await withFlightFetch(null, (requests) =>
      withGlobals(flightGlobals(), async () => {
        const router = getRouterInstance()
        router.prefetch('/b')
        await new Promise((resolve) => setTimeout(resolve, 0))
        router.refresh()
        await router.navigate('/b')
        assert.equal(requests.length, 2, 'refresh() is how a mutation asks for fresh data')
      }),
    )
  })
})

/**
 * Eviction never aborts the request a navigation is waiting on.
 *
 * The cache evicted strictly oldest-first and aborted what it evicted, so a
 * burst of viewport prefetches while a slow navigation was in flight aborted
 * that navigation's own payload — and the navigation fell back to a full load.
 */
describe('client router flight cache eviction', () => {
  it('keeps the payload of the navigation in flight', async () => {
    const pending = deferred()
    await withFlightFetch(
      (path) =>
        path === '/b'
          ? pending.promise.then(() => new Response(flightBody('/b')))
          : Promise.resolve(new Response(flightBody(path))),
      (requests) =>
        withGlobals(flightGlobals(), async () => {
          const router = getRouterInstance()
          const navigation = router.navigate('/b')
          await new Promise((resolve) => setTimeout(resolve, 0))
          for (let index = 0; index < 20; index += 1) router.prefetch(`/p/${index}`)
          await new Promise((resolve) => setTimeout(resolve, 0))

          const own = requestFor(requests, '/b')
          assert.equal(own.signal.aborted, false, 'the navigation in flight lost its payload')
          pending.resolve()
          await navigation
          assert.equal(router.getSnapshot().pathname, '/b')
        }),
    )
  })
})

/**
 * A retry that a navigation overtakes must not land on the new page.
 *
 * `retry()` awaited the payload and then wrote it into whatever the snapshot
 * was by then — so navigating away during a slow retry rendered the new route
 * with the old route's data, and cleared the new navigation's pending flag.
 */
describe('client router retry superseded by a navigation', () => {
  it('leaves the new route alone', async () => {
    const slow = deferred()
    await withFlightFetch(
      (path) =>
        path === '/a'
          ? slow.promise.then(() => new Response(flightBody('/a', { stale: true })))
          : Promise.resolve(new Response(flightBody(path))),
      () =>
        withGlobals(flightGlobals(), async () => {
          const router = getRouterInstance()
          const retried = router.retry()
          await new Promise((resolve) => setTimeout(resolve, 0))
          await router.navigate('/b')
          slow.resolve()
          await retried

          const current = router.getSnapshot()
          assert.equal(current.pathname, '/b')
          assert.deepEqual(current.flight, { at: '/b' }, 'the old route payload leaked in')
          assert.equal(router.getPending(), false)
        }),
    )
  })
})

/**
 * In-page fragments belong to the browser.
 */
describe('client router fragments', () => {
  function fragmentGlobals(rendered, scrolled, pushed) {
    const window = browserWindow('/a')
    const listeners = new Map()
    window.addEventListener = (type, listener) => listeners.set(type, listener)
    window.scrollTo = (x, y) => scrolled.push(['top', x, y])
    window.history = {
      pushState: (_state, _title, href) => pushed.push(href),
      replaceState: (_state, _title, href) => pushed.push(href),
      back() {},
      forward() {},
    }
    return {
      listeners,
      values: {
        ...flightGlobals(rendered),
        window,
        document: {
          getElementById: (id) =>
            id === 'team' ? { scrollIntoView: () => scrolled.push(['element', id]) } : null,
        },
      },
    }
  }

  it('scrolls to the fragment after a navigation to another page', async () => {
    const rendered = []
    const scrolled = []
    const pushed = []
    const { values } = fragmentGlobals(rendered, scrolled, pushed)
    await withFlightFetch(null, () =>
      withGlobals(values, async () => {
        await getRouterInstance().navigate('/b#team')
        assert.deepEqual(scrolled, [['element', 'team']], 'not to the top of the page')
      }),
    )
  })

  it('does not re-render the route for a fragment on the page already showing', async () => {
    const rendered = []
    const scrolled = []
    const pushed = []
    const { values } = fragmentGlobals(rendered, scrolled, pushed)
    await withFlightFetch(null, (requests) =>
      withGlobals(values, async () => {
        await getRouterInstance().navigate('/a#team')
        assert.deepEqual(rendered, [], 'a fragment is not a navigation')
        assert.equal(requests.length, 0)
        assert.deepEqual(pushed, ['https://example.test/a#team'])
        assert.deepEqual(scrolled, [['element', 'team']])
      }),
    )
  })

  it('ignores a popstate that only changed the fragment', async () => {
    const rendered = []
    const scrolled = []
    const pushed = []
    const { values, listeners } = fragmentGlobals(rendered, scrolled, pushed)
    await withFlightFetch(null, (requests) =>
      withGlobals(values, async () => {
        getRouterInstance()
        globalThis.window.location.href = 'https://example.test/a#team'
        globalThis.window.location.hash = '#team'
        listeners.get('popstate')()
        await new Promise((resolve) => setTimeout(resolve, 0))
        assert.deepEqual(rendered, [])
        assert.equal(requests.length, 0)
      }),
    )
  })
})

/**
 * A server-components route has no tree factory in `__RUVYXA_ROUTES__`.
 *
 * `refresh()` looked there anyway, so it threw on every such page, and
 * `retry()` — which is what the error boundary's button calls — ended in the
 * same place.
 */
describe('client router refresh on a server-components route', () => {
  function serverComponentsGlobals(rendered) {
    return {
      window: browserWindow('/post'),
      __RUVYXA_REQUEST_PATH__: '/post',
      __RUVYXA_ROUTE_PATTERN__: '/post',
      __RUVYXA_ROUTES__: { '/other': (context) => ({ at: context.pathname }) },
      __RUVYXA_RSC_ROUTES__: {
        '/post': (payload, context) => ({ payload, at: context.pathname }),
      },
      __RUVYXA_ROOT__: { render: (tree) => rendered.push(tree) },
      __RUVYXA_ROUTE_MANIFEST__: {
        routes: [
          { path: '/post', src: '/post.js', serverComponents: true },
          { path: '/other', src: '/other.js' },
        ],
      },
    }
  }

  async function withPayloads(respond, run) {
    const original = globalThis.fetch
    globalThis.fetch = (url, init) => respond(new URL(url), init)
    try {
      await run()
    } finally {
      globalThis.fetch = original
    }
  }

  it('renders the payload the server sends now', async () => {
    const rendered = []
    await withPayloads(
      async (url, init) => {
        assert.equal(url.pathname, '/__ruvyxa/rsc')
        assert.equal(url.searchParams.get('path'), '/post')
        assert.equal(init.headers['x-ruvyxa-rsc'], '1')
        return new Response('fresh')
      },
      () =>
        withGlobals(serverComponentsGlobals(rendered), async () => {
          const router = getRouterInstance()
          await router.retry()
          router.refresh()
          assert.equal(router.getPending(), true)
          await new Promise((resolve) => setTimeout(resolve, 10))
          assert.equal(router.getPending(), false)
          assert.deepEqual(rendered, [
            { payload: 'fresh', at: '/post' },
            { payload: 'fresh', at: '/post' },
          ])
        }),
    )
  })

  it('rejects a retry the server refuses and stops being pending', async () => {
    const rendered = []
    await withPayloads(
      async () => new Response('no', { status: 503 }),
      () =>
        withGlobals(serverComponentsGlobals(rendered), async () => {
          const router = getRouterInstance()
          await assert.rejects(router.retry(), /503/)
          assert.equal(router.getPending(), false)
          assert.deepEqual(rendered, [])
        }),
    )
  })

  it('drops an answer for a page the visitor already left', async () => {
    const rendered = []
    const slow = deferred()
    await withPayloads(
      () => slow.promise.then(() => new Response('late')),
      () =>
        withGlobals(serverComponentsGlobals(rendered), async () => {
          const router = getRouterInstance()
          const retried = router.retry()
          await router.navigate('/other')
          slow.resolve()
          await retried
          assert.deepEqual(rendered, [{ at: '/other' }])
          assert.equal(router.getPending(), false)
        }),
    )
  })

  it('keeps the newest of two overlapping refreshes', async () => {
    const rendered = []
    const answers = [deferred(), deferred()]
    let calls = 0
    await withPayloads(
      () => {
        const index = calls++
        return answers[index].promise.then(() => new Response(`answer ${index}`))
      },
      () =>
        withGlobals(serverComponentsGlobals(rendered), async () => {
          const router = getRouterInstance()
          const first = router.retry()
          const second = router.retry()
          answers[1].resolve()
          await second
          answers[0].resolve()
          await first
          assert.deepEqual(rendered, [{ payload: 'answer 1', at: '/post' }])
        }),
    )
  })
})

describe('client router view transition superseded by a navigation', () => {
  it('does not paint the older page when the browser calls back late', async () => {
    const rendered = []
    let update
    const globals = flightGlobals(rendered)
    for (const route of globals.__RUVYXA_ROUTE_MANIFEST__.routes) delete route.flight
    await withGlobals(
      {
        ...globals,
        document: {
          startViewTransition(callback) {
            const done = deferred()
            update = () => {
              callback()
              done.resolve()
            }
            return { updateCallbackDone: done.promise }
          },
        },
      },
      async () => {
        const router = getRouterInstance()
        const older = router.navigate('/b', { viewTransition: true })
        await new Promise((resolve) => setTimeout(resolve, 0))
        await router.navigate('/p/1')
        const settled = rendered.length
        update()
        await older
        assert.equal(rendered.length, settled, 'the superseded page was painted')
        assert.equal(router.getSnapshot().pathname, '/p/1')
      },
    )
  })
})

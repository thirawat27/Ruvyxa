/**
 * The per-request store behind `cookies()`, `headers()`, and `draftMode()`.
 *
 * The two halves of this feature live in files that cannot import each other:
 * `@ruvyxa/core/src/server.ts` declares the accessors and is bundled
 * for edge targets, while `packages/ruvyxa/runtime/request-context.mjs` owns
 * the storage and is copied into function bundles that resolve no bare
 * specifiers. They agree only on a `globalThis` key and a cookie name. Nothing
 * but a test can hold that agreement, so the first suite below does.
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, it } from 'node:test'

import {
  collectRevalidations,
  DRAFT_MODE_COOKIE as RUNTIME_DRAFT_COOKIE,
  collectCacheInvalidations,
  collectRevalidatedTags,
  requestContext,
  runWithRequestContext,
  usedRequestContext,
} from '../../../packages/ruvyxa/runtime/request-context.mjs'
import {
  DRAFT_MODE_COOKIE as CORE_DRAFT_COOKIE,
  clearDraftModeCookie,
  cookies,
  createDraftModeCookie,
  draftMode,
  headers,
  parseCookieHeader,
  invalidateCache,
  revalidatePath,
  revalidateTag,
} from '../../../packages/@ruvyxa/core/dist/server.js'

const CONTEXT_KEY = '__RUVYXA_REQUEST_CONTEXT__'
const DATA_CACHE_KEY = '__RUVYXA_DATA_CACHE__'
const REVALIDATION_CONFORMANCE = JSON.parse(
  sourceOf('../../fixtures/revalidation-conformance.json'),
)

function sourceOf(relative) {
  return readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8')
}

describe('the two halves agree', () => {
  it('uses the same draft cookie name on both sides', () => {
    assert.equal(RUNTIME_DRAFT_COOKIE, CORE_DRAFT_COOKIE)
    assert.equal(CORE_DRAFT_COOKIE, '__ruvyxa_draft')
  })

  it('uses the same globalThis key on both sides', () => {
    // A rename on one side alone would not fail to build or import; it would
    // make every accessor report "called outside a request" at runtime.
    for (const file of [
      '../../../packages/@ruvyxa/core/src/server.ts',
      '../../../packages/ruvyxa/runtime/request-context.mjs',
    ]) {
      assert.ok(sourceOf(file).includes(CONTEXT_KEY), `${file} must reference ${CONTEXT_KEY}`)
    }
    assert.equal(typeof globalThis[CONTEXT_KEY]?.current, 'function')
  })

  // The second handshake, and the same problem. `cache()` reads a project's
  // shared data store off `globalThis` because `server.ts` is bundled for edge
  // targets and cannot import from `runtime/`; the registry prelude in
  // `adapter-runner.mjs` is what puts it there. A rename in one file and not
  // the other produces a deployment whose `cache.handler` is never consulted
  // and whose build reports nothing — every instance quietly caching alone.
  it('uses the same shared-data-cache key on both sides', () => {
    for (const file of [
      '../../../packages/@ruvyxa/core/src/server.ts',
      '../../../packages/ruvyxa/runtime/adapter-runner.mjs',
    ]) {
      assert.ok(sourceOf(file).includes(DATA_CACHE_KEY), `${file} must reference ${DATA_CACHE_KEY}`)
    }
  })
})

describe('cookie parsing', () => {
  it('splits pairs and trims whitespace', () => {
    assert.deepEqual(parseCookieHeader('a=1; b=2'), [
      { name: 'a', value: '1' },
      { name: 'b', value: '2' },
    ])
  })

  it('keeps a value containing "=" intact', () => {
    // Base64 and JWT cookie values routinely end in padding.
    assert.deepEqual(parseCookieHeader('token=abc=='), [{ name: 'token', value: 'abc==' }])
  })

  it('unwraps one layer of quoting', () => {
    assert.deepEqual(parseCookieHeader('a="hello world"'), [{ name: 'a', value: 'hello world' }])
  })

  it('skips malformed pairs rather than throwing', () => {
    // The header is attacker-controlled; a page must not fail to render
    // because something wrote junk into it.
    assert.deepEqual(parseCookieHeader('broken; =novalue; a=1'), [{ name: 'a', value: '1' }])
  })

  it('returns nothing for an empty header', () => {
    assert.deepEqual(parseCookieHeader(''), [])
  })
})

describe('accessors inside a request', () => {
  const context = () =>
    requestContext({
      headerPairs: [
        ['cookie', 'theme=dark; session=abc'],
        ['x-forwarded-for', '203.0.113.1'],
        ['accept-language', 'th-TH'],
      ],
      method: 'get',
      url: '/dashboard',
    })

  it('reads cookies', () => {
    runWithRequestContext(context(), () => {
      assert.equal(cookies().get('theme'), 'dark')
      assert.equal(cookies().get('session'), 'abc')
      assert.equal(cookies().get('missing'), undefined)
      assert.ok(cookies().has('theme'))
      assert.deepEqual(
        cookies()
          .getAll()
          .map((entry) => entry.name),
        ['theme', 'session'],
      )
    })
  })

  it('reads headers as a standard Headers', () => {
    runWithRequestContext(context(), () => {
      assert.equal(headers().get('accept-language'), 'th-TH')
      assert.equal(headers().get('Accept-Language'), 'th-TH', 'lookup is case-insensitive')
      assert.equal(headers().get('x-missing'), null)
    })
  })

  it('reports draft mode off when no draft cookie is present', () => {
    runWithRequestContext(context(), () => {
      assert.equal(draftMode().isEnabled, false)
    })
  })
  it('survives an await, so a render that suspends keeps its request', async () => {
    await runWithRequestContext(context(), async () => {
      await new Promise((resolve) => setTimeout(resolve, 1))
      assert.equal(cookies().get('theme'), 'dark')
    })
  })

  it('keeps concurrent requests apart', async () => {
    // The failure this guards against is a cross-user data leak, which a
    // plain module-level variable would produce the first time two renders
    // interleave.
    const read = (value) =>
      runWithRequestContext(
        requestContext({ headerPairs: [['cookie', `who=${value}`]] }),
        async () => {
          await new Promise((resolve) => setTimeout(resolve, value === 'a' ? 10 : 1))
          return cookies().get('who')
        },
      )

    assert.deepEqual(await Promise.all([read('a'), read('b')]), ['a', 'b'])
  })
})

/**
 * Draft mode is a signed cookie, not a present one.
 *
 * It used to be enabled by the cookie's mere presence, so any visitor could
 * set `__ruvyxa_draft=1` in their browser and read unpublished content. The
 * value is now an HMAC token: `createDraftModeCookie()` in core signs it and
 * `request-context.mjs` verifies it — two files that cannot import each other,
 * so these tests sign with one and verify with the other.
 */
describe('draft mode verification', () => {
  const SECRET = 'a-draft-secret-that-is-long-enough-0123456789'
  const OTHER_SECRET = 'another-draft-secret-that-is-long-enough-9876'

  async function withSecret(secret, task) {
    const previous = process.env.RUVYXA_DRAFT_SECRET
    if (secret === undefined) delete process.env.RUVYXA_DRAFT_SECRET
    else process.env.RUVYXA_DRAFT_SECRET = secret
    try {
      return await task()
    } finally {
      if (previous === undefined) delete process.env.RUVYXA_DRAFT_SECRET
      else process.env.RUVYXA_DRAFT_SECRET = previous
    }
  }

  function cookieValue(setCookie) {
    const pair = setCookie.split(';')[0]
    return pair.slice(pair.indexOf('=') + 1)
  }

  function draftEnabledFor(token) {
    const store = requestContext({
      headerPairs: [['cookie', `theme=dark; ${CORE_DRAFT_COOKIE}=${token}`]],
    })
    return runWithRequestContext(store, () => draftMode().isEnabled)
  }

  it('refuses a forged cookie', async () => {
    await withSecret(SECRET, async () => {
      assert.equal(await draftEnabledFor('1'), false)
      assert.equal(await draftEnabledFor('v1.9999999999.AAAA'), false)
    })
  })

  it('accepts a cookie signed with the configured secret', async () => {
    await withSecret(SECRET, async () => {
      const setCookie = await createDraftModeCookie()
      assert.match(setCookie, new RegExp(`^${CORE_DRAFT_COOKIE}=`))
      assert.match(setCookie, /HttpOnly/)
      assert.match(setCookie, /Secure/)
      assert.equal(await draftEnabledFor(cookieValue(setCookie)), true)
    })
  })

  it('refuses a cookie signed with a different secret', async () => {
    const setCookie = await createDraftModeCookie({ secret: OTHER_SECRET })
    await withSecret(SECRET, async () => {
      assert.equal(await draftEnabledFor(cookieValue(setCookie)), false)
    })
  })

  it('refuses an expired cookie', async () => {
    await withSecret(SECRET, async () => {
      const setCookie = await createDraftModeCookie({ maxAge: -10 })
      assert.equal(await draftEnabledFor(cookieValue(setCookie)), false)
    })
  })

  it('fails closed when no secret is configured', async () => {
    const setCookie = await createDraftModeCookie({ secret: SECRET })
    await withSecret(undefined, async () => {
      assert.equal(await draftEnabledFor(cookieValue(setCookie)), false)
    })
  })

  it('refuses to sign without a secret', async () => {
    await withSecret(undefined, async () => {
      await assert.rejects(createDraftModeCookie(), /RUVYXA_DRAFT_SECRET/)
    })
  })

  it('clears the cookie', () => {
    assert.match(clearDraftModeCookie(), new RegExp(`^${CORE_DRAFT_COOKIE}=;.*Max-Age=0`))
  })
})

describe('use tracking', () => {
  it('reports nothing used when no accessor is called', () => {
    const store = requestContext({ headerPairs: [['cookie', 'a=1']] })
    runWithRequestContext(store, () => 'rendered without reading anything')
    assert.equal(usedRequestContext(store), false, 'such a page stays cacheable')
  })

  it('reports used after any accessor reads the request', () => {
    for (const read of [() => cookies().get('a'), () => headers().get('a'), () => draftMode()]) {
      const store = requestContext({ headerPairs: [['cookie', 'a=1']] })
      runWithRequestContext(store, read)
      assert.equal(usedRequestContext(store), true)
    }
  })
})

describe('outside a request', () => {
  it('throws an actionable error rather than returning empty data', () => {
    // Returning empty cookies here would turn "I called this at module scope"
    // into a logged-out page with no explanation.
    for (const [name, accessor] of [
      ['cookies()', cookies],
      ['headers()', headers],
      ['draftMode()', draftMode],
    ]) {
      assert.throws(accessor, (error) => {
        assert.match(error.message, new RegExp(`^${name.replace('()', '\\(\\)')} was called`))
        assert.match(error.message, /move the call inside the component or handler/)
        return true
      })
    }
  })
})

describe('revalidateTag', () => {
  // It used to clear this process's `cache()` store and stop there. For one
  // container that is the whole job; for an application running several
  // instances behind one domain it clears the instance that served the mutation
  // and leaves every other one answering from the entry it just invalidated.
  // Queuing the tag is what lets the host hand it to a shared store, which is
  // what `CacheHandler.revalidateTag` is for in Next.js.
  it('collects tags for the host to hand to the shared store', () => {
    const store = requestContext({ headerPairs: [] })
    runWithRequestContext(store, () => {
      revalidateTag('products')
      revalidateTag('reviews')
    })
    assert.deepEqual(collectRevalidatedTags(store), ['products', 'reviews'])
  })

  it('collapses a tag revalidated more than once', () => {
    const store = requestContext({ headerPairs: [] })
    runWithRequestContext(store, () => {
      revalidateTag('products')
      revalidateTag('products')
    })
    assert.deepEqual(collectRevalidatedTags(store), ['products'])
  })

  // The path queue and the tag queue name different things — one document
  // against whatever the application labelled — and collapsing them would make
  // a tag drop a page nobody asked to drop.
  it('does not queue a path, and revalidatePath does not queue a tag', () => {
    const store = requestContext({ headerPairs: [] })
    runWithRequestContext(store, () => {
      revalidateTag('products')
      revalidatePath('/blog/hello')
    })
    assert.deepEqual(collectRevalidatedTags(store), ['products'])
    assert.deepEqual(collectRevalidations(store), ['/blog/hello'])
  })

  it('does not make the caller uncacheable', () => {
    const store = requestContext({ headerPairs: [] })
    runWithRequestContext(store, () => revalidateTag('products'))
    assert.equal(usedRequestContext(store), false)
  })

  // Callable at module scope and from a background task since it existed.
  // Adding a queue must not turn that into an error — there is no response to
  // attach one to, and the local invalidation is still the whole behaviour.
  it('stays a local invalidation outside a request', () => {
    assert.doesNotThrow(() => revalidateTag('products'))
  })
})

describe('invalidateCache', () => {
  // The half `revalidateTag()` had and this did not. Clearing the local tier
  // and stopping there is undone by the very next read once a shared store is
  // declared: the key is gone from memory, the store still holds it, and the
  // miss reads it back and re-commits it under a full TTL. The invalidation
  // looks like it worked and the value never left.
  it('queues the key and its prefix for the host to hand to the shared store', () => {
    const store = requestContext({ headerPairs: [] })
    runWithRequestContext(store, () => invalidateCache('products'))
    assert.deepEqual(collectCacheInvalidations(store), [{ key: 'products', prefix: 'products:' }])
  })

  // `invalidateCache('products')` clears `products` and everything under
  // `products:` — and not `productsXYZ`. One prefix string cannot say that,
  // which is why the pair travels rather than a single value.
  it('carries the exact key separately from the prefix', () => {
    const store = requestContext({ headerPairs: [] })
    runWithRequestContext(store, () => invalidateCache('products'))
    const [queued] = collectCacheInvalidations(store)
    assert.equal(queued.key, 'products')
    assert.equal(queued.prefix, 'products:')
  })

  // No argument names no key: it clears the deployment's whole namespace, which
  // the prefix alone says. Folding it onto the same shape as an empty-string
  // key would make `invalidateCache('')` — which locally clears almost nothing
  // — delete everything.
  it('queues a namespace-wide prefix and no key when called with no argument', () => {
    const store = requestContext({ headerPairs: [] })
    runWithRequestContext(store, () => invalidateCache())
    assert.deepEqual(collectCacheInvalidations(store), [{ prefix: '' }])
  })

  it('distinguishes no argument from an empty-string key', () => {
    const store = requestContext({ headerPairs: [] })
    runWithRequestContext(store, () => {
      invalidateCache()
      invalidateCache('')
    })
    assert.deepEqual(collectCacheInvalidations(store), [{ prefix: '' }, { key: '', prefix: ':' }])
  })

  it('collapses a key invalidated more than once', () => {
    const store = requestContext({ headerPairs: [] })
    runWithRequestContext(store, () => {
      invalidateCache('products')
      invalidateCache('products')
    })
    assert.deepEqual(collectCacheInvalidations(store), [{ key: 'products', prefix: 'products:' }])
  })

  it('does not make the caller uncacheable', () => {
    const store = requestContext({ headerPairs: [] })
    runWithRequestContext(store, () => invalidateCache('products'))
    assert.equal(usedRequestContext(store), false)
  })

  // Callable at module scope since it existed. Adding a queue must not turn
  // that into an error.
  it('stays a local invalidation outside a request', () => {
    assert.doesNotThrow(() => invalidateCache('products'))
  })
})

describe('revalidatePath', () => {
  it('collects absolute paths for the host to act on', () => {
    const store = requestContext({ headerPairs: [] })
    runWithRequestContext(store, () => {
      revalidatePath('/blog/hello')
      revalidatePath('/blog/world')
    })
    assert.deepEqual(collectRevalidations(store), ['/blog/hello', '/blog/world'])
  })

  it('collapses a path revalidated more than once', () => {
    const store = requestContext({ headerPairs: [] })
    runWithRequestContext(store, () => {
      revalidatePath('/blog/hello')
      revalidatePath('/blog/hello')
    })
    assert.deepEqual(collectRevalidations(store), ['/blog/hello'])
  })

  it('does not make the caller uncacheable', () => {
    // Queuing a revalidation says nothing about who sent the request, so it
    // must not trip the flag that keeps a personalised render out of the cache.
    const store = requestContext({ headerPairs: [] })
    runWithRequestContext(store, () => revalidatePath('/blog/hello'))
    assert.equal(usedRequestContext(store), false)
  })

  it('rejects a route pattern and a relative path', () => {
    const store = requestContext({ headerPairs: [] })
    runWithRequestContext(store, () => {
      for (const bad of ['blog/hello', './hello', '']) {
        assert.throws(() => revalidatePath(bad), /needs an absolute path/)
      }
      // A pattern is absolute, so it passes the check — and is still wrong.
      // The error text says so; the type system cannot.
      assert.doesNotThrow(() => revalidatePath('/blog/[slug]'))
    })
  })

  it('fails explicitly when one request exceeds revalidation bounds', () => {
    const store = requestContext({ headerPairs: [] })
    runWithRequestContext(store, () => {
      for (let index = 0; index < REVALIDATION_CONFORMANCE.maxPathsPerRequest; index++) {
        revalidatePath(`/posts/${index}`)
      }
      // Repeating an already queued path does not consume another slot.
      assert.doesNotThrow(() => revalidatePath('/posts/0'))
      assert.throws(
        () => revalidatePath('/posts/overflow'),
        new RegExp(`at most ${REVALIDATION_CONFORMANCE.maxPathsPerRequest} distinct paths`),
      )
      assert.throws(
        () => revalidatePath(`/${'x'.repeat(REVALIDATION_CONFORMANCE.maxPathLength)}`),
        new RegExp(`at most ${REVALIDATION_CONFORMANCE.maxPathLength} characters`),
      )
    })
    assert.equal(collectRevalidations(store).length, REVALIDATION_CONFORMANCE.maxPathsPerRequest)
  })

  it('throws outside a request', () => {
    assert.throws(() => revalidatePath('/blog/hello'), /was called outside a request/)
  })
})

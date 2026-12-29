# Data, actions, and API routes

> **Tutorial goal:** move data access and writes to the server, then expose a small HTTP API safely.
> **Start from:** a route that renders correctly from
> [Routing and rendering](04-routing-rendering.md). **Checkpoint:** exercise one loader, action, or
> API route with valid and invalid input.

## Loaders and the in-memory cache

`loader(handler)` creates an async callable marked as a Ruvyxa loader. Its handler receives
`{ params, request, cache }`. `cache(key)` is an in-process cache with an LRU limit of 1024 entries,
default TTL of 60 seconds, optional stale-while-revalidate, and prefix invalidation. It is not a
distributed cache.

```ts
// app/products/server.ts
import { cache, loader } from 'ruvyxa/server'

export const products = loader(async ({ cache }) =>
  cache('products:list')
    .ttl('5m')
    .swr('1m')
    .get(async () => {
      const response = await fetch('https://example.test/products')
      if (!response.ok) throw new Error(`Upstream returned ${response.status}`)
      return response.json()
    }),
)
```

Cache durations accept a positive integer plus `ms`, `s`, `m`, `h`, or `d`.
`invalidateCache('products')` removes `products` and keys beginning `products:`; no argument clears
the complete process cache. Call `cacheStats()` to obtain `{ size, maxEntries }`. `pruneCache()`
drops every fully expired entry and returns how many went — the sweep this module already runs every
sixty seconds, for a host that knows it is idle. It is not an invalidation: an entry past its stale
window cannot be served to anybody, so pruning frees memory and changes no answer.

`.scope('request')` keeps a value for the current request instead of sharing it across requests. Use
it when the producer reads cookies, headers, or draft mode — a shared producer that reads request
state fails closed rather than leaking one visitor's data to another.

### `scope('deployment')` means the process, not the deployment

The default scope shares a value with every request handled by **the same process**. It does not
share it with the deployment, and the difference is invisible until you are running more than one
instance:

| Where you run                                 | What one cached value costs                                                                            |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `ruvyxa start` on one machine                 | Computed once. The server is one process.                                                              |
| Two instances behind a load balancer          | Computed once in each.                                                                                 |
| Serverless (Lambda, Cloud Functions, Workers) | Computed once per warm container, again after every cold start, and separately in each concurrent one. |

The name says how long a value may be considered valid, not how many machines can see it. This is
the boundary `invalidateCache()` acts on: it clears the cache of the process that calls it, so a
value cached elsewhere stays until its own TTL expires. `revalidateTag()` reaches further when the
project declares a [`cache.handler`](07-configuration.md) — see
[Invalidate by tag instead of by key](#invalidate-by-tag-instead-of-by-key).

That makes `cache()` right for what it is — an in-process memoizer that absorbs repeated work inside
one server — and wrong as the only copy of anything. Put a value that must be identical everywhere
in a store that is shared on purpose (Redis, KV, your database) and use `cache()` in front of the
read.

### Invalidate by tag instead of by key

A key names one entry. A tag labels a group of them, so unrelated keys that go stale together can be
cleared in one call.

```ts
import { cache, revalidateTag } from 'ruvyxa/server'

const list = await cache('products:list').tags('products').get(loadList)
const featured = await cache('home:featured').tags('products', 'home').get(loadFeatured)

revalidateTag('products') // drops both `products:list` and `home:featured`
```

`revalidateTag(tag)` removes every cache entry carrying that exact tag. Tags are matched exactly —
there is no prefix or wildcard form — and each is 1–128 characters of letters, digits, `:`, `.`,
`_`, `/`, or `-`; anything else throws.

How far it reaches depends on whether the project declares one. With no
[`cache.handler`](07-configuration.md), it acts on the cache of the process that calls it, so on a
serverless platform it clears the calling instance and not the ones already warm elsewhere. With a
handler that exports `revalidateTag`, the tag is also handed to that store after the response, so
the next read on any instance misses there too — each instance still serves its own in-memory copy
until that entry's window expires, which is what `cache.maxEntries: 0` exists to turn off.

`invalidateCache()` has the same second half, through the handler's optional `deleteData` export:
each cleared key and prefix, already namespaced to this deployment, is handed to the store after the
response. Without one, a key cleared here is still in the shared store and the next read on this
instance reads it back under a full TTL — an invalidation that looks like it worked. The contract is
in [`cache.handler`](07-configuration.md).

It clears cached **values**, not pre-rendered HTML. To make the server re-render a stored document,
use [`revalidatePath()`](#on-demand-revalidation).

## Public Flight payloads

> **Not React Server Components.** Ruvyxa's Flight is its own thing: a per-route JSON payload a page
> opts into, fetched during soft navigation. It is not React's Flight wire format, `flight` is not a
> server component, and `'use client'` modules are not turned into client references by it. Ruvyxa
> does have React Server Components, behind a separate opt-in that shares nothing with this export —
> see [React Server Components](04-routing-rendering.md#react-server-components). A route cannot use
> both: a server-components page has no `flight` export to call, because its data is already in the
> React payload.

A page can opt into a version-bound public payload by exporting `flight`. The function receives only
the canonical path and route params, and must return JSON-safe data. Client components read the
matched payload with `useFlight<T>()` from `@ruvyxa/react`. Ruvyxa rejects Flight requests with
cookies or authorization and falls back to a full navigation when the request fails or the browser
artifact version does not match.

```ts
// app/products/[id]/page.tsx
import type { FlightHandler } from 'ruvyxa/server'

export const flight: FlightHandler = async ({ params }) => ({
  productId: params.id,
  summary: 'Public product details',
})
```

Add a leading `'use cache'` module directive when this public payload may be cached. The directive
requires a `flight` export, uses Ruvyxa's bounded cache with a deterministic route/parameter key,
and is rejected by static-only adapters. Reading private request state from a cached producer fails
closed; authenticated data belongs in an API route or server action.

The transport endpoint is internal (`/__ruvyxa/flight`); call it through Ruvyxa navigation rather
than treating it as a general API. Production builds emit the concise `references.json`,
`actions.json`, and `flight.json` manifests. Their contract names are stable; numeric compatibility
is carried separately by `schemaVersion`, `protocolVersion`, and route `artifactVersion` fields.

## Server actions

Build an action with `action.input(schema).handler(handler)`. The schema only needs a synchronous
`parse(value)` method. The action handler receives the parsed `input`, the request, optional user
data, and `invalidate(key)`, which drops the cached entries under that key.

```ts
// app/todos/action.ts
import { action } from 'ruvyxa/server'

export const createTodo = action
  .input({
    parse(value: unknown) {
      if (!value || typeof value !== 'object' || !('title' in value))
        throw new Error('title required')
      return { title: String(value.title).trim() }
    },
  })
  .handler(async ({ input, invalidate }) => {
    if (!input.title) throw new Error('title required')
    invalidate('todos')
    return { id: crypto.randomUUID(), ...input, completed: false }
  })
```

### What the caller gets back

| Caller                                                       | Answer                                                                     |
| ------------------------------------------------------------ | -------------------------------------------------------------------------- |
| `fetch()`                                                    | `{ "data": <returned value>, "invalidated": [...] }` as JSON               |
| A plain `<form method="post" action="/__ruvyxa/action?...">` | `303` back to the page the form was on, or to the action's page if unknown |
| Either, when the handler returns a `Response`                | That `Response`, unchanged                                                 |
| Either, when `parse` throws                                  | `400`; the message goes to the server log only                             |
| Either, when the handler throws                              | `500`; the message goes to the server log only                             |

A plain form works without JavaScript, so a returned value such as `{ error }` has nowhere to
appear: return `redirect('/tasks?error=missing')`, or use `useActionState` with a
[server function](04-routing-rendering.md), when the visitor has to see it.

Set action payload and rate restrictions under `security`; see [Security](13-security.md).

## API routes

Put a `route.ts` in the target folder and export an upper-case method function. The demo's
`app/api/echo/route.ts` exports `POST({ request })`, reads JSON, and returns `Response.json`. Use
the standards-based response helpers when useful: `json(data, init)`, `redirect(location, status)`,
and `status(code, message?)` from `ruvyxa/server` — `status(404)`, `status(403, 'Forbidden')`. It
takes the code so every status has a helper, and it is not called `notFound` because `@ruvyxa/react`
exports a `notFound()` that throws to render `not-found.tsx` instead.

```ts
// app/api/health/route.ts
export function GET() {
  return Response.json({ ok: true })
}
```

A handler may also return data instead of a `Response`. Anything that is not a `Response` is sent as
`Response.json(value)`, so `return { ok: true }` and `return Response.json({ ok: true })` produce
the same reply — including for a bare string, which is JSON-encoded and answered as
`application/json`. Two cases stop the request with `RUV1504` instead: returning nothing, and
returning a value JSON cannot serialise. Return a `Response` when the status, the headers, or the
content type matter.

Route handlers must validate untrusted bodies before using them. API payload limits are governed by
`security.apiLimit`; action payloads use `security.actionLimit`.

**Previous:** [Routing and rendering](04-routing-rendering.md) · **Next:**
[UI, navigation, metadata, and assets](06-ui-navigation-metadata-and-assets.md)

## Reading the request

`cookies()`, `headers()`, and `draftMode()` read the request currently being served. They work in a
page component, an API route handler, and a server action. There is no parameter to thread: the
runtime installs a per-request store around each render and handler, and these read it.

```tsx
// app/dashboard/page.tsx
import { cookies, draftMode, headers } from 'ruvyxa/server'

export default function Dashboard() {
  const theme = cookies().get('theme') ?? 'light'
  const locale = headers().get('accept-language') ?? 'en'
  if (draftMode().isEnabled) return <DraftPreview locale={locale} />
  return <main data-theme={theme} lang={locale} />
}
```

- `cookies()` returns `{ get, has, getAll }` over the request's `Cookie` header. Values are returned
  as sent, minus surrounding whitespace and one layer of quoting; percent-decoding is yours to do,
  because not every cookie is encoded and decoding one that is not throws.
- `headers()` returns a read-only standard `Headers`, so `get`, `has`, and iteration behave exactly
  as they do on a `Request`.
- `draftMode()` reports whether the request carries a valid, signed `__ruvyxa_draft` cookie. See
  [Draft mode](#draft-mode).

### Draft mode

Draft mode is a signed cookie, not a present one. Set `RUVYXA_DRAFT_SECRET` (at least 32 characters)
in the server's environment — and in `.env` for `ruvyxa dev` — then issue the cookie from an API
route after checking whatever secret your CMS shares with the application:

```ts
// app/api/draft/route.ts
import { clearDraftModeCookie, createDraftModeCookie } from 'ruvyxa/server'

export const GET = async ({ request }: { request: Request }) => {
  const url = new URL(request.url)
  if (url.searchParams.get('token') !== process.env.CMS_PREVIEW_TOKEN) {
    return new Response('Invalid token', { status: 401 })
  }
  const cookie = await createDraftModeCookie({ maxAge: 60 * 60 })
  return new Response(null, { status: 307, headers: { location: '/', 'set-cookie': cookie } })
}

export const DELETE = () =>
  new Response(null, { status: 204, headers: { 'set-cookie': clearDraftModeCookie() } })
```

The cookie value is `v1.<expiry>.<HMAC-SHA256>`. Every host verifies the signature (with
`crypto.subtle`, so it works on Node, Bun, Deno, and edge runtimes) and the expiry before the render
starts. A hand-written cookie, one signed with another secret, or an expired one leaves draft mode
off. With no secret configured draft mode is off for every request, and the server logs a warning
the first time a draft cookie arrives. `createDraftModeCookie()` throws in that case rather than
issuing a cookie nobody will accept. Options: `maxAge` (seconds, default one hour), `sameSite`
(`Lax` by default; `None` for a CMS that previews inside a cross-origin iframe), and `secure`
(default `true`).

### These calls change how the page is cached

Calling any of them tells Ruvyxa the rendered HTML belongs to one visitor. That document is not
stored in the render cache, and on a prerendered strategy it is not written to the ISR cache either.
Nothing is declared and no export is needed — the call is the declaration.

The consequence worth knowing: a page that reads the request renders on every request. If you only
need one cookie for a small part of the page, keeping that part in a `'use client'` island leaves
the rest cacheable.

### Route parameters, from anywhere in the page

`params()` returns the route parameters matched for the page being rendered. A page already receives
them as props; `params()` is for everything _below_ it.

```tsx
// app/[lang]/blog/[slug]/page.tsx
import { params } from 'ruvyxa/server'

function PublishedOn({ date }: { date: Date }) {
  const { lang } = params()
  return <time dateTime={date.toISOString()}>{date.toLocaleDateString(lang as string)}</time>
}

export default function Post() {
  const { slug } = params()
  return (
    <article>
      <PublishedOn date={publishedAt(slug as string)} />
    </article>
  )
}
```

Unlike the three calls above, **this one does not change how the page is cached**. A parameter is
part of the route's identity rather than of who is asking: `/th/blog/hello` renders the same
document for every visitor, so a page that reads its own params stays statically renderable and
keeps its ISR cache entry.

- A segment declared as catch-all arrives as an array, exactly as the matcher produced it.
- A parameter that is not in the route is `undefined`, the same as reading a missing key.
- It works in a page and in an API route handler. A server action is invoked at its own endpoint
  rather than matched against a route pattern, so it has no route parameters and `params()` says so
  rather than returning an empty object — otherwise a mistyped segment name would read as "this
  route has no such parameter."

Inside a `'use client'` component, use `useParams()` from `@ruvyxa/react` instead: the browser has
no request-scoped store to read.

### Calling them outside a request

Both cases throw with a message naming the accessor:

- **At module scope.** Module bodies run at import time, when there is no request. Move the call
  inside the component or handler.
- **During a background ISR revalidation.** A scheduled re-render has no visitor. This is
  deliberate: the alternative is a page built from nobody's session and then cached for everybody.

## On-demand revalidation

`revalidatePath(path)` asks the server to re-render one URL on its next successful request. Call it
from an API route or a server action — the instruction travels back with that handler's response, so
a client that navigates on success cannot arrive before the cache has been cleared.

```ts
// app/api/revalidate/route.ts
import { revalidatePath } from 'ruvyxa/server'

export async function POST({ request }: { request: Request }) {
  const { path } = await request.json()
  revalidatePath(path)
  return Response.json({ revalidated: path })
}
```

The argument is a concrete URL (`/blog/hello`), not a route pattern (`/blog/[slug]`). Every
rendering strategy is covered: the cached document is dropped, and for SSG, ISR, PPR, and CSR the
next request additionally bypasses the HTML the build wrote to disk — otherwise that file would keep
being served. That next successful render also replaces the file, so the revalidation finishes
instead of having to bypass the same stale document for the rest of the process. A build artifact
that does not exist is left absent rather than created. A failed render, or a prerender directory
the server cannot write, keeps the revalidation pending for retry — a server that can never write
one logs a warning as the pending set fills. Revalidating a URL nothing has requested yet is fine
and is the normal webhook case. One request may queue at most 64 distinct URLs, and each URL may
contain at most 2,048 characters. `revalidatePath()` throws when either bound is exceeded; split a
larger batch across requests so no invalidation is silently dropped.

`revalidateTag()` is the sibling call and does a different job:
[it clears tagged cache entries](#invalidate-by-tag-instead-of-by-key), while `revalidatePath()`
re-renders a stored document. Ruvyxa tags a value you cached yourself with `cache().tags(...)`,
which is not a `fetch()` cache tag — there is no `fetch()` cache here for a tag to attach to, and a
tag does not name a route. Clearing the data a page reads does not by itself rewrite HTML the build
already wrote; call `revalidatePath()` when the document has to change.

On a serverless deployment, `revalidatePath` clears the calling function instance and the next
request rewrites the stored document for every later request. A different instance that is already
warm keeps serving its copy until its own TTL expires, which is the bound ISR already has.

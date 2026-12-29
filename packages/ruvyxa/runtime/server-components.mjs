/**
 * Turning a route's server-components graph into a document.
 *
 * A React Server Components render is two passes over two module graphs that
 * never share a React instance:
 *
 *   1. The **server graph**, compiled with the `react-server` export condition,
 *      runs the page and its layouts and emits a *Flight payload* — a
 *      serialised element tree in which every `'use client'` component appears
 *      as a reference id rather than as code.
 *   2. The **SSR pass**, running here with the ordinary React, reads that
 *      payload, resolves each reference to the real browser module, and renders
 *      the whole thing to HTML so the first paint is a page rather than an empty
 *      shell.
 *
 * The same payload is then inlined into the document, and the browser repeats
 * step 2 against the same references. That is what makes hydration match: both
 * realms decode one payload with one registry, so they cannot disagree about
 * which module an id names.
 *
 * **Why the two graphs can share a process.** Ruvyxa compiles the server graph
 * itself, with `react-server` in the resolver's condition list, so React's
 * server build is linked *into* that bundle. The React this module imports is a
 * different object in the same process, which is exactly the separation RSC
 * requires. The alternative — a worker thread started with
 * `--conditions=react-server` — was measured to work too, and was rejected
 * because it cannot run on the worker runtimes the adapters target, and because
 * bundling React is something this codebase's linker already does for every
 * client bundle it emits.
 *
 * **What lives here and what does not.** This module renders; it does not
 * compile or cache. The bundles it is handed are built and keyed by the host —
 * `worker-pool.mjs` for `ruvyxa dev`, `ruvyxa start`, and the build's
 * prerender pass — because bundle caching and invalidation are already that
 * host's job and a second cache would be a second answer about staleness.
 */

import React from 'react'
import { renderToReadableStream as renderHtmlStream } from 'react-dom/server'

import { RSC_SSR_PACKAGE, clientManifest, serverManifest } from './client-references.mjs'
import { ROUTE_CONTEXT_GLOBAL } from './entry-templates.mjs'
import { installClientReferenceRuntime } from './rsc-client-runtime.mjs'

/**
 * Render one server-components route to HTML plus the payload that produced it.
 *
 * @param {object} options
 * @param {{ flight: (ctx: object, manifest: object, options: object) => Promise<ReadableStream>|ReadableStream }} options.serverModule
 *   The compiled `react-server` bundle for this route.
 * @param {{ id: string }[]} options.references Client modules the server graph
 *   turned into references. Their browser modules must already be registered —
 *   importing the SSR registry bundle is what does that, and the caller does it
 *   because the caller owns the module cache.
 * @param {{ path: string, params: object }} options.ctx Render context.
 * @param {string} options.routePath Route pattern, for the routing context.
 * @param {boolean} [options.html] Also render the payload to HTML. A soft
 *   navigation asks for the payload alone: the browser already has a document,
 *   and rendering markup it will throw away would run the SSR pass for nothing.
 * @param {unknown} [options.formState] What a `useActionState` form posted
 *   without JavaScript returned, for the HTML renderer to replay.
 * @returns {Promise<{ html: string|null, payload: string }>}
 */
export async function renderServerComponents({
  serverModule,
  references,
  ctx,
  routePath,
  html: withHtml = true,
  formState = null,
  tolerateStreamErrors = false,
}) {
  if (typeof serverModule?.flight !== 'function') {
    throw new Error(
      'RUV1862 the server-components bundle exports no flight(); the route was compiled without the react-server entry',
    )
  }

  // A server component that throws reaches `onError` rather than rejecting the
  // stream, so the first error is captured and rethrown once both consumers
  // have finished. Rejecting from inside `onError` would leave the tee's other
  // branch unread and the render hanging.
  let failure = null
  const stream = await serverModule.flight(ctx, flightManifest(references), {
    onError(error) {
      failure ??= error
      return errorDigest(error)
    },
  })

  // One render, two readers: the payload the browser will replay, and the HTML
  // it will hydrate. Rendering twice would run every server component twice and
  // could produce two different trees.
  //
  // A payload-only render reads the stream once. `tee()` on a stream whose
  // second branch is never read buffers every chunk waiting for it, so the
  // branch is not created rather than created and dropped.
  if (!withHtml) {
    const payload = await readStreamText(stream)
    if (failure && (!tolerateStreamErrors || failure.__ruvyxaNotFound)) throw failure
    reportStreamFailure(failure)
    return { html: null, payload, failures: failure ? [failure] : [] }
  }
  const [forHtml, forPayload] = stream.tee()
  const [html, payload] = await Promise.all([
    flightStreamToHtml(forHtml, ctx, routePath, { formState }).catch((error) => {
      throw shellFailure(failure ? [failure] : [], error)
    }),
    readStreamText(forPayload),
  ])
  // Reaching here means the HTML shell rendered: a component that threw before
  // the shell was ready fails `flightStreamToHtml` and never gets this far. So
  // what is left is a `<Suspense>` child that threw after the shell, which
  // React has already answered by writing the switch to the nearest error
  // boundary into both the payload and the markup.
  //
  // A caller serving a request says so and keeps the document: throwing
  // replaced a page that was correct apart from one section with a 500 for the
  // whole page — locally the same route streamed its shell and rendered the
  // boundary, and only the deployed build went blank. A caller *building* the
  // page does not: a static page whose component throws is a broken build, and
  // baking the fallback into a file would ship it.
  if (failure && (!tolerateStreamErrors || failure.__ruvyxaNotFound)) throw failure
  reportStreamFailure(failure)
  return { html, payload, failures: failure ? [failure] : [] }
}

/**
 * What crosses to the browser in place of a server component's error.
 *
 * React sends the digest and nothing else of the error in production, so this
 * is the only way the browser's boundary can tell `notFound()` from a failure.
 */
function errorDigest(error) {
  return error?.__ruvyxaNotFound ? 'RUVYXA_NOT_FOUND' : undefined
}

/**
 * The error a failed shell should be reported as.
 *
 * The HTML pass sees a copy that has been through the payload, which in
 * production has neither the message nor the mark `notFound()` leaves: the log
 * said an error had occurred, and the visitor got 500 instead of 404.
 */
function shellFailure(failures, error) {
  return failures.find((failure) => failure?.__ruvyxaNotFound) ?? failures[0] ?? error
}

/**
 * Report a render failure the caller chose to survive.
 *
 * Behind `RUVYXA_DEBUG`, matching every other tolerated stream error: the page
 * itself shows the error boundary, and a server that logged each one at normal
 * verbosity would fill production logs with what the document already says.
 */
function reportStreamFailure(failure) {
  if (!failure) return
  if (globalThis.process?.env?.RUVYXA_DEBUG) {
    console.error('[ruvyxa] server components render error', failure)
  }
}

/**
 * Render one server-components route as a stream, plus the payload behind it.
 *
 * The streaming half of {@link renderServerComponents}, for a route whose
 * document is produced per request and cached by nobody. Nothing waits for the
 * whole tree: React emits the shell as soon as it is ready and each `Suspense`
 * boundary as it resolves, so a slow server component delays the part of the
 * page that is waiting on it and nothing else.
 *
 * The payload is returned as a *promise* rather than a value because it is only
 * complete when the Flight render is, which is after the caller has already
 * started sending bytes. The host awaits it at the end of the stream and writes
 * the data block then — the browser needs it before hydration, not before the
 * first paint, and hydration cannot begin until the document has been parsed.
 *
 * @returns {Promise<{ stream: ReadableStream, payload: Promise<string> }>}
 */
export async function renderServerComponentsStream({
  serverModule,
  references,
  ctx,
  routePath,
  formState = null,
}) {
  if (typeof serverModule?.flight !== 'function') {
    throw new Error(
      'RUV1862 the server-components bundle exports no flight(); the route was compiled without the react-server entry',
    )
  }
  // A server component that throws after the shell has been sent cannot change
  // the response: the status line is already gone. React writes what it can and
  // reports here, which is the only place left that can log it.
  const failures = []
  const flight = await serverModule.flight(ctx, flightManifest(references), {
    onError(error) {
      failures.push(error)
      return errorDigest(error)
    },
  })
  const [forHtml, forPayload] = flight.tee()
  // `tee()` makes two independent branches, and only one of them had an owner
  // past the happy path: the caller reaches `payload` from a trailer it writes
  // after the last chunk, so a render that times out or a client that
  // disconnects cancelled the HTML reader and left this branch reading forever
  // — retaining the in-progress React render, the un-cancelled branch, and the
  // partial payload for the life of the process. `cancelPayload` is the handle
  // that ends it, and it is why the reader is taken here instead of inside
  // `readStreamText`: a caller holding only the promise cannot release a stream
  // that promise has already locked.
  const payloadReader = forPayload.getReader()
  // The HTML branch, kept reachable. React's SSR pass locks whatever stream it
  // is handed and never lets go of it, and cancelling the *HTML* stream it
  // produces does not travel back here — so with `forHtml` passed straight in,
  // no code path in this process could cancel that branch. The tee forwards a
  // cancel to its source only once **both** branches are cancelled, which made
  // the release below unreachable in practice: the Flight source stayed
  // subscribed, and with it the React render it was still feeding.
  //
  // Reading it through a reader we hold and relaying into a stream React may
  // lock instead costs one pass-through and buys the handle back.
  const htmlReader = forHtml.getReader()
  const releaseHtmlBranch = (reason) => {
    htmlReader.cancel(reason).catch(() => {
      // Already closed or errored; the branch is released either way. Never
      // awaited, for the same tee reason `cancelPayload` documents below.
    })
  }
  const htmlSource = new ReadableStream({
    async pull(controller) {
      const { done, value } = await htmlReader.read()
      if (done) {
        controller.close()
        return
      }
      controller.enqueue(value)
    },
    cancel(reason) {
      releaseHtmlBranch(reason)
    },
  })
  // Started now, awaited by the caller at the end. Not awaited here: the point
  // of this function is to return before the render has finished.
  const payload = readReaderText(payloadReader)
  // Owned in every outcome. `payload` is handed back for the trailer to await
  // and must still reject for that caller, so this attaches a handler rather
  // than replacing the promise: an abandoned rejection is otherwise an
  // unhandled rejection, and this process has no `unhandledRejection` handler
  // to survive one. Reported rather than discarded — a swallowed failure here
  // is a hidden one.
  payload.catch((error) => {
    console.error('[ruvyxa] server components payload stream failed', error)
  })
  const stream = await flightStreamToHtmlStream(htmlSource, ctx, routePath, { formState }).catch(
    (error) => {
      throw shellFailure(failures, error)
    },
  )
  return {
    stream,
    payload,
    /**
     * Release the render when the response it belonged to is lost.
     *
     * Safe on the error path precisely because the response is already gone:
     * the partial text is worth nothing to anyone, and cancelling is what lets
     * the tee source — and with both branches cancelled, the React render
     * behind it — be collected. `cancel()` settles a parked `read()`, so
     * `payload` resolves with whatever had arrived instead of hanging.
     *
     * Both branches, not just the payload one, which is what makes the sentence
     * above true rather than aspirational: a tee only forwards a cancel to its
     * source once neither branch wants it, so releasing one of two is releasing
     * nothing. Its name is still the payload's because that is the branch with
     * no other owner — the HTML branch is abandoned here only because reaching
     * this at all means the response carrying it is gone.
     *
     * The promise `cancel()` *returns* is a different matter, and awaiting it
     * is what this used to get wrong. `tee()` gives both branches one shared
     * cancel promise and settles it only once both have been cancelled, so
     * releasing this branch while the HTML branch was still owned awaited a
     * promise nothing later could settle — a caller that cancelled the payload
     * first hung forever. The cancellation itself is not deferred: `cancel()`
     * closes this branch and settles its parked `read()` before returning. So
     * the branch is released either way, and `payload` — which that read
     * resolves — is the signal that it actually drained.
     */
    async cancelPayload(reason) {
      payloadReader.cancel(reason).catch(() => {
        // Already closed or errored; the branch is released either way.
      })
      releaseHtmlBranch(reason)
      await payload.catch(() => {
        // Reported by the handler attached above; a caller releasing the
        // branch is not asking to be told how the render it abandoned ended.
      })
    },
    failures,
  }
}

/**
 * Decode a Flight stream and render it to a full HTML document.
 *
 * The routing context provider is added here rather than in the server graph:
 * `React.createContext` does not exist in the `react-server` build, because a
 * context read is a client concern. The browser entry wraps the decoded element
 * in the same provider with the same value, so the markup matches.
 */
async function flightStreamToHtml(stream, ctx, routePath, { formState = null } = {}) {
  const html = await flightStreamToHtmlStream(stream, ctx, routePath, { complete: true, formState })
  return await readStreamText(html)
}

/**
 * The same render, handed back as a stream instead of a string.
 *
 * The difference is one `await`. `renderToReadableStream` resolves as soon as
 * the shell is ready and keeps emitting as each `Suspense` boundary resolves;
 * waiting for `allReady` throws that away and makes the slowest server
 * component decide when the *first* byte leaves. A caller that can pass bytes
 * through as they arrive should not wait, and a caller that has to produce one
 * string — a prerender writing a file, an ISR entry going into a cache — has no
 * choice, which is what `complete` selects.
 *
 * @param {object} [options]
 * @param {boolean} [options.complete] Wait for every boundary before returning.
 * @param {unknown} [options.formState] What the `useActionState` form on this
 *   page returned when it was posted without JavaScript. React writes a marker
 *   comment beside each such hook and replays the value into the one the post
 *   named, which is how a no-JS submission shows its result. `null` — every
 *   render that is not answering a form post — leaves each hook at its initial
 *   state.
 */
async function flightStreamToHtmlStream(
  stream,
  ctx,
  routePath,
  { complete = false, formState = null } = {},
) {
  // Installed here rather than when this module loads. `__webpack_require__` is
  // how a library decides it is running inside webpack — `sass` reads it and
  // then reaches for `__non_webpack_require__` — so the claim is made only once
  // a render actually needs it, and never in a process that merely imported the
  // server-components pipeline.
  installClientReferenceRuntime()
  // Dynamic, and by a constant rather than a literal, because the package is an
  // optional peer: a project that never writes `serverComponents` must not fail
  // to load this module. It is also why `knip.json` has to be told the
  // dependency is used — nothing static names it anywhere in the tree.
  const { createFromReadableStream } = await import(RSC_SSR_PACKAGE)
  const element = await createFromReadableStream(stream, {
    // The SSR pass renders a payload; it never *acts* on one. A server function
    // in the tree is markup here — React writes the reference into the form and
    // the browser calls it — so reaching this is a bug worth naming rather than
    // a call worth making.
    callServer() {
      throw new Error('RUV1868 a server function was called during the server-side render pass')
    },
    serverConsumerManifest: {
      moduleMap: ssrModuleMap(),
      // Every client module a server-components route reaches is linked into
      // that route's one browser bundle, so a reference names no chunk to fetch
      // and the prefix is never joined to anything.
      moduleLoading: { prefix: '/' },
    },
  })

  const RouteContext = (globalThis[ROUTE_CONTEXT_GLOBAL] ??= React.createContext(null))
  const tree = React.createElement(
    RouteContext.Provider,
    { value: routeContextValue(ctx, routePath) },
    element,
  )

  const htmlStream = await renderHtmlStream(tree, { formState })
  if (complete) await htmlStream.allReady
  return withDoctype(htmlStream)
}

/**
 * The same stream, guaranteed to open with a doctype.
 *
 * React writes one itself when the tree it was handed starts at `<html>`, which
 * a route with a root layout always does — and writes none when it does not, so
 * a document that opens at `<main>` would be served in quirks mode. Only the
 * first chunk is inspected, and only far enough to answer that: prepending
 * unconditionally is what produced two of them.
 */
function withDoctype(stream) {
  const reader = stream.getReader()
  const encoder = new TextEncoder()
  let first = true
  return new ReadableStream({
    async pull(controller) {
      const { done, value } = await reader.read()
      if (done) {
        controller.close()
        return
      }
      if (first) {
        first = false
        const opening = new TextDecoder().decode(value.slice(0, 15)).trimStart().toLowerCase()
        if (!opening.startsWith('<!doctype')) {
          controller.enqueue(encoder.encode('<!doctype html>'))
        }
      }
      controller.enqueue(value)
    },
    cancel(reason) {
      return reader.cancel(reason)
    },
  })
}

/** The context value both the SSR pass and the browser entry provide. */
function routeContextValue(ctx, routePath) {
  return {
    pathname: ctx.path,
    params: ctx.params ?? {},
    route: routePath,
    flight: undefined,
  }
}

/**
 * The manifest React serialises a client reference against.
 *
 * `chunks: []` for every reference, because a server-components route ships one
 * browser bundle containing all of them. An empty list is what tells React to
 * skip `__webpack_chunk_load__` and go straight to the registry — and it is why
 * this feature needs no chunk URLs, no chunk manifest file, and no second
 * static route to serve them from.
 */
function flightManifest(references) {
  return clientManifest(references.map((reference) => ({ id: reference.id, chunks: [] })))
}

/**
 * Run one of a route's server functions and return the payload it produced.
 *
 * It exists here rather than in the generated route module because
 * `callServerFunction` needs the *same* two manifests the page was rendered with: a reply encoded against a
 * different client manifest names references the caller cannot resolve, and the
 * server manifest is what lets an argument carry an action of its own —
 * `remove.bind(null, id)` passed to `<form action={…}>` is the ordinary way
 * that happens.
 *
 * A deployed build could not do this at all until now. `/__ruvyxa/rsc` answered
 * `GET` and refused `POST` with a `405`, so clicking anything wired to a server
 * function on a deployed server-components page threw `Connection closed.` in
 * the browser and left a blank document — while the same page worked under
 * `ruvyxa dev` and `ruvyxa start`.
 *
 * @param {object} options
 * @param {{ callServerFunction: Function }} options.actionModule The compiled
 *   `react-server` action bundle for this route.
 * @param {{ id: string }[]} options.references The route's client references.
 * @param {string} options.reference The `'use server'` id the caller named.
 * @param {string|FormData} options.body What React's `encodeReply` produced.
 * @returns {Promise<string>} The Flight payload the function's return value
 *   encodes to, which may itself contain client references.
 */
/**
 * Run the action a plain form post named, for a browser with no JavaScript.
 *
 * `null` when the post named no action — the ordinary answer for any other form
 * on the page, and the caller then renders the route as it would have without a
 * body.
 *
 * The `formState` half is what makes `useActionState` show its answer without
 * JavaScript: React writes an extra `$ACTION_KEY` field for a form whose action
 * came from that hook, and the value returned here is the token the HTML
 * renderer replays it from. Without it the action runs and the page renders its
 * initial state, which is what a deployed build did — the submission reached a
 * `200` carrying no evidence it had happened.
 */
export async function runRouteFormAction({ actionModule, formData }) {
  if (typeof actionModule?.runFormAction !== 'function') return null
  return await actionModule.runFormAction({ formData, serverManifest: serverManifest() })
}

export async function callRouteServerFunction({ actionModule, references, reference, body }) {
  if (typeof actionModule?.callServerFunction !== 'function') {
    throw new Error(
      'RUV1866 this route was compiled without a server-function bundle, so nothing can be called on it',
    )
  }
  // Same shape as the render path: a function that throws reaches `onError`
  // rather than rejecting the stream, so the first error is captured and
  // rethrown once the payload has been read.
  let failure = null
  const stream = await actionModule.callServerFunction({
    reference,
    body,
    manifest: flightManifest(references),
    serverManifest: serverManifest(),
    options: {
      onError(error) {
        failure ??= error
      },
    },
  })
  const payload = await readStreamText(stream)
  if (failure) throw failure
  return payload
}

/**
 * The map the SSR decoder resolves ids through.
 *
 * `client.edge` looks up `moduleMap[id][exportName]` for names no build can
 * enumerate ahead of time, so both levels answer anything — the same reason
 * `clientManifest` is a Proxy. The metadata it returns is then handed to
 * `__webpack_require__`, which is where the real module comes from.
 */
function ssrModuleMap() {
  return new Proxy(Object.create(null), {
    get(_target, id) {
      if (typeof id !== 'string') return undefined
      return new Proxy(Object.create(null), {
        get: (_inner, name) =>
          typeof name === 'string' ? { id, chunks: [], name, async: false } : undefined,
        has: () => true,
      })
    },
    has: () => true,
  })
}

/** Read a whole `ReadableStream` of bytes as UTF-8 text. */
async function readStreamText(stream) {
  return await readReaderText(stream.getReader())
}

/** The same read, from a reader the caller keeps so it can stop the read. */
async function readReaderText(reader) {
  const decoder = new TextDecoder()
  let text = ''
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    text += decoder.decode(value, { stream: true })
  }
  return text + decoder.decode()
}

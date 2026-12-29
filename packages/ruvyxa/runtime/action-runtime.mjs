/**
 * Shared server-action execution and request validation.
 *
 * Content-type negotiation, payload parsing, CSRF checks, and the call into the
 * action itself.
 *
 * Deliberately free of `node:` imports and of `Buffer`. It is copied verbatim
 * into function bundles next to `serverless-handler.mjs`, including bundles
 * targeting edge runtimes where neither exists.
 *
 * The two cross-site checks come from `origin-policy.mjs`, the generated copy of
 * `@ruvyxa/core/origin-policy`, which
 * `tests/fixtures/origin-policy-conformance.json` holds.
 */

import { fetchSiteIsCrossSite, originIsCrossSite, parseForwardedScheme } from './origin-policy.mjs'
import { requestContext, runWithRequestContext } from './request-context.mjs'

/** Payload encodings a server action accepts. */
const ACTION_CONTENT_TYPES = Object.freeze([
  'application/json',
  'application/x-www-form-urlencoded',
])

/** Set by `@ruvyxa/core/server` (`action-input.ts`) on whatever an action's `schema.parse` throws. */
const ACTION_INPUT_ERROR = Symbol.for('ruvyxa.actionInputError')

/** Stable content-bound action module identity. */
export function actionReferenceId(routeId, source) {
  let hash = 0xcbf29ce484222325n
  for (const byte of new TextEncoder().encode(`${routeId}\0${source}`)) {
    hash ^= BigInt(byte)
    hash = BigInt.asUintN(64, hash * 0x100000001b3n)
  }
  return `a_${hash.toString(16).padStart(16, '0')}`
}

/**
 * Resolve the declared payload encoding, or `null` when it is not supported.
 *
 * Only the media type is compared; parameters such as `; charset=utf-8` are
 * dropped, which is what a browser sends for a plain `<form method="post">`.
 */
function actionContentType(headers) {
  const declared = headers.get('content-type')
  if (typeof declared !== 'string') return null
  const mediaType = declared.split(';')[0]?.trim().toLowerCase()
  return ACTION_CONTENT_TYPES.includes(mediaType) ? mediaType : null
}

/**
 * Whether the request is provably same-origin.
 *
 * A deployed function has no transport peer address to weigh
 * `X-Forwarded-Proto` against, so it cannot consult a trusted-proxy list. It is reachable only through its platform's ingress, so
 * the ingress is the trusted proxy by construction and the header is read as
 * stated. The host comparison is the load-bearing check either way.
 */
function actionOriginIsCrossSite(headers) {
  const host = headers.get('host') ?? ''
  const trustedScheme = parseForwardedScheme(headers.get('x-forwarded-proto'))
  return originIsCrossSite(headers, host, { trustedScheme })
}

/**
 * Reject a request that must not reach an action, or return `null` to proceed.
 *
 * Ordering matches `validate_action_request`: size, then encoding, then the two
 * CSRF checks. `payloadBytes` is the already-measured body length; the caller
 * has to read the body anyway to build the payload.
 */
export function validateActionRequest(headers, payloadBytes, policy = {}) {
  const limit = Number.isFinite(policy.actionLimit) ? policy.actionLimit : 1024 * 1024
  if (payloadBytes > limit) {
    return textResponse(413, 'Action payload is too large')
  }
  if (actionContentType(headers) === null) {
    return textResponse(415, 'Action payload must be JSON or URL-encoded form data')
  }
  if (policy.sameOrigin !== false && actionOriginIsCrossSite(headers)) {
    return textResponse(403, 'Cross-origin action request blocked')
  }
  if (policy.fetchMeta !== false && fetchSiteIsCrossSite(headers)) {
    return textResponse(403, 'Cross-site action request blocked')
  }
  return null
}

/**
 * Validate the raw payload text against its declared encoding.
 *
 * Returns `{contentType, payload}` or `{response}` with the failure to send.
 * An empty JSON body becomes `{}` so a `fetch()` with no body still reaches an
 * action whose input schema has only optional fields — the same allowance the
 * Rust validator makes.
 */
export function validateActionPayload(headers, payloadText) {
  const contentType = actionContentType(headers)
  if (contentType === null) {
    return {
      response: textResponse(415, 'Action payload must declare JSON or URL-encoded form data'),
    }
  }
  const payload = payloadText === '' && contentType === 'application/json' ? '{}' : payloadText
  if (contentType === 'application/json') {
    try {
      JSON.parse(payload)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return { response: textResponse(400, `Action JSON payload is malformed: ${message}`) }
    }
  }
  return { contentType, payload }
}

/**
 * Decode an action payload into the value handed to the action's input schema.
 *
 * A payload that wraps its value under `input` is unwrapped, which is what the
 * client helper sends; a bare object is passed through, which is what a plain
 * HTML form produces.
 */
export function parseActionPayload(payloadText, contentType) {
  // `{ "input": … }` is the envelope the client's JSON call sends, so only a
  // JSON body is unwrapped. A form has no envelope: a field that happens to be
  // named `input` is one field, and unwrapping it replaced the whole submission
  // with that field's string.
  if (contentType === 'application/x-www-form-urlencoded') {
    return Object.fromEntries(new URLSearchParams(payloadText || ''))
  }
  let parsed
  if (contentType === 'application/json') {
    parsed = JSON.parse(payloadText || '{}')
  } else {
    try {
      parsed = JSON.parse(payloadText || '{}')
    } catch {
      return Object.fromEntries(new URLSearchParams(payloadText))
    }
  }
  if (parsed && typeof parsed === 'object' && 'input' in parsed) {
    return parsed.input
  }
  return parsed
}

/**
 * Whether a browser submitted a plain `<form method="post">` and is about to
 * show whatever comes back as the next page.
 *
 * `Sec-Fetch-Mode` answers it outright. Browsers leave that header off on plain
 * HTTP to anything but localhost, so its absence falls back to `Accept`: a form
 * post asks for `text/html`, and `fetch()` asks for everything unless told
 * otherwise.
 */
function isFormNavigation(headers, contentType) {
  if (contentType !== 'application/x-www-form-urlencoded') return false
  const mode = headers.get('sec-fetch-mode')
  if (mode !== null) return mode === 'navigate'
  return (headers.get('accept') ?? '').toLowerCase().includes('text/html')
}

/**
 * The page a submitted form goes back to: the one it was on, else the one the
 * action belongs to.
 *
 * Only a path is ever returned, and never one starting `//`, which a browser
 * reads as another host.
 */
function formReturnPath(headers, requestPath) {
  const local = (url) => `/${url.pathname.replace(/^\/+/, '')}${url.search}`
  const referer = headers.get('referer')
  if (referer !== null && URL.canParse(referer)) {
    const url = new URL(referer)
    if (url.host === headers.get('host') && !url.pathname.startsWith('/__ruvyxa/')) {
      return local(url)
    }
  }
  return local(new URL(`http://localhost/${requestPath.replace(/^\/+/, '')}`))
}

/**
 * Turn what an action returned into the answer its caller can use.
 *
 * A `Response` is the action's own and passes through. A `fetch()` gets the
 * documented JSON envelope. A plain form gets `303 See Other` back to its page:
 * the envelope would otherwise be the page the visitor lands on, and a reload
 * would submit the form again.
 */
function normalizeActionResult(result, invalidated, headers, contentType, requestPath) {
  if (result instanceof Response) return result
  if (isFormNavigation(headers, contentType)) {
    return new Response(null, {
      status: 303,
      headers: { location: formReturnPath(headers, requestPath), 'cache-control': 'no-store' },
    })
  }
  return Response.json({ data: result, invalidated })
}

/**
 * Answer an action whose schema refused its input, and rethrow anything else.
 *
 * A bad field is the caller's mistake, so it is a `400` rather than the `500` a
 * failing handler gets. The schema's message goes to the log only: it was
 * written for a developer and may quote anything it looked at. `JSON.stringify`
 * keeps a caller-written name or value from starting a log line of its own.
 */
function refuseActionInput(error, actionName) {
  if (error?.[ACTION_INPUT_ERROR] !== true) throw error
  console.warn(
    `[ruvyxa] Server action ${JSON.stringify(actionName)} refused its input:`,
    JSON.stringify(error.message),
  )
  return textResponse(400, 'Action input is invalid')
}

/** True when `value` is an exported Ruvyxa action rather than a plain function. */
function isActionExport(value) {
  return typeof value === 'function' && value.ruvyxa?.kind === 'action'
}

/**
 * Execute one server action and return its finished `Response`.
 *
 * The caller supplies the already-imported module so each host keeps its own
 * module-loading strategy: the worker compiles and imports on demand, while a
 * function bundle resolves from a compiled registry.
 *
 * Returns `{response, context}`; `context` is `null` when the named export is
 * not an action.
 */
export async function runAction({
  module,
  actionName,
  payload,
  contentType,
  requestPath,
  headerPairs,
}) {
  const action = module[actionName]
  if (!isActionExport(action)) {
    return {
      response: Response.json({ error: `Action ${actionName} was not found` }, { status: 404 }),
      context: null,
    }
  }

  const input = parseActionPayload(payload, contentType)
  const invalidated = []
  const pairs = Array.isArray(headerPairs) ? headerPairs : []
  const request = new Request(`http://localhost${requestPath}`, {
    method: 'POST',
    headers: pairs,
    body: contentType === 'application/x-www-form-urlencoded' ? payload : JSON.stringify(input),
  })
  const context = requestContext({ headerPairs: pairs, method: 'POST', url: requestPath })
  let result
  try {
    result = await runWithRequestContext(context, () =>
      action(input, {
        request,
        invalidate(key) {
          invalidated.push(key)
        },
      }),
    )
  } catch (error) {
    return { response: refuseActionInput(error, actionName), context }
  }

  // The context travels with the response because this function owns it, and a
  // host that cannot reach it can only settle the part of the request this
  // function chose to hand back. It used to hand back
  // `collectRevalidations(context)` alone, so a deployed build drained
  // `revalidatePath()` from a server action and dropped both `revalidateTag()`
  // and `invalidateCache()` — a mutation that answered 200 while every instance
  // went on serving what the caller believed it had invalidated. Handing over
  // one of the three collectors' output is what made the other two forgettable,
  // so the caller now gets the context and settles all of them.
  return {
    response: normalizeActionResult(
      result,
      invalidated,
      new Headers(pairs),
      contentType,
      requestPath,
    ),
    context,
  }
}

function textResponse(status, message) {
  return new Response(message, {
    status,
    headers: { 'content-type': 'text/plain; charset=utf-8' },
  })
}

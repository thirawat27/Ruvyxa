/**
 * Shared server-action execution and request validation.
 *
 * Server actions used to exist only inside the Rust host: `worker-pool.mjs`
 * carried the execution half and `crates/ruvyxa_dev_server/src/action_security.rs`
 * carried the validation half, and the standalone/serverless handler had
 * neither. A deployed build therefore answered `POST /__ruvyxa/action` with a
 * 404 — every form in the `crud` template, in `examples/demo`, and in the
 * markup `ruvyxa add` generates, silently broke the moment it left `ruvyxa dev`.
 *
 * The fix is one implementation with two callers rather than a third copy, so
 * this module holds the parts that are host-independent: content-type
 * negotiation, payload parsing, CSRF checks, realtime metadata, and the call
 * into the action itself.
 *
 * Deliberately free of `node:` imports and of `Buffer`. It is copied verbatim
 * into function bundles next to `serverless-handler.mjs`, including bundles
 * targeting edge runtimes where neither exists.
 *
 * The validation order and outcomes below deliberately track
 * `validate_action_request` / `validate_action_payload` in
 * `crates/ruvyxa_dev_server/src/action_security.rs`; changing one without the
 * other makes a request that is accepted locally fail in production, or worse,
 * the reverse. `tests/fixtures/framework-endpoint-conformance.json` records
 * that both hosts must serve this endpoint, but not yet the field-by-field
 * table — do not treat it as covering these rules.
 *
 * The two cross-site checks are the exception: they now come from
 * `origin-policy.mjs`, the generated copy of `@ruvyxa/core/origin-policy`, and
 * both languages are held to `tests/fixtures/origin-policy-conformance.json`.
 */

import { fetchSiteIsCrossSite, originIsCrossSite, parseForwardedScheme } from './origin-policy.mjs'
import { requestContext, runWithRequestContext } from './request-context.mjs'

/** Payload encodings a server action accepts. Mirrors `action_content_type`. */
const ACTION_CONTENT_TYPES = Object.freeze([
  'application/json',
  'application/x-www-form-urlencoded',
])

/** Stable content-bound action module identity shared with the native host. */
export function actionReferenceId(routeId, source) {
  let hash = 0xcbf29ce484222325n
  for (const byte of new TextEncoder().encode(`${routeId}\0${source}`)) {
    hash ^= BigInt(byte)
    hash = BigInt.asUintN(64, hash * 0x100000001b3n)
  }
  return `a_${hash.toString(16).padStart(16, '0')}`
}

/** Most channels one action may name, matching the Rust validator. */
const MAX_REALTIME_CHANNELS = 16
/** Longest realtime channel name. */
const MAX_REALTIME_CHANNEL_LENGTH = 128
/** Longest `invalidate()` key retained in realtime metadata. */
const MAX_INVALIDATED_KEY_LENGTH = 256
/** Most `invalidate()` keys retained in realtime metadata. */
const MAX_INVALIDATED_KEYS = 64
/** Longest request path retained in realtime metadata. */
const MAX_REALTIME_PATH_LENGTH = 2048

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
 * `X-Forwarded-Proto` against, so unlike the native host it cannot consult a
 * trusted-proxy list. It is reachable only through its platform's ingress, so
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

/** Wrap a plain action return value in the documented JSON envelope. */
export function normalizeActionResult(result, invalidated) {
  if (result instanceof Response) return result
  return Response.json({ data: result, invalidated })
}

/** True when `value` is an exported Ruvyxa action rather than a plain function. */
function isActionExport(value) {
  return typeof value === 'function' && value.ruvyxa?.kind === 'action'
}

/**
 * Build the realtime metadata a successful action publishes, or `null`.
 *
 * Throws on malformed channel metadata rather than dropping it: a typo in a
 * channel name must fail the action, not silently publish to nobody.
 */
export function actionRealtimeEvent(action, actionName, requestPath, invalidated) {
  const configured = action.ruvyxa?.realtime
  if (!configured) return null
  if (!Array.isArray(configured.channels) || configured.channels.length > MAX_REALTIME_CHANNELS) {
    throw new TypeError(`Action ${actionName} has invalid realtime channel metadata`)
  }
  const channels = configured.channels.map((channel) => {
    if (
      typeof channel !== 'string' ||
      channel.length === 0 ||
      channel.length > MAX_REALTIME_CHANNEL_LENGTH ||
      !/^[A-Za-z0-9:._/-]+$/.test(channel)
    ) {
      throw new TypeError(`Action ${actionName} has invalid realtime channel metadata`)
    }
    return channel
  })
  const pathname = new URL(requestPath, 'http://ruvyxa.local').pathname
  return {
    version: 1,
    type: 'action',
    channels: channels.length > 0 ? channels : [realtimeRouteChannel(pathname)],
    action: actionName,
    path: pathname.slice(0, MAX_REALTIME_PATH_LENGTH),
    invalidated: invalidated
      .filter((key) => typeof key === 'string' && key.length <= MAX_INVALIDATED_KEY_LENGTH)
      .slice(0, MAX_INVALIDATED_KEYS),
  }
}

/** Readable channel for a route, hashed once it would exceed the name limit. */
function realtimeRouteChannel(pathname) {
  const readable = `route:${pathname}`
  if (readable.length <= MAX_REALTIME_CHANNEL_LENGTH) return readable
  let hash = 0xcbf29ce484222325n
  for (const character of pathname) {
    hash ^= BigInt(character.codePointAt(0))
    hash = BigInt.asUintN(64, hash * 0x100000001b3n)
  }
  return `route-hash:${hash.toString(16).padStart(16, '0')}`
}

/**
 * Base64url without `Buffer`.
 *
 * The realtime event travels in a response header, so it has to survive both
 * the Node host and an edge runtime that has no `Buffer`. `TextEncoder` and
 * `btoa` exist in every runtime Ruvyxa targets.
 */
export function encodeRealtimeEvent(event) {
  const bytes = new TextEncoder().encode(JSON.stringify(event))
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')
}

/**
 * Execute one server action and return its finished `Response`.
 *
 * The caller supplies the already-imported module so each host keeps its own
 * module-loading strategy: the worker compiles and imports on demand, while a
 * function bundle resolves from a compiled registry.
 *
 * Returns `{response, revalidate, realtimeEvent}`:
 *
 * - `revalidate` is the list of paths the action passed to `revalidatePath()`,
 *   which each host applies to its own cache.
 * - `realtimeEvent` is the event a successful action publishes, or `null`.
 *
 * **`realtimeEvent` is returned rather than attached to `response`.** It used
 * to leave here as an `x-ruvyxa-realtime-event` header, which is the shape
 * `worker-pool.mjs` needs because its response is serialized across a process
 * boundary to the Rust host, which reads that header and strips it before the
 * response reaches the network. A deployed build has no such reader: the
 * function's response goes straight to the browser, so every server action on
 * a realtime-declaring route published its channel list, its action name, and
 * every key it passed to `invalidate()` to the client. Making the event part
 * of the return value leaves the header where its one consumer is and gives a
 * host with no realtime transport nothing to forget to remove.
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
      realtimeEvent: null,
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
  const result = await runWithRequestContext(context, () =>
    action(input, {
      request,
      invalidate(key) {
        invalidated.push(key)
      },
    }),
  )

  // An action must not be able to forge the framework's own realtime header,
  // so any value it set is dropped. Nothing puts an authentic one back: the
  // event travels in the return value now, and a host that transports it as a
  // header attaches it itself.
  const produced = normalizeActionResult(result, invalidated)
  const headers = new Headers(produced.headers)
  headers.delete('x-ruvyxa-realtime-event')
  const response = new Response(produced.body, {
    status: produced.status,
    statusText: produced.statusText,
    headers,
  })

  const realtimeEvent =
    response.status >= 200 && response.status < 400
      ? actionRealtimeEvent(action, actionName, requestPath, invalidated)
      : null

  // The context travels with the response for the same reason `realtimeEvent`
  // does: this function owns it, and a host that cannot reach it can only
  // settle the part of the request this function chose to hand back. It used to
  // hand back `collectRevalidations(context)` alone, so a deployed build drained
  // `revalidatePath()` from a server action and dropped both `revalidateTag()`
  // and `invalidateCache()` — a mutation that answered 200 while every instance
  // went on serving what the caller believed it had invalidated. Handing over
  // one of the three collectors' output is what made the other two forgettable,
  // so the caller now gets the context and settles all of them.
  return { response, realtimeEvent, context }
}

function textResponse(status, message) {
  return new Response(message, {
    status,
    headers: { 'content-type': 'text/plain; charset=utf-8' },
  })
}

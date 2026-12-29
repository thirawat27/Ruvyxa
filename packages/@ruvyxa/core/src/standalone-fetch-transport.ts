/**
 * The Bun and Deno transport: their native servers, which already speak
 * `Request` and `Response`.
 *
 * `createHandler` *is* a `Request` → `Response` function, so on these two
 * runtimes there is nothing to adapt: no header list to rebuild, no web stream
 * to convert into a Node stream, no body to buffer before the handler can see
 * it. The only runtime-specific piece left is turning a file and a byte range
 * into a body, which is `openStaticBody` below and nothing else.
 */
export function fetchTransport(runtime: 'bun' | 'deno'): string {
  // Neither runtime puts the peer on the `Request` — it arrives as the handler's
  // second argument, which is the whole reason this file never had one to weigh.
  const peerAddress =
    runtime === 'bun'
      ? `// Bun hands \`fetch\` its own \`Server\`, and the peer is asked of it by request.
function peerAddress(request, server) {
  return server?.requestIP?.(request)?.address ?? '';
}`
      : `// Deno's second argument carries the connection the request arrived on.
function peerAddress(_request, info) {
  return info?.remoteAddr?.hostname ?? '';
}`

  const openStaticBody =
    runtime === 'bun'
      ? `// \`Bun.file\` hands the socket a file rather than a copy of its bytes, and a
// slice of one is still a file. This is the path Bun optimizes, and the slice is
// handed over *as a file* rather than as its \`.stream()\`: measured against Bun
// 1.4.0, a sliced \`BunFile\` read through \`.text()\`, \`.bytes()\`, or as a
// response body all give the window, while the same slice's \`.stream()\` served
// by \`Bun.serve\` sends the whole file — a 206 whose body is the entire video,
// which is what a seek would have played. Bun fixed that by 1.4.2, where the
// sliced stream delivers the window, but the floor this server is written
// against is 1.1.26, so the file is still what gets handed over.
//
// Bun leaves a handler's own \`content-range\` and status alone, but only while
// the handler answers the range. When it *declines* one — \`if-range\` naming a
// version this is no longer serving — \`Bun.serve\` applies its own range
// handling and turns the deliberate 200 into a 206 window of the *current*
// file. That is exactly the corrupt resumed download \`if-range\` exists to
// prevent, reintroduced one layer below the decision.
//
// Measured against Bun 1.4.0 and still true on 1.4.2, a 200 carrying \`Range\`:
// a \`BunFile\` body is ranged to 206, and so is that file's own \`.stream()\` —
// Bun recognises its own file stream. A byte array is not ranged, but
// buffering the file is the peak-memory failure the streaming path exists to
// prevent. A stream Bun does not own is not ranged and still streams, so the
// file's stream is handed over through an identity transform. Only requests
// that actually declined a range pay for it; every other response keeps the
// sendfile path.
function openStaticBody(plan) {
  const file = Bun.file(plan.file);
  if (plan.declinedRange) return file.stream().pipeThrough(new TransformStream());
  return plan.partial ? file.slice(plan.partial.start, plan.partial.end + 1) : file;
}`
      : `// A whole file is Deno's own readable, which closes its handle when the
// response is finished or cancelled. A range is read through the Node
// compatibility stream instead: it takes the window as arguments, where
// \`Deno.open\` would need a seek and a limiter around a stream that does not
// know where to stop.
async function openStaticBody(plan) {
  if (plan.partial) {
    const { createReadStream } = await import('node:fs');
    return Readable.toWeb(
      createReadStream(plan.file, { start: plan.partial.start, end: plan.partial.end }),
    );
  }
  return (await Deno.open(plan.file, { read: true })).readable;
}`

  const listen =
    runtime === 'bun'
      ? `// Bun retires an idle connection only when asked to: \`idleTimeout\` arrived in
// Bun 1.1.26 defaulting to ten seconds and has defaulted to 0 — never — since
// 1.1.27. Zero is already on the safe side of the 502 the Node transport raises
// \`keepAliveTimeout\` to avoid, and it is what lets a long streamed response
// stay open, so it is left alone unless an operator asks for a bound. Bun takes
// seconds where Node takes milliseconds, and caps at 255.
const idleSeconds = Number(process.env.RUVYXA_KEEP_ALIVE_TIMEOUT);
const idleTimeout = Number.isFinite(idleSeconds) && idleSeconds > 0
  ? { idleTimeout: Math.min(255, Math.max(1, Math.round(idleSeconds / 1000))) }
  : {};

const servers = LISTEN_HOSTS.map((hostname, index) => listenOn(index, () => Bun.serve({
  port,
  hostname,
  ...idleTimeout,
  fetch: handleRequest,
  // Outside \`handleRequest\`, and therefore outside the one place the security
  // defaults are added to a handler response. The Node transport's equivalent
  // is a \`catch\` inside a request whose \`res\` already carries them, so without
  // this the same build answered its own 500 with seven headers on one runtime
  // and none on another.
  error: (error) => {
    log('error', 'request failed', {
      error: error instanceof Error ? error.message : String(error),
    });
    return withSecurityHeaders(
      new Response('Internal Server Error', {
        status: 500,
        headers: { 'content-type': 'text/plain; charset=utf-8' },
      }),
    );
  },
})));

// Stop accepting, let in-flight responses finish, and leave. \`stop(false)\`
// is the draining form; \`stop(true)\` would cut open responses off, which is
// the failure a graceful shutdown exists to prevent.
function closeServer() {
  return Promise.all(servers.map((server) => server?.stop(false)));
}`
      : `const servers = LISTEN_HOSTS.map((hostname, index) => listenOn(index, () => Deno.serve(
  {
    port,
    hostname,
    // Deno prints a line of its own otherwise; this server's is below.
    onListen: () => {},
    // Outside \`handleRequest\`, for the reason the Bun transport's \`error\` hook
    // gives.
    onError: (error) => {
      log('error', 'request failed', {
        error: error instanceof Error ? error.message : String(error),
      });
      return withSecurityHeaders(
        new Response('Internal Server Error', {
          status: 500,
          headers: { 'content-type': 'text/plain; charset=utf-8' },
        }),
      );
    },
  },
  handleRequest,
)));

// Deno's shutdown already waits for in-flight responses, which is exactly the
// drain the Node transport builds by hand.
function closeServer() {
  return Promise.all(servers.map((server) => server?.shutdown()));
}`

  return `import { Readable, pipeline } from 'node:stream';
import { constants, createDeflate, createGzip } from 'node:zlib';

${peerAddress}

${openStaticBody}

/**
 * Add the security defaults a response has not set for itself.
 *
 * Rebuilt rather than mutated, because \`Response.redirect\` produces immutable
 * headers and the handler returns one for every middleware redirect — setting a
 * header on that throws. \`Set-Cookie\` is carried across explicitly: it is the
 * one header that can legitimately appear more than once, and a session that
 * silently loses its second cookie is not a failure anyone sees in testing.
 */
function withSecurityHeaders(response) {
  if (!SECURITY_HEADERS_ENABLED) return response;
  const missing = Object.entries(DEFAULT_SECURITY_HEADERS).filter(
    ([name]) => !response.headers.has(name),
  );
  if (missing.length === 0) return response;
  const setCookies = response.headers.getSetCookie?.() ?? [];
  const headers = new Headers(response.headers);
  for (const [name, value] of missing) headers.set(name, value);
  if (setCookies.length > 0) {
    headers.delete('set-cookie');
    for (const cookie of setCookies) headers.append('set-cookie', cookie);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function staticResponse(plan, method, headers = new Headers(plan.headers)) {
  if (SECURITY_HEADERS_ENABLED) {
    // Added only where the plan is silent, which is what \`applySecurityHeaders\`
    // does on the Node transport and what \`apply_security_headers\` does on the
    // Axum host. Setting them over the plan agreed with both only because no
    // name collides today — a default that outranked a deliberate per-file
    // header would have been a divergence nobody could see until the day
    // something in \`staticResponsePlan\` set one.
    for (const [name, value] of Object.entries(DEFAULT_SECURITY_HEADERS)) {
      if (!headers.has(name)) headers.set(name, value);
    }
  }
  // A 416 carries no body, and a HEAD asks for the headers of the body it
  // would have received — including its \`content-length\`, which is why the
  // plan's headers are sent unchanged rather than recomputed for an empty one.
  if (plan.status === 416 || plan.status === 304 || method === 'HEAD') {
    return new Response(null, { status: plan.status, headers });
  }
  return new Response(await openStaticBody(plan), { status: plan.status, headers });
}

/**
 * Compress a body of unknown length, sending each chunk as it arrives.
 *
 * \`CompressionStream\` has no way to flush, so it held a streamed page's shell
 * until about 16 KB had accumulated or the page was finished. \`node:zlib\` can,
 * and both runtimes implement it.
 */
function flushedCompression(body, encoding) {
  const options = { flush: constants.Z_SYNC_FLUSH };
  const encoder = encoding === 'gzip' ? createGzip(options) : createDeflate(options);
  pipeline(Readable.fromWeb(body), encoder, (error) => {
    // A visitor who leaves closes the stream early; that is not a failure.
    if (error && error.code !== 'ERR_STREAM_PREMATURE_CLOSE') {
      log('error', 'response stream failed', { error: String(error) });
    }
  });
  return Readable.toWeb(encoder);
}

/**
 * Encode the body if the client asked for it and the payload is worth it.
 *
 * \`CompressionStream\` rather than a runtime-specific encoder: it is the one
 * API both Bun and Deno implement, so these two transports cannot disagree
 * about what a build compresses. The response is rebuilt because its headers
 * may be immutable — every middleware redirect is a \`Response.redirect\` —
 * and \`Set-Cookie\` is carried across by hand for the reason
 * \`withSecurityHeaders\` gives just above.
 */
function withCompression(response, request) {
  const contentType = response.headers.get('content-type');
  const cacheControl = response.headers.get('cache-control');
  if (!isCompressibleType(contentType, cacheControl)) return response;

  const encoding = compressionFor(
    response.status,
    request.method,
    contentType,
    contentLengthOf(response.headers.get('content-length')),
    response.headers.get('content-encoding'),
    cacheControl,
    request.headers.get('accept-encoding'),
  );

  if (!encoding) {
    // Nothing to encode, so the headers are adjusted in place rather than by
    // rebuilding. Constructing a new Response means taking \`response.body\`,
    // and on Bun taking the stream of a sliced \`BunFile\` yields the whole
    // file — which turned every range over a compressible asset into the
    // entire asset behind a 206.
    try {
      response.headers.set('vary', withVaryAcceptEncoding(response.headers.get('vary')));
    } catch {
      // \`Response.redirect\` has immutable headers, and it carries no body for
      // a cache to key wrong, so there is nothing lost by leaving it alone.
    }
    return response;
  }

  const setCookies = response.headers.getSetCookie?.() ?? [];
  const headers = new Headers(response.headers);
  headers.set('vary', withVaryAcceptEncoding(response.headers.get('vary')));
  if (setCookies.length > 0) {
    headers.delete('set-cookie');
    for (const cookie of setCookies) headers.append('set-cookie', cookie);
  }

  // Negotiation said yes but there is nothing to encode. The rebuild still
  // happens so \`Vary\` survives; \`content-encoding\` does not, because an
  // empty body is not gzip.
  if (response.body === null) {
    return new Response(null, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }

  headers.set('content-encoding', encoding);
  // Nothing knows the encoded length until the stream ends, and a stale one
  // would truncate the response at the client.
  headers.delete('content-length');
  const body =
    contentLengthOf(response.headers.get('content-length')) === null
      ? flushedCompression(response.body, encoding)
      : response.body.pipeThrough(new CompressionStream(encoding));
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/**
 * The request as the handler is allowed to see it.
 *
 * Attributed to the peer it arrived from by \`attributeToPeer\`, which the Node
 * transport applies too. Rebuilt rather than mutated: a \`Request\` these
 * runtimes hand a fetch handler does not promise mutable headers, and only
 * \`init.headers\` is replaced, so the body is carried across untouched and
 * unread.
 */
function admissibleRequest(request, peer) {
  const headers = new Headers(request.headers);
  if (!attributeToPeer(headers, peer)) return request;
  return new Request(request, { headers });
}

async function handleRequest(request, connection) {
  const url = new URL(request.url);
  const isRead = request.method === 'GET' || request.method === 'HEAD';

  // Ahead of everything, for the reason the Node transport gives — and through
  // \`withSecurityHeaders\` for the reason it does not have to: the Node
  // transport sets the defaults on \`res\` before it looks at the URL, so every
  // path it answers carries them, while here the only two places they were
  // added were the static and handler responses below. That left this
  // deployment's \`/__ruvyxa/health\` without a single one of them while the
  // identical build on Node, and the same path under \`ruvyxa start\`, carried
  // all seven.
  if (url.pathname === HEALTH_PATH) return withSecurityHeaders(healthResponse(request.method));
  if (url.pathname === METRICS_PATH) {
    const metrics = metricsResponse(request.method, request.headers.get('authorization') ?? '');
    if (metrics) return withSecurityHeaders(metrics);
  }

  const clientFile = isRead ? clientFilePlan(url.pathname, request.headers) : null;
  if (clientFile) return withCompression(await staticResponse(clientFile, request.method), request);

  // The request goes to the handler as it arrived, attributed to its peer
  // rather than to a forwarded identity nothing in front of this server
  // vouched for. Its own \`security.apiLimit\`
  // check reads \`content-length\` and answers 413 before a body is consumed,
  // so there is nothing for this transport to buffer or bound — the Node one
  // buffers only because \`node:http\` gave it a stream and not a \`Request\`.
  const files = publishedFiles();
  const response = await handleAdmitted(
    () => admissibleRequest(request, peerAddress(request, connection)),
    url.pathname,
    isRead,
    files,
  );
  if (files.plan) {
    const headers = new Headers(response.headers);
    return withCompression(await staticResponse(files.plan, request.method, headers), request);
  }
  return withCompression(withSecurityHeaders(response), request);
}

${listen}

let shuttingDown = false;

async function shutdown(reason, exitCode) {
  // A second signal means now. An operator pressing Ctrl-C twice, or a platform
  // escalating, must not be held for a window that exists for a load balancer.
  if (shuttingDown) {
    log('warn', 'shutdown forced', { reason });
    process.exit(exitCode);
  }
  shuttingDown = true;
  log('info', 'draining connections', { reason, delay_ms: DRAIN_DELAY_MS });

  // A request that never finishes must not outlive the platform's own grace
  // period, or the process is SIGKILLed and the drain was pointless.
  const forceExit = setTimeout(() => {
    log('error', 'drain timed out', { detail: 'exiting with requests still open' });
    process.exit(exitCode);
  }, SHUTDOWN_GRACE_MS);
  if (typeof forceExit?.unref === 'function') forceExit.unref();

  // Still listening, and still answering, for this window: the readiness probe
  // reads 503 and stops routing here before the socket goes away.
  if (DRAIN_DELAY_MS > 0) {
    await new Promise((resolve) => setTimeout(resolve, DRAIN_DELAY_MS));
  }
  // A request parked in the queue during a drain would wait for a slot this
  // process is about to stop handing out. Settling them refuses them instead,
  // which is an answer the caller can retry against the next instance.
  admission?.close();

  try {
    await closeServer();
  } catch (error) {
    log('error', 'shutdown failed', { error: String(error) });
  }
  clearTimeout(forceExit);
  log('info', 'shutdown complete');
  process.exit(exitCode);
}

onShutdownSignal(shutdown);

// One route that rejects outside the request's own try/catch would otherwise
// terminate the process and take every other in-flight request down with it. A
// single bad request must not be able to do that, so this is reported and the
// server keeps serving.
process.on('unhandledRejection', (reason) => {
  log('error', 'unhandled promise rejection', { reason: String(reason) });
});

// An uncaught exception is different: the process state after it is undefined,
// so continuing to serve from it is not trustworthy. Drain what is in flight,
// then leave with a non-zero code so the supervisor restarts a clean process.
process.on('uncaughtException', (error) => {
  log('error', 'uncaught exception', {
    error: error instanceof Error ? error.message : String(error),
  });
  void shutdown('uncaught exception', 1);
});

log('info', 'listening on', { runtime: RUVYXA_RUNTIME, url: LISTEN_URL });
`
}

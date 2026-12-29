import {
  DEFAULT_SECURITY_HEADERS,
  documentCacheOptionsSource,
  isrTemporaryCacheDirSource,
  platformDocumentStoreSource,
} from './utils.js'
import { publishedFilesSource } from './standalone-files.js'
import { fetchTransport } from './standalone-fetch-transport.js'
import { onDemandImageSource } from './standalone-images.js'
import { renderSlotSource } from './standalone-render-slots.js'

/**
 * A runtime the standalone server can be emitted for.
 *
 * The three differ only in how a request reaches the program and how a file
 * becomes a response body. Everything between — routing order, cache headers,
 * ISR, security headers, byte ranges — is one shared program text, so the
 * question "does a Bun deployment behave like a Node one" is answered by
 * construction rather than by two implementations that agree today.
 */
export type StandaloneServerRuntime = 'node' | 'bun' | 'deno'

/** Runtime-specific options for the generated standalone HTTP server. */
export interface StandaloneServerOptions {
  /**
   * Store ISR/PPR refreshes in the platform's writable temporary directory.
   * Use this for immutable server bundles such as AWS Amplify compute.
   * @default 'bundle'
   */
  isrCache?: 'bundle' | 'tmp'
  /**
   * The build this program is being emitted from, as
   * `manifest.json`'s `deploy.buildId`.
   *
   * Only `isrCache: 'tmp'` reads it, and only to name the directory it writes
   * to: the host's temporary directory is shared with every other deployment
   * on the machine and with every previous build of this one. Absent, the
   * directory is still per-deployment — it is named from where the bundle was
   * deployed as well — but two builds deployed to the same path share it,
   * which is exactly a redeploy.
   */
  buildId?: string
  /** Validated build runtime policy embedded into the generated server. */
  runtimePolicy?: Readonly<Record<string, unknown>>
  /**
   * Which runtime will execute the emitted program.
   * @default 'node'
   */
  runtime?: StandaloneServerRuntime
  /**
   * Whether the deployment holds the published files beside the server.
   * On-demand images need them, because their sources are read from disk.
   * @default true
   */
  publicFiles?: boolean
}

/**
 * Source for the self-contained HTTP server that the node, bun, deno, aws,
 * railway, and render adapters emit.
 *
 * Wraps the generic Ruvyxa serverless handler in the host's own HTTP server and
 * also serves the publish directory, so the emitted `deploy/<runtime>/` tree
 * runs on any supported host (Docker, PM2, systemd, any PaaS, Bun, Deno)
 * without the ruvyxa CLI or its native binary installed at runtime.
 *
 * Shared rather than duplicated: this file decides request ordering, static
 * fallbacks, and cache headers, and those decisions have to stay identical
 * across every runtime that serves a Ruvyxa build.
 *
 * Bun and Deno both implement `node:http`, and both were served through it
 * until this became runtime-aware. It worked, and it made every request pay for
 * a `Request` being taken apart into a Node request and a `Response` being
 * reassembled from a Node one — on two runtimes whose native server *is* the
 * `Request` → `Response` function the handler already is. They call the handler
 * directly now.
 */
export function standaloneServerSource(options: StandaloneServerOptions = {}): string {
  const runtime = options.runtime ?? 'node'
  const shared = sharedServerSource(options, runtime)
  return runtime === 'node' ? `${shared}${nodeTransport()}` : `${shared}${fetchTransport(runtime)}`
}

/**
 * The half of the program that does not depend on the runtime.
 *
 * Which file a URL names, what it is served as, how long it may be cached,
 * which bytes a range asks for, whether the handler or the publish directory
 * answers first, and what a shutdown budget is. A transport below turns those
 * decisions into bytes on a socket and nothing more.
 */
function sharedServerSource(
  options: StandaloneServerOptions,
  runtime: StandaloneServerRuntime,
): string {
  const temporaryIsrCache = options.isrCache === 'tmp'
  const images = onDemandImageSource(options)

  // A name nothing else on the host answers to.
  //
  // The reasoning, and the deployment it went wrong on, are on
  // [[isrTemporaryCacheDirSource]] rather than here: the three serverless
  // adapters emit the same expression, and this used to be the only one of the
  // four that was right. `here` is this host's spelling of the bundle's own
  // location, which is the half of the identity the build id does not supply.
  const isrCacheDirectory = temporaryIsrCache
    ? isrTemporaryCacheDirSource(options.buildId ?? '', 'here')
    : 'prerenderDir'

  // Created up front and owner-only, because the parent is mode 1777 on Linux:
  // anything may create a name there first, and a file or a symlink planted at
  // a route's cache path would be served as that page and written through on
  // the next refresh. Fail-soft on purpose — a host whose temporary directory
  // cannot be written to still serves every page, because an ordinary ISR write
  // that fails is caught by `persistPrerendered`. Making this fatal would turn a
  // degraded cache into a deployment that does not boot.
  const isrCacheSetup = temporaryIsrCache
    ? `
try {
  mkdirSync(isrCacheDir, { recursive: true, mode: 0o700 });
} catch (error) {
  log('warn', 'isr cache directory unavailable', {
    directory: isrCacheDir,
    error: error instanceof Error ? error.message : String(error),
  });
}

`
    : ''

  return `// First, so application modules see the project's \`.env\` when they load.
import './server-env.mjs';
import { clientAddress, createHandler, logRecord, parseTrustedProxies, prerenderRelativePath } from './serverless-handler.mjs';
import { parseByteRange } from './static-paths.mjs';
import { projectProxy, documentCacheHandler, loadActionModule, loadRouteModule } from './route-modules.mjs';
import { WorkerAdmissionController } from './worker-admission.mjs';
${images.imports}import manifest from './manifest.mjs';
import { AsyncLocalStorage } from 'node:async_hooks';
import { readFileSync, realpathSync, writeFileSync, mkdirSync, statSync } from 'node:fs';${temporaryIsrCache ? "\n// Only the temporary ISR cache needs one: it is what names the directory.\nimport { createHash } from 'node:crypto';" : ''}
// A global on Node and Bun, but on Deno only through this specifier.
import process from 'node:process';
import os from 'node:os';
import path from 'node:path';

const runtimePolicy = ${JSON.stringify(options.runtimePolicy ?? {})};

// The runtime this program was emitted for, reported at startup.
const RUVYXA_RUNTIME = ${JSON.stringify(runtime)};

// The message stays \`listening on\` in both formats because it is a readiness
// signal, not prose: a supervisor, a container healthcheck script, and this
// repository's own conformance harness all wait for those words on stdout.
//
// One object per line for a collector, or the human shape for a terminal. The
// escaping is structural in the first and applied by hand in the second, so a
// value carrying a newline cannot become a record nobody wrote either way; see
// \`logValue\` in serverless-handler.mjs for the request that proved it could.
const LOG_FORMAT = process.env.RUVYXA_LOG_FORMAT === 'json' ? 'json' : 'text';
const log = (level, message, fields) => logRecord(LOG_FORMAT, level, message, fields ?? {});

const here = import.meta.dirname;
const prerenderDir = path.join(here, 'prerender');
const isrCacheDir = ${isrCacheDirectory};
${isrCacheSetup}const publicDir = path.resolve(here, '..', 'public');

${platformDocumentStoreSource()}

${images.setup}const handler = createHandler({
  routes: manifest.routes,
  middleware: runtimePolicy.middleware,
  headers: runtimePolicy.headers,
  redirects: runtimePolicy.redirects,
  rewrites: runtimePolicy.rewrites,
  i18n: manifest.i18n,
  importPage: loadAdmittedModule,
  importApi: loadAdmittedModule,
  importAction: loadActionModule,
  proxy: projectProxy,
  security: runtimePolicy.security,
  logFormat: LOG_FORMAT,
${images.handlerOptions}${documentCacheOptionsSource('platformReadPrerendered', 'platformWritePrerendered')}
  // The project's own not-found page, pre-rendered by the build and carried
  // inline in the manifest: an unmatched URL is answered with the page the
  // application actually wrote, on every host.
  notFoundDocument: manifest.notFoundDocument,
  supportedStrategies: ['ssr', 'ssg', 'csr', 'isr', 'ppr', 'api'],
});

// The headers that state who a request belongs to when something in front of
// this server overwrote them, and that state nothing at all when nothing did.
const FORWARDED_IDENTITY_HEADERS = ['x-forwarded-for', 'x-real-ip'];

const TRUSTED_PROXIES = parseTrustedProxies(runtimePolicy.security?.trustedProxyIps);

/**
 * Whether this connection's own peer may state who the client is.
 *
 * \`createHandler\` scans \`X-Forwarded-For\` from the right and has no peer to
 * weigh it against — a deployed function does not have one. This is a socket
 * server and does: \`ruvyxa start\` has always gated the forwarded chain on the
 * transport peer, and this program did not, so every self-hosted deployment
 * reachable without a header-overwriting proxy in front of it believed whatever
 * the caller typed. One client rotating the header collected a fresh bucket per
 * request from the built-in \`rate\` middleware, the server-action rate limiter,
 * and the action replay guard's per-client quota at once, and poisoned the
 * \`client\` field in the request log so the abuse was invisible afterwards.
 *
 * The rule itself is \`clientAddress\` from serverless-handler.mjs, asked rather
 * than restated: it attributes a request to the rightmost hop that is *not* a
 * trusted proxy, so a peer it declines to attribute is one. A second copy of
 * the prefix matcher here would be a second answer to who may speak for a
 * client, which is the shape this whole module exists to avoid.
 *
 * Loopback is trusted without configuration, matching the native host: a proxy
 * terminating on the same host is the ordinary deployment. Anything else has to
 * be named in \`security.trustedProxyIps\`.
 */
function peerMayStateClientIdentity(peer) {
  // Without this a peer that is not an address at all — a closed socket, a
  // Unix domain socket — would reach the check below, be attributed to nobody,
  // and read as trusted.
  if (!peerIsAddress(peer)) return false;
  return clientAddress(new Headers({ 'x-forwarded-for': peer }), TRUSTED_PROXIES) === 'unknown';
}

/**
 * Whether the transport reported a peer that parses as an address.
 * \`parseTrustedProxies\` drops whatever is not one, so a one-entry result is the
 * proof.
 */
function peerIsAddress(peer) {
  return typeof peer === 'string' && peer.trim() !== '' && parseTrustedProxies([peer]).length === 1;
}

/**
 * Attribute the request to the peer it arrived from, in place.
 *
 * The handler has no socket, so \`clientAddress\` can only name a client that a
 * forwarded header names. Dropping an untrusted peer's headers and stopping
 * there left every direct client reading as \`unknown\` — one shared bucket for
 * the \`rate\` middleware, the server-action limiter, and the replay quota, so
 * one busy client throttled every other. \`ruvyxa start\` keys on the transport
 * peer, and this does what a proxy does to say the same thing: append the peer
 * it actually saw.
 *
 * - A trusted peer's chain is kept and the peer appended, which \`clientAddress\`
 *   then skips as a trusted hop. A trusted peer that sent only \`x-real-ip\` is
 *   left alone: an \`x-forwarded-for\` holding only the proxy would shadow it.
 * - Otherwise whatever the caller wrote is dropped and the peer becomes the
 *   whole chain. A peer that is not an address leaves no chain at all, and
 *   \`clientAddress\` falls through to \`unknown\` — the direction a limiter is
 *   allowed to be wrong in.
 *
 * Returns whether anything changed, so a transport that has to rebuild its
 * \`Request\` to change it can skip that when nothing did.
 */
function attributeToPeer(headers, peer) {
  const stated = FORWARDED_IDENTITY_HEADERS.some((name) => headers.has(name));
  if (stated && peerMayStateClientIdentity(peer)) {
    const chain = headers.get('x-forwarded-for');
    if (chain === null) return false;
    headers.set('x-forwarded-for', chain + ', ' + peer.trim());
    return true;
  }
  for (const name of FORWARDED_IDENTITY_HEADERS) headers.delete(name);
  if (peerIsAddress(peer)) {
    headers.set('x-forwarded-for', peer.trim());
    return true;
  }
  return stated;
}

${publishedFilesSource()}
const DEFAULT_SECURITY_HEADERS = ${JSON.stringify(DEFAULT_SECURITY_HEADERS)};

// \`security.headers: false\` turns these off in \`ruvyxa start\`; this server has
// to agree, or the same project answers with different headers depending on
// which one is serving it.
const SECURITY_HEADERS_ENABLED = runtimePolicy.security?.headers !== false;

// Response compression, which \`ruvyxa dev\` and \`ruvyxa start\` have always
// done and this server did not: a self-hosted deployment sent every document
// and every client bundle uncompressed, so the production build shipped more
// bytes than the development server it was compared against. Set
// RUVYXA_COMPRESSION=0 where a proxy already compresses — doing it twice only
// spends CPU on the smaller machine.
const COMPRESSION_ENABLED = !['0', 'false', 'off'].includes(
  String(process.env.RUVYXA_COMPRESSION ?? '').trim().toLowerCase(),
);

// Below this, the framing and the CPU cost are worth more than the bytes saved.
// Set well under one MTU rather than at the 1 KB that reads like a round
// number: a 400-byte document that gzips to 250 still arrives in one packet
// either way, but a 900-byte one that does not compress costs a second.
// A streamed response has no declared length and is always compressed, because
// there is nothing to compare — that is the SSR and PPR case, where the payload
// is a document and worth encoding anyway.
const COMPRESSION_MIN_BYTES = 256;

// Text-shaped payloads only. Images, video, fonts, and archives are already
// compressed, and running them through gzip reliably makes them larger.
const COMPRESSIBLE_TYPE =
  /^(?:text\\/|application\\/(?:json|javascript|xml|xhtml\\+xml|rss\\+xml|atom\\+xml|ld\\+json|manifest\\+json|wasm)|image\\/svg\\+xml)/i;

/**
 * The types that are never encoded, refused ahead of the allow-list above.
 *
 * The allow-list is a prefix regex, and \`^text\\/\` swallows the one text type
 * that must never be buffered. An SSE response also has no declared length, so
 * the size floor is waived for it too — and Node's default-flush \`gzip\` and
 * \`CompressionStream\` both hold a small write until roughly 16 KB has
 * accumulated or the stream ends. An \`EventSource\` against a self-hosted
 * deployment therefore received nothing while the same route streamed normally
 * under \`ruvyxa start\`, whose tower-http \`DefaultPredicate\` excludes this type.
 * \`application/grpc\` is excluded for the same reason and by the same predicate.
 */
const NON_COMPRESSIBLE_TYPE = /^(?:text\\/event-stream|application\\/grpc)/i;

/**
 * \`no-transform\` as a directive rather than as a substring, so it cannot be
 * matched inside some other directive's value.
 */
const NO_TRANSFORM = /(?:^|,)\\s*no-transform\\s*(?:$|,|;)/i;

/**
 * Whether this payload may be encoded at all.
 *
 * Answers the \`Vary\` question as well as the compression one, because they are
 * the same question: a response that will never be encoded must not advertise a
 * variance it does not have.
 */
function isCompressibleType(contentType, cacheControl) {
  if (!COMPRESSION_ENABLED) return false;
  const type = String(contentType ?? '');
  if (NON_COMPRESSIBLE_TYPE.test(type)) return false;
  // The header an application has to say "do not re-encode this" with, which
  // neither host read.
  if (NO_TRANSFORM.test(String(cacheControl ?? ''))) return false;
  return COMPRESSIBLE_TYPE.test(type);
}

/**
 * The content codings a client will accept, as a token to q-value map.
 *
 * \`q=0\` is a refusal rather than a low preference, which is the part a naive
 * \`includes('gzip')\` gets wrong — and the Rust server already reads it that
 * way, so answering differently would make one project compress under
 * \`ruvyxa start\` and not under its own build.
 */
function acceptedEncodings(header) {
  const accepted = new Map();
  for (const part of String(header ?? '').split(',')) {
    const [rawToken, ...parameters] = part.split(';');
    const token = rawToken.trim().toLowerCase();
    if (token === '') continue;
    const quality = parameters
      .map((parameter) => parameter.trim().toLowerCase())
      .find((parameter) => parameter.startsWith('q='));
    accepted.set(token, quality === undefined ? 1 : Number(quality.slice(2)));
  }
  return accepted;
}

/**
 * Which coding to answer with, or null for none.
 *
 * Only what \`CompressionStream\` and \`node:zlib\` both implement, so the three
 * transports cannot diverge on the answer. Brotli is deliberately absent: it
 * has no \`CompressionStream\` format, so supporting it here would mean one
 * runtime compressing better than the other two for the same build.
 */
function negotiateEncoding(acceptEncoding) {
  const accepted = acceptedEncodings(acceptEncoding);
  for (const candidate of ['gzip', 'deflate']) {
    const quality = accepted.get(candidate) ?? accepted.get('*');
    if (quality !== undefined && !(quality === 0)) return candidate;
  }
  return null;
}

/**
 * The coding this response should be sent with, or null to send it as-is.
 *
 * One decision for all three transports and both paths — the static file and
 * the handler's response. A 206 and a 416 are excluded because their byte
 * offsets describe the identity encoding, and a body compressed underneath a
 * \`content-range\` is a range the client cannot use.
 */
function compressionFor(
  status,
  method,
  contentType,
  contentLength,
  contentEncoding,
  cacheControl,
  accept,
) {
  if (method === 'HEAD') return null;
  if (status === 204 || status === 206 || status === 304 || status === 416) return null;
  // Already encoded by whatever produced it; re-encoding would mislabel it.
  if (contentEncoding) return null;
  if (!isCompressibleType(contentType, cacheControl)) return null;
  if (contentLength !== null && contentLength < COMPRESSION_MIN_BYTES) return null;
  return negotiateEncoding(accept);
}

/** \`content-length\` as a number, or null when it is absent or unusable. */
function contentLengthOf(value) {
  const length = Number(value);
  return value === null || value === undefined || !Number.isFinite(length) ? null : length;
}

/** Add \`accept-encoding\` to a \`Vary\` value without dropping what is there. */
function withVaryAcceptEncoding(existing) {
  const present = String(existing ?? '')
    .split(',')
    .map((token) => token.trim())
    .filter((token) => token !== '');
  if (present.some((token) => token.toLowerCase() === 'accept-encoding')) {
    return present.join(', ');
  }
  return [...present, 'accept-encoding'].join(', ');
}

const port = Number(process.env.PORT || 3000);
const host = process.env.HOST || '0.0.0.0';
// \`localhost\` is two addresses, and a client may try either first.
const LISTEN_HOSTS = host === 'localhost' ? ['127.0.0.1', '::1'] : [host];
const LISTEN_URL = \`http://\${host === '0.0.0.0' ? 'localhost' : host}:\${port}\`;

/** Start one listener. Only the first is required: a machine may lack IPv6. */
function listenOn(index, start) {
  try {
    return start();
  } catch (error) {
    if (index === 0) throw error;
    log('warn', 'address unavailable', { host: LISTEN_HOSTS[index], error: String(error) });
    return null;
  }
}

function positiveNumber(name, fallback) {
  const raw = Number(process.env[name]);
  return Number.isFinite(raw) && raw > 0 ? raw : fallback;
}

// How long in-flight work may finish after a shutdown signal. Platforms send
// SIGTERM and then SIGKILL after their own grace period (commonly 30s), so
// this stays under the usual floor.
const SHUTDOWN_GRACE_MS = positiveNumber('RUVYXA_SHUTDOWN_GRACE', 25_000);

/**
 * How long the process keeps listening, and serving, after a shutdown signal
 * before it stops accepting new connections.
 *
 * Closing the socket the instant the signal lands makes the draining status
 * unreachable: a readiness probe opens a new connection and is refused, so the
 * one answer that tells an orchestrator to stop routing here never arrives.
 * Everything it sends while it is still deregistering then fails in a browser
 * instead of being retried against another instance — which is the failure a
 * drain exists to prevent, and it happened on every self-hosted deployment.
 *
 * The process serves normally for the whole window; only the readiness answer
 * changes. Capped at half of SHUTDOWN_GRACE_MS so in-flight work keeps a budget
 * of its own however the two are configured, and RUVYXA_DRAIN_DELAY=0 closes
 * straight away, which is right where nothing is load-balancing this process.
 */
const DRAIN_DELAY_MS = Math.min(
  process.env.RUVYXA_DRAIN_DELAY?.trim() === '0'
    ? 0
    : positiveNumber('RUVYXA_DRAIN_DELAY', 5_000),
  SHUTDOWN_GRACE_MS / 2,
);

/**
 * How long the handler may take to produce a response.
 *
 * A route whose render never settles has nothing to stop it here. On
 * \`ruvyxa start\` the same render is a worker round-trip the native host bounds
 * at \`RUVYXA_WORKER_TIMEOUT_MS\` (30s), and on a serverless adapter the platform
 * bounds the invocation — this is the only host where a hung render holds its
 * connection, its memory, and whatever it was waiting on for as long as the
 * process lives. One such route under ordinary traffic is a slow leak that ends
 * as an out-of-memory kill with no error in the log.
 *
 * The default matches the native host so one project is bounded the same way
 * under \`ruvyxa start\` and under its own build. \`RUVYXA_RENDER_TIMEOUT=0\` turns
 * it off for a deployment that genuinely renders longer than this and knows it.
 */
const RENDER_TIMEOUT_MS = process.env.RUVYXA_RENDER_TIMEOUT?.trim() === '0'
  ? 0
  : positiveNumber('RUVYXA_RENDER_TIMEOUT', 30_000);

/**
 * Run the handler, and give up on it after {@link RENDER_TIMEOUT_MS}.
 *
 * Bounds the wait for the \`Response\`, never the body behind it. A streamed
 * document and a server-sent-event stream both resolve their \`Response\` as soon
 * as the headers are known and then write for as long as they like, so this
 * cannot cut one short — which is why it is a render timeout and not a request
 * timeout.
 *
 * The handler is not cancellable, so the losing promise keeps running; its
 * rejection is swallowed here rather than left to surface later as an unhandled
 * rejection about a request nobody is waiting for any more.
 *
 * \`503\` rather than \`500\`: the render did not fail, this server stopped
 * waiting for it, and a caller that retries may well be served. \`Retry-After\`
 * says so in the one place a proxy reads.
 */
/**
 * How many renders may run at once, and how many may wait.
 *
 * Nothing bounded this. Every request that arrived got a render started for it,
 * so a burst larger than the machine turned into a heap holding every in-flight
 * render at once — and the failure is not a slow server, it is an
 * out-of-memory kill that takes the requests already nearly finished down with
 * the ones that caused it. \`ruvyxa start\` has never had that problem: its
 * render worker bounds itself with this same controller.
 *
 * The width is the core count rather than a large fixed number, because a render
 * is CPU-bound and admitting more than the machine can run only slows down the
 * ones already going. Four waiters per slot absorbs an ordinary burst; past that
 * a caller is told to come back rather than being parked on memory this process
 * would have to keep. Both are the worker pool's numbers, for the worker pool's
 * reasons.
 *
 * \`RUVYXA_MAX_CONCURRENCY=0\` turns admission off for a deployment that has
 * something else in front of it doing this.
 */
const MAX_CONCURRENT_RENDERS = process.env.RUVYXA_MAX_CONCURRENCY?.trim() === '0'
  ? 0
  : positiveNumber(
      'RUVYXA_MAX_CONCURRENCY',
      // \`availableParallelism\` is the container's share where it exists, which
      // is the number that matters; \`cpus()\` reports the host's on some of them.
      Math.max(2, Math.min(8, (os.availableParallelism?.() ?? os.cpus().length) || 2)),
    );
const MAX_QUEUED_RENDERS = positiveNumber('RUVYXA_MAX_QUEUE', MAX_CONCURRENT_RENDERS * 4 || 1);

const admission =
  MAX_CONCURRENT_RENDERS === 0
    ? null
    : new WorkerAdmissionController({
        maxConcurrentRequests: Math.trunc(MAX_CONCURRENT_RENDERS),
        maxQueuedRequests: Math.trunc(MAX_QUEUED_RENDERS),
      });

/**
 * Liveness and readiness for this process.
 *
 * Answered before routing and before admission, because a probe must not queue
 * behind the renders it exists to report on: a server whose health check waits
 * for a slot reports "unhealthy" exactly when it is merely busy, and the
 * orchestrator restarts a process that was working.
 *
 * \`200\` while serving and \`503\` once a drain has begun. That ordering is the
 * point — an orchestrator still routing to a process that has stopped accepting
 * sends it work it can only refuse, and this is the only thing that tells it in
 * time.
 *
 * Deliberately incurious: a status and the runtime that answered, nothing more.
 * This is a public path on a deployed server, and in-flight counts and queue
 * depth are a load oracle for anyone willing to ask often enough. The native
 * host answers the same path the same way; the two are held to
 * \`tests/fixtures/framework-endpoint-conformance.json\`.
 */
const HEALTH_PATH = '/__ruvyxa/health';

/**
 * Prometheus text exposition, off unless an operator turns it on.
 *
 * These are the numbers \`/__ruvyxa/health\` deliberately withholds — how many
 * renders are running, how deep the queue is, how many callers have been
 * refused. That is a load oracle for anyone willing to ask often enough, which
 * is why it is behind a bearer token rather than beside the public probe, and
 * why an unset token answers \`404\` rather than \`401\`: a deployment that never
 * turned metrics on should not advertise that the path exists.
 */
const METRICS_PATH = '/__ruvyxa/metrics';
const METRICS_TOKEN = (process.env.RUVYXA_METRICS_TOKEN ?? '').trim();
const STARTED_AT = Date.now();
let renderTimeouts = 0;

/**
 * Compare a presented token with the configured one without leaking where they
 * first differ.
 *
 * A \`===\` on secrets returns as soon as two bytes disagree, so the time it
 * takes says how long a guessed prefix was — enough to recover a token one byte
 * at a time from a few thousand requests. Length is compared first and does
 * leak, which is the accepted shape of this check everywhere it appears.
 */
function tokenMatches(presented) {
  if (presented.length !== METRICS_TOKEN.length) return false;
  let difference = 0;
  for (let index = 0; index < presented.length; index += 1) {
    difference |= presented.charCodeAt(index) ^ METRICS_TOKEN.charCodeAt(index);
  }
  return difference === 0;
}

/**
 * Takes a method and a credential rather than a \`Request\`, the way
 * \`healthResponse\` takes a method.
 *
 * The Node transport has no \`Request\` at this point and used to build one to
 * ask — which was harmless while only the header was read and stopped being so
 * once the verb mattered: \`new Request(url, { method })\` throws a \`TypeError\`
 * for CONNECT and TRACE, so a probe using either would have become a 500 on
 * that transport and a 405 on the other two.
 */
function metricsResponse(method, authorization) {
  // Not configured: the path does not exist, as far as anyone asking can tell.
  // Checked before the verb, so an unset token answers a POST the same 404 it
  // answers a GET rather than admitting the path is there to be scraped.
  if (METRICS_TOKEN === '') return null;

  // The path exists and this verb does not, which is the same thing
  // \`/__ruvyxa/health\` answers 405 to say. Falling through to routing told an
  // operator who had pointed a scraper at it with the wrong method that the
  // endpoint was never deployed. Before the token check on purpose: an
  // unauthorised GET already answers 401, so a 405 here reveals nothing a
  // caller could not already learn, and answering 401 to a verb this endpoint
  // will never serve would send them looking for a credential instead.
  if (method !== 'GET' && method !== 'HEAD') {
    return new Response('Method Not Allowed', {
      status: 405,
      headers: {
        allow: 'GET, HEAD',
        'content-type': 'text/plain; charset=utf-8',
        'cache-control': 'no-store',
      },
    });
  }

  const presented = authorization.startsWith('Bearer ') ? authorization.slice(7).trim() : '';
  if (!tokenMatches(presented)) {
    return new Response('Unauthorized', {
      status: 401,
      headers: {
        'www-authenticate': 'Bearer',
        'content-type': 'text/plain; charset=utf-8',
        'cache-control': 'no-store',
      },
    });
  }

  const snapshot = admission?.snapshot() ?? null;
  const lines = [
    '# HELP ruvyxa_build_info The runtime this deployment was emitted for.',
    '# TYPE ruvyxa_build_info gauge',
    \`ruvyxa_build_info{runtime="\${RUVYXA_RUNTIME}"} 1\`,
    '# HELP ruvyxa_uptime_seconds Seconds since this process began serving.',
    '# TYPE ruvyxa_uptime_seconds gauge',
    \`ruvyxa_uptime_seconds \${Math.floor((Date.now() - STARTED_AT) / 1000)}\`,
    '# HELP ruvyxa_render_timeouts_total Renders abandoned at RUVYXA_RENDER_TIMEOUT.',
    '# TYPE ruvyxa_render_timeouts_total counter',
    \`ruvyxa_render_timeouts_total \${renderTimeouts}\`,
    '# HELP ruvyxa_draining Whether a shutdown signal has arrived.',
    '# TYPE ruvyxa_draining gauge',
    \`ruvyxa_draining \${shuttingDown ? 1 : 0}\`,
  ];
  // Absent rather than zero when admission is off: a scrape that reported
  // "0 renders running, 0 queued" for a server with no limiter would read as a
  // healthy idle process rather than as an unbounded one.
  if (snapshot) {
    lines.push(
      '# HELP ruvyxa_renders_active Renders holding a slot right now.',
      '# TYPE ruvyxa_renders_active gauge',
      \`ruvyxa_renders_active \${snapshot.activeRequests}\`,
      '# HELP ruvyxa_renders_queued Requests waiting for a slot.',
      '# TYPE ruvyxa_renders_queued gauge',
      \`ruvyxa_renders_queued \${snapshot.queuedRequests}\`,
      '# HELP ruvyxa_renders_max_concurrent Configured render concurrency.',
      '# TYPE ruvyxa_renders_max_concurrent gauge',
      \`ruvyxa_renders_max_concurrent \${snapshot.maxConcurrentRequests}\`,
      '# HELP ruvyxa_renders_max_queued Configured queue depth.',
      '# TYPE ruvyxa_renders_max_queued gauge',
      \`ruvyxa_renders_max_queued \${snapshot.maxQueuedRequests}\`,
      '# HELP ruvyxa_renders_rejected_total Requests refused because the queue was full.',
      '# TYPE ruvyxa_renders_rejected_total counter',
      \`ruvyxa_renders_rejected_total \${snapshot.rejectedRequests}\`,
    );
  }
  return new Response(lines.join('\\n') + '\\n', {
    status: 200,
    headers: {
      'content-type': 'text/plain; version=0.0.4; charset=utf-8',
      'cache-control': 'no-store',
    },
  });
}

function healthResponse(method) {
  // The path exists; this verb does not. A 404 here would say the endpoint is
  // absent, which is what the native host answers 405 to avoid — see the
  // method-dispatch rules the three hosts already share.
  if (method !== 'GET' && method !== 'HEAD') {
    return new Response('Method Not Allowed', {
      status: 405,
      headers: {
        allow: 'GET, HEAD',
        'content-type': 'text/plain; charset=utf-8',
        'cache-control': 'no-store',
      },
    });
  }
  const status = shuttingDown ? 503 : 200;
  const headers = {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  };
  if (shuttingDown) headers['retry-after'] = '1';
  const body =
    JSON.stringify({ status: shuttingDown ? 'draining' : 'ok', host: RUVYXA_RUNTIME }) + '\\n';
  // A HEAD asks for the headers of the body it would have received, so the
  // status still says whether this process is taking traffic.
  return new Response(method === 'HEAD' ? null : body, { status, headers });
}

/** The answer to a request this server has decided not to start. */
function overloaded(reason) {
  log('warn', 'refused', { reason });
  return new Response('Service Unavailable', {
    status: 503,
    headers: {
      'content-type': 'text/plain; charset=utf-8',
      'retry-after': '1',
      'cache-control': 'no-store',
    },
  });
}

${renderSlotSource()}
const RENDER_TIMED_OUT = Symbol('ruvyxa.renderTimedOut');

async function handleWithTimeout(request, files) {
  if (RENDER_TIMEOUT_MS === 0) return handler(request, files);

  let expire;
  const deadline = new Promise((resolve) => {
    expire = setTimeout(() => resolve(RENDER_TIMED_OUT), RENDER_TIMEOUT_MS);
  });
  // A rejection is carried rather than thrown, so that losing the race cannot
  // leave it unhandled: the request that would have caught it has already been
  // answered by the time it arrives.
  const rendered = handler(request, files).then(
    (response) => ({ response }),
    (error) => ({ error }),
  );

  try {
    const settled = await Promise.race([rendered, deadline]);
    if (settled === RENDER_TIMED_OUT) {
      renderTimeouts += 1;
      return overloaded(
        \`render timed out after \${RENDER_TIMEOUT_MS}ms: \${new URL(request.url).pathname}\`,
      );
    }
    if ('error' in settled) throw settled.error;
    return settled.response;
  } finally {
    clearTimeout(expire);
  }
}

// SIGTERM is what an orchestrator sends and SIGINT is what an operator sends.
// Registered one at a time inside a try: Deno on Windows supports only a subset
// of POSIX signals and throws on the rest, and losing SIGINT because SIGTERM
// could not be registered would leave the process unstoppable from a terminal.
function onShutdownSignal(handle) {
  for (const signal of ['SIGTERM', 'SIGINT']) {
    try {
      process.on(signal, () => handle(\`received \${signal}\`, 0));
    } catch {
      // this runtime and platform do not deliver that signal
    }
  }
  // \`ruvyxa start\` holds this pipe open where it cannot become this process, so
  // its closing means the command is gone.
  if (process.env.RUVYXA_STOP_ON_STDIN_CLOSE === '1') {
    let gone = false;
    const stop = () => {
      if (!gone) handle('ruvyxa start exited', 0);
      gone = true;
    };
    // \`end\` rather than \`close\`, which Deno does not emit here.
    process.stdin.on('end', stop).on('error', stop).resume();
  }
}

`
}

/**
 * The Node transport: `node:http`, and the request and response objects it
 * gives us.
 *
 * Deliberately not written as a `fetch` handler wrapped in an adapter. On Node
 * that shape means every static file is read into a web stream and piped back
 * out through a Node one, and every response header is copied twice. The
 * transport is where a runtime's own strengths belong; the decisions above are
 * where they do not.
 */
function nodeTransport(): string {
  return `import { createServer } from 'node:http';
import { createReadStream } from 'node:fs';
import { createServer as createSocketServer } from 'node:net';
import { Readable } from 'node:stream';
import { constants, createDeflate, createGzip } from 'node:zlib';

/**
 * Insert the encoder for \`encoding\` between a body and the response.
 *
 * \`node:zlib\` rather than \`CompressionStream\` because this transport already
 * works in Node streams end to end, and routing a file through a web stream and
 * back is the copying the transport exists to avoid. The *decision* is shared
 * with the other two runtimes; only the mechanism is Node's.
 *
 * \`flush\` sends each chunk as it arrives. An encoder otherwise holds small
 * writes until it has about 16 KB, so a streamed page's shell waited for the
 * slowest part of the page. A file has nothing to wait for and compresses
 * better without it.
 */
function pipeCompressed(source, res, encoding, flush) {
  const options = flush ? { flush: constants.Z_SYNC_FLUSH } : {};
  const encoder = encoding === 'gzip' ? createGzip(options) : createDeflate(options);
  // The status and headers are already committed, so a failure here can only
  // become a dropped connection — but unhandled it would take the process down.
  encoder.on('error', (error) => {
    log('error', 'response compression failed', { error: String(error) });
    res.destroy(error);
  });
  res.on('close', () => encoder.destroy());
  source.pipe(encoder).pipe(res);
}

function applySecurityHeaders(res) {
  if (!SECURITY_HEADERS_ENABLED) return;
  for (const [name, value] of Object.entries(DEFAULT_SECURITY_HEADERS)) {
    if (!res.hasHeader(name)) res.setHeader(name, value);
  }
}

// The largest body any endpoint of this deployment may accept.
//
// The body is buffered here before the handler sees it, so the handler's own
// cap would arrive too late to prevent the allocation — this is where the
// number has to bound the read. What it must *not* do is decide the policy:
// that belongs to \`requestBodyPolicy\` in \`serverless-handler.mjs\`, which is
// per endpoint. \`/__ruvyxa/action\` is bounded by \`security.actionLimit\` and
// \`/__ruvyxa/rsc\` by a fixed \`RSC_ACTION_BODY_LIMIT\`, neither of which a
// project's \`security.apiLimit\` speaks for.
//
// Deriving this from \`apiLimit\` alone meant a project that lowered the bound on
// its own API routes also lowered the transport under an endpoint the framework
// allows: a server-function call sized between the two was answered 413 here,
// before the endpoint that would have accepted it ever ran — and the same
// artifact accepted that call under Bun and Deno, which hand the handler the
// runtime's own \`Request\` and never buffer.
//
// So: the maximum of what any endpoint may allow, which bounds the allocation
// without overriding anyone's limit — every request still meets its own, one
// layer in. What bounds the *number* of buffers is \`MAX_BODY_READS\`, and what
// bounds how long one may take is \`BODY_TIMEOUT_MS\`/\`BODY_IDLE_TIMEOUT_MS\`.
const RSC_ACTION_BODY_LIMIT = 4 * 1024 * 1024;
const configuredLimit = (value, fallback) =>
  Number.isInteger(value) && value > 0 ? value : fallback;
const REQUEST_BODY_LIMIT = Math.max(
  configuredLimit(runtimePolicy.security?.apiLimit, 10 * 1024 * 1024),
  configuredLimit(runtimePolicy.security?.actionLimit, 1024 * 1024),
  RSC_ACTION_BODY_LIMIT,
);

function setResponseHeaders(res, headers) {
  for (const [name, value] of headers.entries()) {
    if (name !== 'set-cookie') res.setHeader(name, value);
  }
  const setCookies = headers.getSetCookie?.() ?? [];
  if (setCookies.length > 0) res.setHeader('set-cookie', setCookies);
}

function sendStatic(req, res, plan, headers = new Headers(plan.headers)) {
  res.statusCode = plan.status;
  setResponseHeaders(res, headers);
  if (plan.status === 416 || plan.status === 304 || req.method === 'HEAD') {
    res.end();
    return;
  }
  const encoding = compressionFor(
    plan.status,
    req.method,
    headers.get('content-type'),
    contentLengthOf(headers.get('content-length')),
    headers.get('content-encoding'),
    headers.get('cache-control'),
    req.headers['accept-encoding'],
  );
  if (encoding) {
    res.setHeader('content-encoding', encoding);
    // The declared length describes the file, not the encoded bytes, and
    // nothing knows the encoded length until the stream ends.
    res.removeHeader('content-length');
  }
  const file = plan.partial
    ? createReadStream(plan.file, { start: plan.partial.start, end: plan.partial.end })
    : createReadStream(plan.file);
  // The response headers are already out, so there is no status left to send:
  // a read that fails here (the file was replaced mid-deploy, a disk error)
  // can only be turned into a broken connection, which is what a truncated
  // body would look like anyway. Without this listener the 'error' event is
  // unhandled and takes the whole process down.
  file.on('error', (error) => {
    log('error', 'static read failed', { error: String(error) });
    res.destroy(error);
  });
  // A client that disconnects mid-download leaves the read stream open;
  // closing it stops the file descriptor and the buffering behind it.
  res.on('close', () => file.destroy());
  if (encoding) {
    pipeCompressed(file, res, encoding, false);
    return;
  }
  file.pipe(res);
}

/** Refused before the body was read: the status and text to answer with. */
class RefusedRequest extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/**
 * How long a body may take to arrive: in total, and between two chunks.
 *
 * The body is read *before* a render slot is asked for (see below), so these
 * are what bound a slow upload now — and nothing did before: the render
 * deadline started once the body had arrived, and Node's own
 * \`requestTimeout\` does not fire reliably (see \`armHandshakeDeadline\`). A
 * client that sent its headers and then trickled, or stopped, held whatever
 * it held for as long as it liked.
 */
const BODY_TIMEOUT_MS = positiveNumber('RUVYXA_BODY_TIMEOUT', 60_000);
const BODY_IDLE_TIMEOUT_MS = positiveNumber('RUVYXA_BODY_IDLE_TIMEOUT', 15_000);

/**
 * How many bodies may be buffering at once.
 *
 * Reading happens outside admission so that an upload still arriving cannot
 * hold a render slot; this is what keeps that from becoming the unbounded heap
 * admission used to prevent. The default is every slot plus every queue
 * place — the number of requests this server is willing to hold at all.
 */
const MAX_BODY_READS = MAX_CONCURRENT_RENDERS === 0
  ? 0
  : positiveNumber('RUVYXA_MAX_BODY_READS', MAX_CONCURRENT_RENDERS + MAX_QUEUED_RENDERS);
let bodyReads = 0;

function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let idle;
    const fail = (error) => {
      cleanup();
      reject(error);
    };
    const timedOut = () => fail(new RefusedRequest(408, 'Request Timeout'));
    const overall = setTimeout(timedOut, BODY_TIMEOUT_MS);
    const armIdle = () => {
      clearTimeout(idle);
      idle = setTimeout(timedOut, BODY_IDLE_TIMEOUT_MS);
    };
    const onData = (chunk) => {
      const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      total += bytes.length;
      if (total > REQUEST_BODY_LIMIT) {
        return fail(new RefusedRequest(413, 'Request body is too large'));
      }
      chunks.push(bytes);
      armIdle();
    };
    const onEnd = () => {
      cleanup();
      resolve(Buffer.concat(chunks));
    };
    function cleanup() {
      clearTimeout(overall);
      clearTimeout(idle);
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', fail);
      req.off('aborted', timedOut);
    }
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', fail);
    req.on('aborted', timedOut);
    armIdle();
  });
}

/** How long a refused upload is read and thrown away before the socket closes. */
const LINGER_MS = 2_000;

/**
 * Answer a request whose body has not been read, then retire the connection.
 *
 * Reusing it would parse the unread bytes as the next request. Closing it at
 * once sends a reset, and a client still uploading loses the answer with it. So
 * the answer goes out whole and the rest is discarded for a bounded time first.
 */
function answerUnread(req, res, status, text) {
  res.statusCode = status;
  res.setHeader('connection', 'close');
  res.setHeader('content-length', Buffer.byteLength(text));
  res.write(text);
  const timer = setTimeout(() => res.end(), LINGER_MS);
  const finish = () => {
    clearTimeout(timer);
    res.end();
  };
  if (req.readableEnded || req.destroyed) return finish();
  req.once('end', finish);
  req.once('close', finish);
  req.resume();
}

/**
 * The URL a request is handed to the application as.
 *
 * Built as origin plus target, never \`new URL(target, base)\`: a target that
 * begins with \`//\` is a scheme-relative URL to the WHATWG parser, so
 * \`GET //attacker.example/x\` became a \`request.url\` on \`attacker.example\` —
 * and every origin check, redirect, and absolute link built from it trusted
 * that host. The Host header is checked to be an authority for the same
 * reason: \`attacker.example/x?\` would otherwise move the path.
 */
const AUTHORITY = /^(?:[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*\\.?|\\[[0-9A-Fa-f:.]+\\])(?::\\d{1,5})?$/;

function requestUrl(req) {
  const host = req.headers.host || 'localhost';
  if (!AUTHORITY.test(host)) throw new RefusedRequest(400, 'Bad Request');
  const target = String(req.url ?? '/');
  if (!target.startsWith('/')) throw new RefusedRequest(400, 'Bad Request');
  // Collapse a run of leading slashes to one, so the target can only ever be a
  // path on this origin.
  return new URL(\`http://\${host}\${target.replace(/^\\/+/, '/')}\`);
}

const server = createServer(async (req, res) => {
  applySecurityHeaders(res);
  try {
    const url = requestUrl(req);
    const isRead = req.method === 'GET' || req.method === 'HEAD';

    // Ahead of everything: a probe that queues behind the renders it exists to
    // report on says "unhealthy" when the server is merely busy.
    if (url.pathname === HEALTH_PATH) {
      const health = healthResponse(req.method);
      res.statusCode = health.status;
      for (const [key, value] of health.headers.entries()) res.setHeader(key, value);
      res.end(req.method === 'HEAD' ? undefined : await health.text());
      return;
    }
    if (url.pathname === METRICS_PATH) {
      // A null answer means no token is configured, so the path falls through
      // to routing and answers whatever an unknown URL answers. Every verb is
      // offered, because the 405 for the ones this endpoint does not serve is
      // decided there rather than by which requests reach it.
      const metrics = metricsResponse(req.method, req.headers.authorization ?? '');
      if (metrics) {
        res.statusCode = metrics.status;
        for (const [key, value] of metrics.headers.entries()) res.setHeader(key, value);
        res.end(req.method === 'HEAD' ? undefined : await metrics.text());
        return;
      }
    }

    // The trust decision is made here, where the peer exists: the headers an
    // untrusted peer wrote are dropped rather than weighed, and the peer itself
    // is what the handler is told — see \`attributeToPeer\`. \`node:http\` has
    // already lowercased every field name and joined repeated field lines with
    // \`", "\`.
    const headers = new Headers();
    for (const [key, value] of Object.entries(req.headers)) {
      if (value) headers.set(key, Array.isArray(value) ? value.join(', ') : value);
    }
    const clientFile = isRead ? clientFilePlan(url.pathname, headers) : null;
    if (clientFile) {
      sendStatic(req, res, clientFile);
      return;
    }
    attributeToPeer(headers, req.socket?.remoteAddress);
    // The body is read *before* a render slot is asked for. It used to be read
    // with the slot in hand, which bounded the buffers by admission — and let a
    // client that sent headers and then trickled its body hold a render slot
    // for as long as it liked, since the render deadline only starts once the
    // body is in. A few stalled uploads answered every page with 503. Now the
    // read has its own deadlines (\`BODY_TIMEOUT_MS\`, \`BODY_IDLE_TIMEOUT_MS\`)
    // and its own cap on how many may buffer at once (\`MAX_BODY_READS\`), and
    // a slot is only ever held by work that can run.
    const requestInit = { method: req.method, headers };
    if (!isRead) {
      if (MAX_BODY_READS !== 0 && bodyReads >= MAX_BODY_READS) {
        const refusal = overloaded(
          \`refused \${url.pathname}: \${MAX_BODY_READS} request bodies already buffering\`,
        );
        for (const [key, value] of refusal.headers.entries()) res.setHeader(key, value);
        answerUnread(req, res, refusal.status, await refusal.text());
        return;
      }
      bodyReads += 1;
      try {
        requestInit.body = await readRequestBody(req);
      } finally {
        bodyReads -= 1;
      }
    }
    const files = publishedFiles();
    const response = await handleAdmitted(
      async () => new Request(url.toString(), requestInit),
      url.pathname,
      isRead,
      files,
    );
    if (files.plan) {
      sendStatic(req, res, files.plan, response.headers);
      return;
    }

    res.statusCode = response.status;
    setResponseHeaders(res, response.headers);

    const contentType = response.headers.get('content-type');
    const cacheControl = response.headers.get('cache-control');
    if (isCompressibleType(contentType, cacheControl)) {
      res.setHeader('vary', withVaryAcceptEncoding(res.getHeader('vary')));
    }
    const encoding = compressionFor(
      response.status,
      req.method,
      contentType,
      contentLengthOf(response.headers.get('content-length')),
      response.headers.get('content-encoding'),
      cacheControl,
      req.headers['accept-encoding'],
    );
    if (encoding) {
      res.setHeader('content-encoding', encoding);
      res.removeHeader('content-length');
    }

    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    if (response.body === null) {
      res.end();
      return;
    }
    // Preserve streaming responses instead of buffering the complete body.
    // This lowers peak memory and lets the first chunk reach the client while
    // an SSR or API stream is still being produced.
    const body = Readable.fromWeb(response.body);
    // Status and headers are already committed by the time a stream fails, so
    // the only honest signal left is to drop the connection. Unhandled, this
    // event would terminate the process and take every concurrent request with
    // it — one aborted download must not be able to do that.
    body.on('error', (error) => {
      log('error', 'response stream failed', { error: String(error) });
      res.destroy(error);
    });
    // Stop producing for a client that has gone away: without this an aborted
    // navigation keeps the render running to completion for nobody.
    res.on('close', () => body.destroy());
    if (encoding) {
      pipeCompressed(body, res, encoding, true);
      return;
    }
    body.pipe(res);
  } catch (error) {
    if (error instanceof RefusedRequest) {
      // Thrown before anything is sent, so the headers are still ours to set.
      res.setHeader('content-type', 'text/plain; charset=utf-8');
      res.setHeader('cache-control', 'no-store');
      answerUnread(req, res, error.status, error.message);
      return;
    }
    log('error', 'request failed', {
      error: error instanceof Error ? error.message : String(error),
    });
    if (!res.headersSent) {
      res.statusCode = 500;
      res.setHeader('content-type', 'text/plain; charset=utf-8');
    }
    res.end('Internal Server Error');
  }
});

// Keep-alive has to outlive the proxy in front of it. Node closes an idle
// connection after 5 seconds by default, while AWS ALB idles at 60 and most
// other managed load balancers sit at or above that. When the proxy believes a
// pooled socket is still good and Node has already begun closing it, the
// request that lands on it fails as a 502 — intermittently, under load, and
// only in production. Staying above the proxy's idle window makes the proxy,
// not the origin, the side that retires a connection.
server.keepAliveTimeout = positiveNumber('RUVYXA_KEEP_ALIVE_TIMEOUT', 65_000);
// Must exceed keepAliveTimeout, or Node can time out the headers of a request
// arriving on a connection it was still willing to keep.
server.headersTimeout = positiveNumber('RUVYXA_HEADERS_TIMEOUT', server.keepAliveTimeout + 5_000);
// The whole request — headers and body — may take no longer than the body's
// own deadline plus the header window. Node's default is five minutes, and
// \`readRequestBody\` is what actually enforces the bound (see below); this is
// the runtime's backstop, set to agree with it rather than to outlast it.
server.requestTimeout = BODY_TIMEOUT_MS + server.headersTimeout;

/**
 * Enforce that header deadline, because Node does not.
 *
 * \`headersTimeout\` is the documented knob for a request that never finishes
 * arriving, and on Node 24 it does not fire: a connection that writes
 * \`GET / HTTP/1.1\\r\\nHost: x\\r\\n\` and then stops is held open indefinitely, with
 * \`requestTimeout\` no better. Measured against a bare \`node:http\` server at
 * every value down to three seconds, so this is the runtime's behaviour rather
 * than anything about this program. Each such connection costs a socket and a
 * parser for as long as the client cares to hold it.
 *
 * Bun retires the same connection on its own, and Deno's server exposes no knob
 * for it — so this is the one transport with both the exposure and a way to
 * close it.
 *
 * Armed only while no request is being served, which is what keeps it from
 * being a request timeout: a slow upload, a long download, a streamed document
 * and a server-sent-event stream all clear it for as long as they run. The idle
 * keep-alive window is \`keepAliveTimeout\`'s, which does fire and is shorter, so
 * a well-behaved client never reaches this at all.
 */
const handshakeDeadlines = new WeakMap();

function clearHandshakeDeadline(socket) {
  const timer = handshakeDeadlines.get(socket);
  if (timer === undefined) return;
  clearTimeout(timer);
  handshakeDeadlines.delete(socket);
}

function armHandshakeDeadline(socket) {
  if (socket.destroyed) return;
  clearHandshakeDeadline(socket);
  const timer = setTimeout(() => socket.destroy(), server.headersTimeout);
  // Never a reason to keep the process alive: nothing is being served.
  if (typeof timer.unref === 'function') timer.unref();
  handshakeDeadlines.set(socket, timer);
}

// Answers still owed per connection. A client may send its next request before
// this one is answered, so "an answer went out" does not mean "nothing is being
// served": arming on every one cut the following response off mid-body.
const openResponses = new WeakMap();

server.on('connection', (socket) => {
  armHandshakeDeadline(socket);
  socket.on('close', () => clearHandshakeDeadline(socket));
});
server.on('request', (request, response) => {
  const { socket } = request;
  clearHandshakeDeadline(socket);
  openResponses.set(socket, (openResponses.get(socket) ?? 0) + 1);
  // Re-armed once every answer is out, because the next request on a keep-alive
  // connection can stall halfway exactly like the first one.
  response.on('close', () => {
    const open = (openResponses.get(socket) ?? 1) - 1;
    openResponses.set(socket, open);
    if (open === 0) armHandshakeDeadline(socket);
  });
});

let shuttingDown = false;

function shutdown(reason, exitCode) {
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
  forceExit.unref();

  // Still listening, and still answering, for this window: the readiness probe
  // reads 503 and stops routing here before the socket goes away.
  const stopAccepting = setTimeout(() => {
    // A request parked in the queue during a drain would wait for a slot this
    // process is about to stop handing out. Settling them refuses them instead,
    // which is an answer the caller can retry against the next instance.
    admission?.close();

    // Stop accepting new connections and wait for in-flight responses. Without
    // this a deploy kills the process outright and every request being served
    // at that moment fails in the user's browser.
    const closed = listeners.map((listener) => new Promise((resolve) => listener.close(resolve)));
    void Promise.all(closed).then(() => {
      clearTimeout(forceExit);
      log('info', 'shutdown complete');
      process.exit(exitCode);
    });

    // Idle keep-alive sockets hold the close callback for as long as
    // keepAliveTimeout, which would make every deploy wait a full minute for
    // connections carrying nothing. Requests in progress are unaffected, and
    // their connections go idle as they finish, so this is asked more than once.
    if (typeof server.closeIdleConnections === 'function') {
      server.closeIdleConnections();
      setInterval(() => server.closeIdleConnections(), 50).unref();
    }
  }, DRAIN_DELAY_MS);
  stopAccepting.unref();
}

onShutdownSignal(shutdown);

// One route that rejects outside the request's own try/catch would otherwise
// terminate the process — Node's default for an unhandled rejection — and take
// every other in-flight request down with it. A single bad request must not be
// able to do that, so this is reported and the server keeps serving.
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
  shutdown('uncaught exception', 1);
});

// A second address hands its sockets to the one HTTP server, which then treats
// them exactly like its own.
const listeners = LISTEN_HOSTS.map((address, index) => {
  if (index === 0) return server;
  const sockets = createSocketServer({ allowHalfOpen: true, noDelay: true }, (socket) =>
    server.emit('connection', socket),
  );
  sockets.on('error', (error) => {
    log('warn', 'address unavailable', { host: address, error: error.message });
  });
  return sockets.listen(port, address);
});

server.listen(port, LISTEN_HOSTS[0], () => {
  log('info', 'listening on', { runtime: RUVYXA_RUNTIME, url: LISTEN_URL });
});
`
}

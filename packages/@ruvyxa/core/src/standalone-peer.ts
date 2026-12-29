/**
 * Who a request belongs to, decided from the connection it arrived on.
 *
 * The program expects `runtimePolicy`, `clientAddress`, and
 * `parseTrustedProxies` in scope. Under `ruvyxa dev` every connection comes
 * from the CLI, which names the browser's address in a header of its own.
 */
export function peerSource(development = false): string {
  const statedPeer = development
    ? `  peer = headers.get('x-ruvyxa-dev-peer') ?? peer;
  headers.delete('x-ruvyxa-dev-peer');
`
    : ''
  return `// The headers that state who a request belongs to when something in front of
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
 * Loopback is trusted without configuration: a proxy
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
${statedPeer}  const stated = FORWARDED_IDENTITY_HEADERS.some((name) => headers.has(name));
  if (stated && peerMayStateClientIdentity(peer)) {
    const chain = headers.get('x-forwarded-for');
    if (chain === null) return ${development};
    headers.set('x-forwarded-for', chain + ', ' + peer.trim());
    return true;
  }
  for (const name of FORWARDED_IDENTITY_HEADERS) headers.delete(name);
  if (peerIsAddress(peer)) {
    headers.set('x-forwarded-for', peer.trim());
    return true;
  }
  return stated;
}`
}

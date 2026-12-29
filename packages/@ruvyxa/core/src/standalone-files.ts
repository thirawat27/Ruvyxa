import {
  CLIENT_BUNDLE_PREFIX,
  FALLBACK_CONTENT_TYPE,
  IMMUTABLE_CACHE_CONTROL,
  PUBLIC_ASSET_CACHE_CONTROL,
  STATIC_CONTENT_TYPES,
} from './utils.js'

/**
 * The part of the standalone server that finds a published file and decides its
 * status, headers, and byte range.
 *
 * Sending the bytes is the transport's half. The emitted code needs
 * `publicDir`, `parseByteRange`, `isCompressibleType`, `path`, `statSync`, and
 * `realpathSync` in scope.
 */
export function publishedFilesSource(): string {
  return `// Serialized from STATIC_CONTENT_TYPES so this server and the Rust one answer
// from the same table; see tests/fixtures/static-asset-conformance.json.
const MIME_TYPES = ${JSON.stringify(STATIC_CONTENT_TYPES)};

/**
 * The name a file answers to, so two spellings of one file count once.
 *
 * \`resolve_public_asset\` compares canonicalized paths for the same reason: on a
 * case-insensitive file system \`logo.png\` and \`logo.PNG\` name one file, and an
 * ambiguity check that counted them twice would refuse a project that only has
 * one image. Used as a key and never as a path to open, so a symlink cannot
 * widen what this server is willing to serve.
 */
function realFilePath(candidate) {
  try {
    return typeof realpathSync.native === 'function'
      ? realpathSync.native(candidate)
      : realpathSync(candidate);
  } catch {
    return candidate;
  }
}

// A decoded request path to a file inside publicDir, or null. \`exact\` leaves
// out the \`.html\` and \`index.html\` spellings, which can be a stored page.
function resolveStaticFile(decoded, exact) {
  const segments = decoded.split('/');
  if (segments.some((part) => /^\\.\\.?$|[\\\\/\\0]/.test(part))) return null;
  const resolved = path.resolve(publicDir, decoded.replace(/^\\/+/, ''));
  if (resolved !== publicDir && !resolved.startsWith(publicDir + path.sep)) return null;
  const candidates = decoded.endsWith('/')
    ? [path.join(resolved, 'index.html')]
    : exact
      ? [resolved]
      : [resolved, path.join(resolved, 'index.html'), resolved + '.html'];
  // Mirror the Rust server's resolve_public_asset: a PNG/JPEG URL still
  // resolves when the build published only the WebP output
  // (image.keepOriginal: false), so the same markup works under \`ruvyxa start\`
  // and under this standalone server.
  if (/\\.(?:png|jpe?g)$/i.test(resolved)) {
    candidates.push(resolved.replace(/\\.(?:png|jpe?g)$/i, '.webp'));
  }
  // And the other direction, which \`resolve_public_asset\` mirrors and this
  // server did not. \`<Image>\` rewrites every source to \`webpUrl(src)\`
  // unconditionally — it has no access to \`image.optimize\` — and
  // \`image.optimize: false\` publishes the source untouched with no \`.webp\`
  // beside it. Without this, every \`<Image>\` on the page 404s on every
  // self-hosted deployment of such a project, invisibly, because \`ruvyxa dev\`
  // and \`ruvyxa start\` both resolve it. The same applies to any source the
  // optimizer skipped.
  //
  // Exactly one source may answer, which is the Rust guard's rule: \`logo.png\`
  // and \`logo.jpg\` beside each other is the collision the build refuses, and a
  // first-hit loop would resolve it by array order and make the two hosts
  // disagree about the same publish directory. Upper-case spellings are
  // candidates because a case-sensitive file system stores \`hero.PNG\` under
  // that name, and are counted once because a case-insensitive one does not.
  if (/\\.webp$/i.test(resolved)) {
    const sources = new Map();
    for (const extension of ['png', 'jpg', 'jpeg', 'PNG', 'JPG', 'JPEG']) {
      const candidate = resolved.replace(/\\.webp$/i, '.' + extension);
      try {
        if (statSync(candidate).isFile()) sources.set(realFilePath(candidate), candidate);
      } catch {
        // no source published under that extension
      }
    }
    if (sources.size === 1) candidates.push(...sources.values());
  }
  for (const candidate of candidates) {
    try {
      const stats = statSync(candidate);
      if (stats.isFile()) return { file: candidate, size: stats.size, modified: stats.mtimeMs };
    } catch {
      // try the next candidate
    }
  }
  return null;
}

/**
 * The validator a revalidation of this file is answered against.
 *
 * Without one, \`cache-control: public, max-age=3600, must-revalidate\` on a
 * public asset is a promise this server cannot keep: the browser comes back
 * after the hour with nothing to ask about, so every image, font, and video is
 * re-sent in full. \`ruvyxa start\` has always answered the same file with an
 * ETag and a 304, so a project got smaller responses from the development
 * command than from its own production build.
 *
 * Weak, and from size and mtime rather than a content hash, for two reasons.
 * The same file is served identity or gzipped depending on what the client
 * accepts, and those are equivalent representations rather than byte-identical
 * ones — which is what a weak validator states. And this server has no
 * fingerprint index in front of it, so hashing a file to decide whether to send
 * it is exactly the work a 304 exists to avoid.
 */
function fileValidator(hit) {
  const modified = Math.floor(hit.modified / 1000);
  return {
    etag: 'W/"' + hit.size.toString(16) + '-' + modified.toString(16) + '"',
    lastModified: new Date(modified * 1000).toUTCString(),
    modified,
  };
}

/**
 * Whether \`if-none-match\` names the version the client already holds.
 *
 * Compared weakly, which is what a revalidation asks for: a \`W/\` prefix on
 * either side is ignored rather than making the comparison fail, and \`*\`
 * matches any existing representation.
 */
function matchesEtag(header, etag) {
  const value = String(header ?? '').trim();
  if (value === '') return false;
  if (value === '*') return true;
  const bare = (candidate) => candidate.trim().replace(/^W\\//, '');
  return value.split(',').some((candidate) => bare(candidate) === bare(etag));
}

/** Whether \`if-modified-since\` already covers this file's modification time. */
function notModifiedSince(header, modified) {
  if (typeof header !== 'string' || header.trim() === '') return false;
  const since = Date.parse(header);
  // Seconds, because that is the resolution the header carries: comparing a
  // millisecond mtime against a second-resolution date makes every file look
  // newer than the copy the client just received.
  return Number.isFinite(since) && modified <= Math.floor(since / 1000);
}

/**
 * Everything about serving one file except the sending of it.
 *
 * Status, every header, and which bytes are wanted, in one object. Reading
 * those bytes is the one part that is a runtime API rather than a decision, so
 * it is the one part a transport below is allowed to answer differently: a
 * second copy of this function is how two runtimes end up disagreeing about a
 * cache lifetime or a content type without anyone noticing.
 *
 * Returns null when no file matches, which is the caller's signal to fall
 * through to routing.
 */
function staticResponsePlan(pathname, requestHeaders, exact) {
  const rangeHeader = requestHeaders.get('range');
  const conditional = {
    ifNoneMatch: requestHeaders.get('if-none-match'),
    ifModifiedSince: requestHeaders.get('if-modified-since'),
    ifRange: requestHeaders.get('if-range'),
  };
  const hit = resolveStaticFile(pathname, exact);
  if (!hit) return null;

  const validator = fileValidator(hit);
  const cacheControl = pathname.startsWith(${JSON.stringify(CLIENT_BUNDLE_PREFIX)})
    ? ${JSON.stringify(IMMUTABLE_CACHE_CONTROL)}
    : ${JSON.stringify(PUBLIC_ASSET_CACHE_CONTROL)};

  // A revalidation is answered before the range is parsed and before the file
  // is opened: a 304 carries no body, so nothing below it has any work to do.
  // \`if-none-match\` wins over \`if-modified-since\` when both are present, which
  // is what RFC 9110 asks of a server that understands both.
  const noneMatch = conditional.ifNoneMatch;
  const fresh =
    typeof noneMatch === 'string' && noneMatch.trim() !== ''
      ? matchesEtag(noneMatch, validator.etag)
      : notModifiedSince(conditional.ifModifiedSince, validator.modified);
  if (fresh) {
    return {
      // No \`content-length\`: it describes the body a 200 would have carried,
      // and declaring it beside an empty one is a framing error the client
      // reads as a truncated response.
      status: 304,
      headers: {
        etag: validator.etag,
        'last-modified': validator.lastModified,
        'cache-control': cacheControl,
      },
      file: hit.file,
      partial: null,
    };
  }

  // Ranges, decided by the same table the Rust server answers. This host and
  // \`ruvyxa start\` serve the same public/ directory, so a video that scrubs
  // under one has to scrub under the other.
  // \`if-range\` makes the range conditional on the client still holding the
  // representation it is continuing. Without it a resumed download assembled
  // bytes from two different versions of the file into one corrupt result --
  // and this server sends both an entity tag and a \`last-modified\`, so clients
  // do send it. A mismatch is not an error: the whole file is the correct
  // answer, and it is how the client learns the file changed underneath it.
  // Same rule as \`requested_range\` on the native host, which serves the same
  // public/ directory.
  const ifRange = String(conditional.ifRange ?? '').trim();
  const rangeStillApplies =
    ifRange === ''
      ? true
      : ifRange.startsWith('"') || ifRange.startsWith('W/')
        ? ifRange.replace(/^W\\//, '') === validator.etag.replace(/^W\\//, '')
        : Date.parse(ifRange) === validator.modified * 1000;
  const range = rangeStillApplies
    ? parseByteRange(rangeHeader ?? '', hit.size)
    : { kind: 'whole' };
  if (range.kind === 'unsatisfiable') {
    return {
      status: 416,
      headers: { 'accept-ranges': 'bytes', 'content-range': 'bytes */' + hit.size },
      file: hit.file,
      partial: null,
    };
  }
  const partial = range.kind === 'partial' ? { start: range.start, end: range.end } : null;

  // Keyed without the leading dot, and lowercased because a file system hands
  // back \`hero.PNG\` exactly as it was written.
  const contentType =
    MIME_TYPES[path.extname(hit.file).slice(1).toLowerCase()] ??
    ${JSON.stringify(FALLBACK_CONTENT_TYPE)};
  const headers = {
    'content-type': contentType,
    'accept-ranges': 'bytes',
    'content-length': String(partial ? partial.end - partial.start + 1 : hit.size),
    // Same cache policy the Rust server applies to the same files: hashed
    // bundles are immutable, everything else from public/ revalidates hourly
    // instead of on every navigation.
    'cache-control': cacheControl,
    // What that revalidation is answered against, on the 200 as well as the
    // 206: a client that resumes a download compares the two.
    etag: validator.etag,
    'last-modified': validator.lastModified,
  };
  if (partial) {
    headers['content-range'] = 'bytes ' + partial.start + '-' + partial.end + '/' + hit.size;
  }
  // Declared for every compressible file, not only the ones actually
  // compressed: a shared cache that stored one client's gzip copy without this
  // would hand it to the next client whether or not that client can read it.
  if (isCompressibleType(contentType, cacheControl)) headers['vary'] = 'accept-encoding';
  return {
    status: partial ? 206 : 200,
    headers,
    file: hit.file,
    partial,
    // A range was asked for and refused, because \`if-range\` named a version
    // this is no longer serving. Recorded rather than inferred downstream:
    // the Bun transport has to know, for the reason written above
    // \`openStaticBody\` there.
    declinedRange: !rangeStillApplies && String(rangeHeader ?? '').trim() !== '',
  };
}

/**
 * The file a browser bundle request names, answered before anything else.
 *
 * Framework paths reach neither the proxy nor the route rules on any host.
 */
function clientFilePlan(pathname, requestHeaders) {
  if (!pathname.startsWith(${JSON.stringify(CLIENT_BUNDLE_PREFIX)})) return null;
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  return staticResponsePlan(decoded, requestHeaders, true);
}

/**
 * Lets the handler answer a request with a published file.
 *
 * The handler decides *whether* — after redirects, the proxy, and rewrites —
 * and gets a response with the file's status and headers and no body. \`plan\`
 * is what the transport then sends, so the bytes never pass through a stream
 * the handler would have to copy.
 */
function publishedFiles() {
  const served = {
    plan: null,
    publicFile(request, pathname, exact) {
      const plan = staticResponsePlan(pathname, request.headers, exact);
      if (!plan) return null;
      served.plan = plan;
      return new Response(null, { status: plan.status, headers: plan.headers });
    },
  };
  return served;
}

/** Whether a read names a published file, so it needs no render slot. */
function namesPublishedFile(pathname) {
  if (!pathname.slice(pathname.lastIndexOf('/') + 1).includes('.')) return false;
  try {
    return resolveStaticFile(decodeURIComponent(pathname), true) !== null;
  } catch {
    return false;
  }
}
`
}

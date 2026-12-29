/**
 * `/__ruvyxa/image` for a self-hosted server: resize a public image to WebP.
 *
 * The same limits and answers as `dynamic_image.rs`, which serves `ruvyxa dev`.
 * `serverless-handler.mjs` has already checked the source path, the width, and
 * the quality against the framework's own bounds.
 */

import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import os from 'node:os'
import { Worker } from 'node:worker_threads'

const MAX_SOURCE_BYTES = 20 * 1024 * 1024
/** Transforms that may wait for a worker before a request is turned away. */
const MAX_WAITING = 256
const MAX_CACHE_ENTRIES = 128
const MAX_CACHE_BYTES = 64 * 1024 * 1024
/** A file younger than this may still be changing within one mtime tick. */
const SETTLE_MS = 2_000
/** How long an idle worker is kept before its memory is given back. */
const WORKER_IDLE_MS = 30_000
const CACHE_CONTROL = 'public, max-age=60, stale-while-revalidate=86400'
const SOURCE_EXTENSION = /\.(?:png|jpe?g|webp)$/i

/** Why an image was refused: the status and text to answer with. */
class ImageFailure extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

const FAILURES = {
  'too-large': [413, 'image exceeds runtime limits'],
  decode: [415, 'image could not be decoded'],
}

/**
 * A bounded set of workers, started when there is work and stopped when idle.
 *
 * Bounded because one transform may hold hundreds of megabytes of pixels.
 */
class ImageWorkers {
  #limit
  #idle = []
  #running = 0
  #waiting = []

  constructor(limit) {
    this.#limit = limit
  }

  /**
   * Run `task` while holding a slot, in the order requests arrived.
   *
   * The source is read inside the task, so a queue of requests holds no files.
   */
  async withSlot(task) {
    if (this.#running < this.#limit) {
      this.#running += 1
    } else {
      if (this.#waiting.length >= MAX_WAITING) throw new ImageFailure(503, 'Service Unavailable')
      await new Promise((resolve) => this.#waiting.push(resolve))
    }
    try {
      return await task()
    } finally {
      // The slot is handed over rather than freed, so nothing can take it
      // between this request and the one that has waited longest.
      const next = this.#waiting.shift()
      if (next) next()
      else this.#running -= 1
    }
  }

  /** @returns {Promise<Uint8Array>} */
  transform(job) {
    const member = this.#idle.pop() ?? this.#start()
    clearTimeout(member.expiry)
    member.worker.ref()
    return new Promise((resolve, reject) => {
      member.settle = (error, image) => {
        member.settle = null
        // An idle worker does not keep the process alive.
        member.worker.unref()
        if (error) reject(error)
        else resolve(image)
      }
      // A worker thread has no origin to name.
      // oxlint-disable-next-line unicorn/require-post-message-target-origin
      member.worker.postMessage(job)
    })
  }

  /**
   * Listeners are attached once, for the worker's whole life: on Node,
   * `removeAllListeners` also removes the ones a Worker receives messages by.
   */
  #start() {
    const member = { worker: new Worker(new URL('./image-worker.mjs', import.meta.url)) }
    const discard = (error) => {
      this.#idle = this.#idle.filter((other) => other !== member)
      clearTimeout(member.expiry)
      member.settle?.(error)
      member.worker.terminate()
    }
    member.worker.on('message', (answer) => {
      if (answer.failure === 'worker') return discard(new Error(answer.detail))
      const refusal = FAILURES[answer.failure]
      member.settle?.(refusal && new ImageFailure(...refusal), answer.image)
      this.#park(member)
    })
    member.worker.on('error', discard)
    member.worker.on('exit', (code) => discard(new Error(`image worker exited with code ${code}`)))
    return member
  }

  #park(member) {
    member.expiry = setTimeout(() => {
      member.worker.terminate()
    }, WORKER_IDLE_MS)
    member.expiry.unref?.()
    this.#idle.push(member)
  }
}

/** Encoded images, least recently used out first. */
class ImageCache {
  #entries = new Map()
  #bytes = 0

  get(key) {
    const image = this.#entries.get(key)
    if (image === undefined) return undefined
    this.#entries.delete(key)
    this.#entries.set(key, image)
    return image
  }

  set(key, image) {
    if (image.bytes.length > MAX_CACHE_BYTES || this.#entries.has(key)) return
    this.#entries.set(key, image)
    this.#bytes += image.bytes.length
    for (const [oldest, entry] of this.#entries) {
      if (this.#entries.size <= MAX_CACHE_ENTRIES && this.#bytes <= MAX_CACHE_BYTES) break
      this.#entries.delete(oldest)
      this.#bytes -= entry.bytes.length
    }
  }
}

function digest(...parts) {
  const hash = createHash('sha256')
  for (const part of parts) hash.update(part)
  return hash.digest('hex')
}

function matchesEtag(header, etag) {
  return (header ?? '')
    .split(',')
    .map((candidate) => candidate.trim().replace(/^W\//, ''))
    .some((candidate) => candidate === '*' || candidate === etag)
}

function refusal(status, message) {
  return new Response(message, {
    status,
    headers: {
      'content-type': 'text/plain; charset=utf-8',
      ...(status === 503 ? { 'retry-after': '1', 'cache-control': 'no-store' } : {}),
    },
  })
}

/**
 * @param {object} options
 * @param {(pathname: string) => { file: string, size: number, modified: number } | null} options.findSource
 *   Resolves a public path to a file, refusing anything outside the public directory.
 * @param {number} options.maxWidth The project's `image.onDemand.maxWidth`.
 * @param {(message: string, fields: Record<string, unknown>) => void} [options.report]
 *   Told about a failure that is this server's fault rather than the request's.
 */
export function createImageOptimizer({ findSource, maxWidth, report = () => {} }) {
  const workers = new ImageWorkers(
    Math.max(1, Math.min(4, os.availableParallelism?.() ?? os.cpus().length)),
  )
  const cache = new ImageCache()
  const flights = new Map()

  async function produce(source, key, settled, width, quality) {
    const bytes = await readFile(source.file)
    if (bytes.length > MAX_SOURCE_BYTES) throw new ImageFailure(...FAILURES['too-large'])
    // The timestamp cannot vouch for a file written a moment ago, so its
    // contents name it instead.
    const cacheKey = settled ? key : digest(bytes, `\0${width}\0${quality}`)
    const cached = cache.get(cacheKey)
    if (cached) return cached
    const encoded = await workers.transform({ source: bytes, width, quality })
    const image = { bytes: encoded, etag: `"${digest(encoded).slice(0, 16)}"` }
    cache.set(cacheKey, image)
    return image
  }

  function optimize(source, width, quality) {
    const key = `${source.file}\0${source.size}\0${source.modified}\0${width}\0${quality}`
    const age = Date.now() - source.modified
    const settled = age >= SETTLE_MS
    const cached = settled ? cache.get(key) : undefined
    if (cached) return cached
    // Concurrent requests for one answer share one transform.
    let flight = flights.get(key)
    if (!flight) {
      flight = workers
        .withSlot(() => produce(source, key, settled, width, quality))
        .finally(() => flights.delete(key))
      flights.set(key, flight)
    }
    return flight
  }

  return async function optimizeImage(request, { src, width, quality }) {
    if (width > maxWidth) return refusal(400, 'invalid image width')
    let pathname
    try {
      pathname = decodeURIComponent(src)
    } catch {
      return refusal(400, 'invalid image source')
    }
    if (!SOURCE_EXTENSION.test(pathname)) {
      return refusal(400, 'runtime optimization supports PNG, JPEG, and WebP')
    }
    const source = findSource(pathname)
    if (!source || !SOURCE_EXTENSION.test(source.file)) {
      return refusal(404, 'Not Found')
    }
    if (source.size > MAX_SOURCE_BYTES) return refusal(...FAILURES['too-large'])

    let image
    try {
      image = await optimize(source, width, quality)
    } catch (error) {
      if (error instanceof ImageFailure) return refusal(error.status, error.message)
      report('image optimization failed', { src, error: String(error) })
      return refusal(500, 'Internal Server Error')
    }

    const headers = { 'cache-control': CACHE_CONTROL, etag: image.etag }
    if (matchesEtag(request.headers.get('if-none-match'), image.etag)) {
      return new Response(null, { status: 304, headers })
    }
    headers['content-type'] = 'image/webp'
    headers['content-length'] = String(image.bytes.length)
    return new Response(request.method === 'HEAD' ? null : image.bytes, { headers })
  }
}

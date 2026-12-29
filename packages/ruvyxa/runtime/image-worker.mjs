/**
 * One image transform at a time, off the thread that answers requests.
 *
 * The codec is `crates/ruvyxa_image` compiled to WebAssembly.
 */

import { readFileSync } from 'node:fs'
import path from 'node:path'
import { parentPort } from 'node:worker_threads'

const FAILURES = { 1: 'too-large', 2: 'decode', 3: 'decode' }

const codec = new WebAssembly.Module(
  readFileSync(path.join(import.meta.dirname, 'image-codec.wasm')),
)

function transform({ source, width, quality }) {
  // A fresh instance each time. WebAssembly memory never shrinks, so one large
  // photo would otherwise hold its hundreds of megabytes for good.
  const { exports } = new WebAssembly.Instance(codec, {})
  const pointer = exports.image_alloc(source.length)
  new Uint8Array(exports.memory.buffer, pointer, source.length).set(source)
  const status = exports.image_transform(pointer, source.length, width, quality)
  if (status !== 0) {
    return { failure: FAILURES[status] ?? 'worker', detail: `unknown codec status ${status}` }
  }
  const result = new Uint8Array(
    exports.memory.buffer,
    exports.image_result(),
    exports.image_result_len(),
  )
  return { image: result.slice() }
}

parentPort.on('message', (job) => {
  let answer
  try {
    answer = transform(job)
  } catch (error) {
    answer = { failure: 'worker', detail: String(error) }
  }
  parentPort.postMessage(answer, answer.image ? [answer.image.buffer] : [])
})

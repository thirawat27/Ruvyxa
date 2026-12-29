import assert from 'node:assert/strict'
import { once } from 'node:events'
import { existsSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { crc32, deflateSync } from 'node:zlib'

import {
  standaloneServerSource,
  type StandaloneServerRuntime,
} from '../../../packages/@ruvyxa/core/dist/standalone-server.js'
import { installed, launch, stageServer } from './standalone-process.js'

/** A PNG with a gradient, so quality settings change how large the WebP is. */
function png(width: number, height: number, seed = 0): Buffer {
  const chunk = (type: string, data: Buffer): Buffer => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data])
    const frame = Buffer.alloc(8 + body.length)
    frame.writeUInt32BE(data.length, 0)
    body.copy(frame, 4)
    frame.writeUInt32BE(crc32(body), 4 + body.length)
    return frame
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header.set([8, 2, 0, 0, 0], 8)
  const stride = 1 + width * 3
  const pixels = Buffer.alloc(stride * height)
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const at = y * stride + 1 + x * 3
      pixels[at] = (x * 7 + seed) & 255
      pixels[at + 1] = (y * 5) & 255
      pixels[at + 2] = (x * y) & 255
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(pixels)),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

/** The size a lossy WebP declares in its VP8 frame header. */
function webpSize(bytes: Buffer): { width: number; height: number } {
  assert.equal(bytes.toString('latin1', 0, 4), 'RIFF')
  assert.equal(bytes.toString('latin1', 8, 16), 'WEBPVP8 ')
  return { width: bytes.readUInt16LE(26) & 0x3fff, height: bytes.readUInt16LE(28) & 0x3fff }
}

function stage(
  runtime: StandaloneServerRuntime,
  image: Record<string, unknown>,
): { root: string; server: string; publicDir: string } {
  const { root, server } = stageServer(runtime, { runtimePolicy: { image } })
  const publicDir = path.join(root, 'public')
  mkdirSync(path.join(publicDir, 'รูป ภาพ'), { recursive: true })
  writeFileSync(path.join(root, '.env'), 'GREETING=from-env-file\n')
  writeFileSync(path.join(publicDir, 'photo.png'), png(400, 200))
  writeFileSync(path.join(publicDir, 'รูป ภาพ', 'hero.PNG'), png(100, 60))
  writeFileSync(path.join(publicDir, 'broken.png'), 'not an image')
  writeFileSync(path.join(publicDir, 'notes.txt'), 'text')
  // A header is enough to refuse it: the pixels are never read.
  const huge = png(1, 1)
  huge.writeUInt32BE(50_000, 16)
  huge.writeUInt32BE(50_000, 20)
  huge.writeUInt32BE(crc32(huge.subarray(12, 29)), 29)
  writeFileSync(path.join(publicDir, 'huge.png'), huge)
  writeFileSync(path.join(root, 'secret.png'), png(20, 20))
  const past = new Date(Date.now() - 60_000)
  utimesSync(path.join(publicDir, 'photo.png'), past, past)
  return { root, server, publicDir }
}

for (const runtime of ['node', 'bun', 'deno'] as const) {
  const executable = installed(runtime)
  describe(`on-demand images on ${runtime}`, { skip: executable === null }, () => {
    let staged: ReturnType<typeof stage>
    let running: Awaited<ReturnType<typeof launch>>
    const image = (src: string, query = 'w=100', init?: RequestInit): Promise<Response> =>
      fetch(`${running.url}/__ruvyxa/image?src=${encodeURIComponent(src)}&${query}`, init)

    before(async () => {
      staged = stage(runtime, { onDemand: true, maxWidth: 300, quality: 82 })
      running = await launch(executable!, runtime, staged)
    })
    after(async () => {
      if (running.child.exitCode === null) {
        running.child.kill()
        await once(running.child, 'exit')
      }
      rmSync(staged.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    })

    it('resizes, and never enlarges', async () => {
      const response = await image('/photo.png')
      assert.equal(response.status, 200)
      assert.equal(response.headers.get('content-type'), 'image/webp')
      assert.equal(
        response.headers.get('cache-control'),
        'public, max-age=60, stale-while-revalidate=86400',
      )
      assert.deepEqual(webpSize(Buffer.from(await response.arrayBuffer())), {
        width: 100,
        height: 50,
      })
      const small = await image('/รูป ภาพ/hero.PNG', 'w=300')
      assert.equal(small.status, 200)
      assert.deepEqual(webpSize(Buffer.from(await small.arrayBuffer())), { width: 100, height: 60 })
    })

    it('answers a revalidation, a HEAD, and a quality', async () => {
      const first = await image('/photo.png')
      const body = await first.arrayBuffer()
      const etag = first.headers.get('etag')!
      const again = await image('/photo.png', 'w=100', { headers: { 'if-none-match': etag } })
      assert.equal(again.status, 304)
      assert.equal(again.headers.get('etag'), etag)
      const head = await image('/photo.png', 'w=100', { method: 'HEAD' })
      assert.equal(head.status, 200)
      assert.equal(head.headers.get('content-length'), String(body.byteLength))
      const low = await (await image('/photo.png', 'w=100&q=10')).arrayBuffer()
      assert.ok(low.byteLength < body.byteLength)
    })

    it('refuses what it must not serve', async () => {
      const cases: [string, string, number][] = [
        ['/photo.png', 'w=15', 400],
        ['/photo.png', 'w=301', 400],
        ['/photo.png', 'w=100&q=0', 400],
        ['/notes.txt', 'w=100', 400],
        ['/missing.png', 'w=100', 404],
        ['/../secret.png', 'w=100', 400],
        ['/%2e%2e/secret.png', 'w=100', 404],
        ['/..%5csecret.png', 'w=100', 404],
        ['/%.png', 'w=100', 400],
        ['https://example.com/a.png', 'w=100', 400],
        ['/broken.png', 'w=100', 415],
        ['/huge.png', 'w=100', 413],
      ]
      for (const [src, query, status] of cases) {
        const response = await image(src, query)
        assert.equal(response.status, status, `${src}?${query}: ${await response.text()}`)
      }
    })

    it('serves the new bytes as soon as a file is replaced', async () => {
      const file = path.join(staged.publicDir, 'changing.png')
      const etags = new Set<string>()
      for (const seed of [0, 90, 180]) {
        writeFileSync(file, png(64, 64, seed))
        etags.add((await image('/changing.png')).headers.get('etag')!)
      }
      assert.equal(etags.size, 3)
    })

    it('answers many different sizes at once', async () => {
      const widths = Array.from({ length: 60 }, (_, index) => 20 + index)
      const answers = await Promise.all(
        widths.map(async (width) => {
          const response = await image('/photo.png', `w=${width}`)
          return webpSize(Buffer.from(await response.arrayBuffer())).width
        }),
      )
      assert.deepEqual(answers, widths)
    })

    it('loads .env before application modules', async () => {
      assert.equal(await (await fetch(`${running.url}/env`)).text(), 'from-env-file')
    })
  })
}

describe('a server without on-demand images', () => {
  it('carries no codec and answers 404', async () => {
    const staged = stage('node', { onDemand: false, maxWidth: 300, quality: 82 })
    let running
    try {
      assert.equal(existsSync(path.join(staged.server, 'image-codec.wasm')), false)
      running = await launch(process.execPath, 'node', staged)
      const response = await fetch(`${running.url}/__ruvyxa/image?src=/photo.png&w=100`)
      assert.equal(response.status, 404)
    } finally {
      if (running) {
        running.child.kill()
        await once(running.child, 'exit')
      }
      rmSync(staged.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    }
  })

  it('leaves the optimizer out when the public files are elsewhere', () => {
    const source = standaloneServerSource({
      publicFiles: false,
      runtimePolicy: { image: { onDemand: true, maxWidth: 300, quality: 82 } },
    })
    assert.doesNotMatch(source, /createImageOptimizer/)
  })
})

import assert from 'node:assert/strict'
import { once } from 'node:events'
import { rmSync, writeFileSync } from 'node:fs'
import { networkInterfaces } from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'

import { installed, launch, stageServer } from './standalone-process.js'

const hasIpv6 = Object.values(networkInterfaces())
  .flat()
  .some((address) => address?.address === '::1')

const ONE_SLOT = { RUVYXA_MAX_CONCURRENCY: '1', RUVYXA_MAX_QUEUE: '1', RUVYXA_DRAIN_DELAY: '0' }

for (const runtime of ['node', 'bun', 'deno'] as const) {
  const executable = installed(runtime)
  describe(`a standalone server's life on ${runtime}`, { skip: executable === null }, () => {
    it('answers localhost on both loopback addresses', { skip: !hasIpv6 }, async () => {
      const staged = stageServer(runtime)
      const { child, port } = await launch(executable!, runtime, staged, { HOST: 'localhost' })
      try {
        for (const host of ['127.0.0.1', '[::1]']) {
          const response = await fetch(`http://${host}:${port}/__ruvyxa/health`)
          assert.equal(response.status, 200, host)
          await response.arrayBuffer()
        }
      } finally {
        child.kill()
        await once(child, 'exit')
        rmSync(staged.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
      }
    })

    it('finishes what it is answering when the command that started it goes away', async () => {
      const staged = stageServer(runtime)
      writeFileSync(
        path.join(staged.server, 'route-modules.mjs'),
        `export const projectProxy = {
  async handler() {
    await new Promise((resolve) => setTimeout(resolve, 600))
    return new Response('finished')
  },
}
export const documentCacheHandler = null
export async function loadRouteModule() { return {} }
export async function loadActionModule() { return {} }
`,
      )
      const { child, url, output } = await launch(executable!, runtime, staged, {
        HOST: hasIpv6 ? 'localhost' : '127.0.0.1',
        RUVYXA_STOP_ON_STDIN_CLOSE: '1',
        RUVYXA_DRAIN_DELAY: '100',
      })
      try {
        const exited = once(child, 'exit')
        const answer = fetch(url).then((response) => response.text())
        await new Promise((resolve) => setTimeout(resolve, 200))
        child.stdin!.destroy()
        assert.equal(await answer, 'finished')
        const answered = Date.now()
        const [code] = await exited
        assert.equal(code, 0, output())
        // The client keeps its connection open, which is not work to wait for.
        assert.ok(Date.now() - answered < 5_000, output())
        assert.match(output(), /shutdown complete/)
      } finally {
        child.kill()
        rmSync(staged.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
      }
    })

    it('ignores its standard input unless it was asked to follow it', async () => {
      const staged = stageServer(runtime)
      const { child, url } = await launch(executable!, runtime, staged, {
        RUVYXA_DRAIN_DELAY: '0',
      })
      try {
        child.stdin!.destroy()
        await new Promise((resolve) => setTimeout(resolve, 500))
        assert.equal((await fetch(`${url}/__ruvyxa/health`)).status, 200)
      } finally {
        child.kill()
        await once(child, 'exit')
        rmSync(staged.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
      }
    })

    it('refuses renders it has no room for, and never a stored page', async () => {
      const staged = stageServer(runtime)
      const page = (id: string, strategy: string) => ({
        id,
        path: `/${id}`,
        kind: 'page',
        render: { strategy, revalidate: strategy === 'isr' ? 3600 : undefined },
      })
      writeFileSync(
        path.join(staged.server, 'manifest.mjs'),
        `export default ${JSON.stringify({ routes: [page('stored', 'isr'), page('stale', 'isr'), page('slow', 'ssr')] })}\n`,
      )
      writeFileSync(
        path.join(staged.server, 'route-modules.mjs'),
        `export const projectProxy = null
export const documentCacheHandler = {
  read: async (pathname) => ({ html: '<p>stored</p>', stale: pathname === '/stale' }),
  write: async () => {},
}
export async function loadRouteModule() {
  return {
    async render() {
      await new Promise((resolve) => setTimeout(resolve, 1000))
      return '<p>rendered</p>'
    },
  }
}
export async function loadActionModule() { return {} }
`,
      )
      const { child, url, output } = await launch(executable!, runtime, staged, ONE_SLOT)
      const statuses = async (route: string, count: number) => {
        const requests = Array.from({ length: count }, async () => {
          const response = await fetch(`${url}${route}`)
          await response.arrayBuffer()
          return response.status
        })
        return (await Promise.all(requests)).sort((left, right) => left - right)
      }
      try {
        // One renders, one waits, and the third is told to come back.
        const slow = statuses('/slow', 3)
        await new Promise((resolve) => setTimeout(resolve, 150))
        // With no slot free, readers of a stored page are still all answered.
        assert.deepEqual(await statuses('/stored', 60), Array(60).fill(200), output())
        // An expired one is no different: its refresh is nobody's wait.
        const asked = Date.now()
        assert.deepEqual(await statuses('/stale', 20), Array(20).fill(200), output())
        assert.ok(Date.now() - asked < 900, `readers waited ${Date.now() - asked}ms`)
        assert.deepEqual(await slow, [200, 200, 503], output())
        // And every slot came back.
        assert.deepEqual(await statuses('/slow', 2), [200, 200], output())
        assert.doesNotMatch(output(), /Error handling/)
      } finally {
        child.kill()
        await once(child, 'exit')
        rmSync(staged.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
      }
    })
  })
}

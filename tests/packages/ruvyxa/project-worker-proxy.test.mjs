import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { after, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

import { createFixtureWorkspace } from './fixture-workspace.mjs'

const workspaceRoot = path.resolve(fileURLToPath(new URL('../../..', import.meta.url)))
const projectWorker = path.join(workspaceRoot, 'packages/ruvyxa/runtime/project-worker.mjs')
const fixtureWorkspace = await createFixtureWorkspace(
  'ruvyxa-project-worker-proxy-',
  path.join(workspaceRoot, 'examples/demo'),
)
after(() => rm(fixtureWorkspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))

/** Run `proxy.handler` once, through the worker, on a request the host sent. */
function runProxy(root, request) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [projectWorker, root, 'proxy'], {
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk) => (stdout += chunk))
    child.stderr.on('data', (chunk) => (stderr += chunk))
    child.on('error', reject)
    child.on('close', (code) => {
      try {
        const parsed = JSON.parse(stdout)
        if (code === 0 && parsed.ok) resolve(parsed.result)
        else reject(new Error(`project worker failed (${code}): ${stdout || stderr}`))
      } catch (error) {
        reject(new Error(`invalid JSON: ${error.message}; stdout=${stdout}; stderr=${stderr}`))
      }
    })
    child.stdin.end(JSON.stringify({ request }))
  })
}

/** What the handler saw as `request.url`, read back out of its response. */
async function urlSeenByHandler(root, path, host) {
  const result = await runProxy(root, {
    method: 'GET',
    path,
    headers: host === undefined ? [] : [['host', host]],
  })
  assert.equal(result.kind, 'response')
  return new URL(Buffer.from(result.response.bodyBase64, 'base64').toString('utf8'))
}

describe('project worker proxy request', () => {
  it('builds request.url from the path the host sent, whatever the client wrote in Host', async () => {
    const root = await mkdtemp(path.join(fixtureWorkspace, 'fixture-'))
    try {
      await writeFile(
        path.join(root, 'ruvyxa.config.ts'),
        `export default {
          proxy: { handler: (request) => new Response(request.url) },
        }`,
      )

      // A well-formed authority is kept, port and all.
      const ordinary = await urlSeenByHandler(root, '/a?q=1', 'example.com:8080')
      assert.equal(ordinary.host, 'example.com:8080')
      assert.equal(ordinary.pathname, '/a')
      assert.equal(ordinary.search, '?q=1')

      // Encoded reserved characters stay inside the path they were sent in.
      const encoded = await urlSeenByHandler(root, '/a%3Fb', 'example.com')
      assert.equal(encoded.pathname, '/a%3Fb')
      assert.equal(encoded.search, '')

      // The Host header is client-controlled. Interpolated into the URL, a
      // `/`, `?`, `#` or `@` in it rewrites the path the handler reads — and
      // the matcher that admitted the request never saw that path.
      for (const host of ['h/admin?', 'h/admin#', 'h?x=', 'h#', 'user@h', 'h\\admin', 'h admin']) {
        const seen = await urlSeenByHandler(root, '/public', host)
        assert.equal(seen.pathname, '/public', `Host ${JSON.stringify(host)} moved the path`)
        assert.equal(seen.search, '', `Host ${JSON.stringify(host)} added a query`)
        assert.equal(seen.host, 'ruvyxa.local', `Host ${JSON.stringify(host)} was believed`)
        assert.equal(seen.username, '')
      }

      const absent = await urlSeenByHandler(root, '/public', undefined)
      assert.equal(absent.host, 'ruvyxa.local')
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  })
})

import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { createServer, type AddressInfo } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import { repoPath } from '../../repo-root.js'
import {
  standaloneServerSource,
  type StandaloneServerOptions,
  type StandaloneServerRuntime,
} from '../../../packages/@ruvyxa/core/dist/standalone-server.js'

const { runtimeFilesFor } = (await import(
  pathToFileURL(repoPath('packages/ruvyxa/runtime/deployment-files.mjs')).href
)) as { runtimeFilesFor: (entrySource: string) => string[] }

/** Where a runtime is, or null when this machine does not have it. */
export function installed(runtime: StandaloneServerRuntime): string | null {
  if (runtime === 'node') return process.execPath
  const name = process.platform === 'win32' ? `${runtime}.exe` : runtime
  return (
    [name, path.join(homedir(), `.${runtime}`, 'bin', name)].find(
      (candidate) => spawnSync(candidate, ['--version'], { stdio: 'ignore' }).status === 0,
    ) ?? null
  )
}

/** Write a server and everything it imports into a directory of its own. */
export function stageServer(
  runtime: StandaloneServerRuntime,
  options: Omit<StandaloneServerOptions, 'runtime'> = {},
): { root: string; server: string } {
  const root = mkdtempSync(path.join(tmpdir(), `ruvyxa-standalone-process-${runtime}-`))
  const server = path.join(root, 'server')
  mkdirSync(server)
  const source = standaloneServerSource({ runtime, ...options })
  writeFileSync(path.join(server, 'index.mjs'), source)
  for (const file of runtimeFilesFor(source)) {
    cpSync(repoPath('packages/ruvyxa/runtime', file), path.join(server, file))
  }
  writeFileSync(path.join(server, 'manifest.mjs'), 'export default { routes: [] }\n')
  writeFileSync(
    path.join(server, 'route-modules.mjs'),
    // Read while the module loads, as application code does.
    'const greeting = process.env.GREETING\n' +
      'export const projectProxy = { handler: () => new Response(greeting) }\n' +
      'export const documentCacheHandler = null\n' +
      'export async function loadRouteModule() { return {} }\n' +
      'export async function loadActionModule() { return {} }\n',
  )
  return { root, server }
}

/** Start it on a free port, and wait until it listens. */
export async function launch(
  executable: string,
  runtime: StandaloneServerRuntime,
  staged: { root: string; server: string },
  env: Record<string, string> = {},
): Promise<{ child: ChildProcess; url: string; port: number; output: () => string }> {
  const args = runtime === 'deno' ? ['run', '-A'] : []
  const probe = createServer().listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const { port } = probe.address() as AddressInfo
  probe.close()
  await once(probe, 'close')
  const child = spawn(executable, [...args, path.join(staged.server, 'index.mjs')], {
    cwd: staged.root,
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let output = ''
  child.stdout.on('data', (chunk) => (output += chunk))
  child.stderr.on('data', (chunk) => (output += chunk))
  const deadline = Date.now() + 20_000
  for (;;) {
    if (output.includes('listening on')) {
      return { child, url: `http://127.0.0.1:${port}`, port, output: () => output }
    }
    // Another test file was handed the same port after this one let go of it.
    if (/EADDRINUSE|AddrInUse/.test(output)) {
      child.kill()
      return launch(executable, runtime, staged, env)
    }
    if (child.exitCode !== null || Date.now() > deadline) {
      child.kill()
      throw new Error(`the server never listened:\n${output}`)
    }
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

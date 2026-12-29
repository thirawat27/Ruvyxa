import { readFileSync, writeSync } from 'node:fs'
import path from 'node:path'
import { once } from 'node:events'
import { createInterface } from 'node:readline'

import { compileContentSource } from './compiler.mjs'
import { loadContentEngine, loadProjectConfig } from './project-config.mjs'
import { transformWithReactCompiler } from './react-compiler.mjs'

/**
 * The JavaScript worker the CLI spawns for the parts of a project's build that
 * are code rather than data: the React compiler, the Markdown pipeline
 * (`content.compile`, unified plugins), and the content engine's artifacts.
 *
 * One persistent process answers them over newline-delimited JSON on stdio;
 * `crates/ruvyxa_cli/src/worker.rs` is the other end.
 */

const [projectRootArg, mode] = process.argv.slice(2)

if (!projectRootArg || !mode) {
  exitWithResponse(
    failure('RUV1701', 'Project worker requires project root and mode arguments.'),
    1,
  )
}

// Stdout is reserved for the NDJSON protocol.
console.log = console.info = console.debug = (...args) => console.error(...args)

const projectRoot = path.resolve(projectRootArg)

/** What the compiled config module gave this process to run. */
const project = {
  reactCompiler: false,
  /** The `markdown` block, handed to the MDX compiler as configured. */
  markdown: null,
  /** The content engine `content` declares, or `undefined`. */
  content: undefined,
}

try {
  await loadProject(projectRoot)
  if (mode === '--persistent') {
    await runPersistent()
  } else {
    const payload = JSON.parse(readFileSync(0, 'utf8'))
    const response = await handleHook(mode, payload)
    await writeResponse(response)
    if (!response.ok) process.exitCode = 1
  }
} catch (error) {
  await writeResponse(failureFromError(error), mode === '--persistent')
  process.exitCode = 1
}

async function loadProject(root) {
  const config = await loadProjectConfig(root, 'project-worker', { markdownConfig: false })
  project.reactCompiler = config.reactCompiler === true
  project.markdown = config.markdown ?? null
  project.content = await loadContentEngine(root, config)
  if (project.content?.warning) console.warn(`[ruvyxa] ${project.content.warning}`)
}

async function runPersistent() {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })
  for await (const line of lines) {
    if (!line.trim()) continue
    let response
    try {
      const payload = JSON.parse(line)
      response = await handleHook(payload.hook, payload)
    } catch (error) {
      response = failureFromError(error)
    }
    await writeResponse(response, true)
  }
}

async function handleHook(hook, payload) {
  switch (hook) {
    case 'build.transform':
      return success(runBuildTransform(payload))
    case 'content.compile':
      return success(await runContentCompile(payload))
    case 'content.write':
      writeContentArtifacts(payload)
      return success(null)
    default:
      return failure('RUV1701', `Unknown worker hook: ${hook}`)
  }
}

/**
 * The React compiler over one module, when the project turned it on.
 *
 * This is a compilation of React components, not a project hook: the
 * JavaScript compiler applies the same transform on its own path.
 */
function runBuildTransform(payload) {
  if (!project.reactCompiler) return null
  const compiled = transformWithReactCompiler(String(payload.code ?? ''), String(payload.id ?? ''))
  if (!compiled) return null
  return { code: compiled.code, ...(compiled.map === undefined ? {} : { map: compiled.map }) }
}

async function runContentCompile(payload) {
  const id = path.resolve(String(payload.id ?? ''))
  const extension = path.extname(id).toLowerCase()
  if (extension !== '.md' && extension !== '.mdx') return null
  const compiled = await compileContentSource(
    String(payload.code ?? ''),
    id,
    projectRoot,
    project.markdown,
  )
  return { code: compiled.source }
}

/** Every content-engine artifact into `<outDir>/assets`, for `ruvyxa build`. */
function writeContentArtifacts(payload) {
  if (!project.content) return
  project.content.write(projectRoot, path.resolve(String(payload.outDir ?? '')))
}

function success(result) {
  return { ok: true, result }
}

function failure(code, message, stack) {
  return { ok: false, code, message, stack }
}

function failureFromError(error) {
  return failure('RUV1700', error instanceof Error ? error.message : String(error), error?.stack)
}

/**
 * Write one protocol message, waiting for the pipe when it is full.
 *
 * The persistent mode answers hook after hook down one stdout pipe. Ignoring
 * `write()`'s return value there does not drop anything, but it does let the
 * process buffer every unread response in memory while a slow host reads —
 * unbounded growth on the one path that runs for the life of a dev server.
 * Waiting for `drain` hands the backpressure back, which is what
 * `worker-pool.mjs`'s `writeWorkerMessage` already does. See the
 * stdio-protocol rule in `AGENTS.md`.
 */
async function writeResponse(response, newline = false) {
  if (!process.stdout.write(JSON.stringify(response) + (newline ? '\n' : ''))) {
    await once(process.stdout, 'drain')
  }
}

/**
 * Write a final response and leave, without racing the write against the exit.
 *
 * Stdout here is a pipe read by the Rust host, and a write to a pipe is
 * asynchronous: `process.exit()` tears the process down without draining one
 * that has not flushed, so `writeResponse()` followed by `process.exit(1)`
 * could drop the very diagnostic that explains why the run failed, leaving the
 * host to report unparsable output instead. Writing straight to fd 1 removes
 * the race rather than narrowing it. Every other exit path sets
 * `process.exitCode` and returns, which lets Node drain stdout on its own.
 */
function exitWithResponse(response, code) {
  writeAllSync(1, JSON.stringify(response))
  process.exit(code)
}

/**
 * Write every byte, however many `write(2)` calls that takes.
 *
 * `writeSync` is one `write(2)`, and Node leaves a stdout pipe non-blocking on
 * macOS and Linux: once the pipe buffer is full the call returns a *short
 * count* rather than blocking until the reader drains it. The bytes past that
 * count are never written, and the `process.exit()` above means there is no
 * second chance, so a response larger than one pipe buffer arrives at the Rust
 * host cut mid-JSON and is reported as unparsable output from a run that
 * succeeded. `css-runner.mjs` hit exactly that with a Tailwind stylesheet.
 *
 * The buffer is 64 KiB on Linux and 16 KiB on macOS; Windows writes pipes
 * blocking, so only the first two can lose a tail. See the stdio-protocol rule
 * in `AGENTS.md`.
 */
function writeAllSync(fd, text) {
  const buffer = Buffer.from(text, 'utf8')
  let written = 0
  while (written < buffer.length) {
    try {
      written += writeSync(fd, buffer, written, buffer.length - written)
    } catch (error) {
      // A pipe with no room at all answers `EAGAIN` instead of a short count.
      // The reader has not gone away, it has not caught up — so retry rather
      // than lose the tail. Any other error is real and must not be swallowed.
      if (error.code !== 'EAGAIN') throw error
    }
  }
}

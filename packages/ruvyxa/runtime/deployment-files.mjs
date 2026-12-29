/**
 * Which runtime files a deployed function directory carries.
 *
 * A function directory resolves no bare specifiers, so everything its entry
 * imports has to be copied in beside it. Every directory gets the request
 * handler; the rest follows from what the entry names.
 */

import { existsSync } from 'node:fs'
import { cp, symlink } from 'node:fs/promises'
import path from 'node:path'

import { HANDLER_RUNTIME_FILES } from './serverless-handler.mjs'

/** Files that travel together, keyed by the one the entry imports. */
const OPTIONAL_RUNTIME_FILES = {
  'server-env.mjs': ['env-file.mjs'],
  'image-optimizer.mjs': ['image-worker.mjs', 'image-codec.wasm'],
}

/** @param {string} entrySource The function's `index.mjs`. */
export function runtimeFilesFor(entrySource) {
  const optional = Object.entries(OPTIONAL_RUNTIME_FILES)
    .filter(([name]) => entrySource.includes(`'./${name}'`))
    .flatMap(([name, companions]) => [name, ...companions])
  return [...HANDLER_RUNTIME_FILES, ...optional]
}

/**
 * Copy those files into `destination`.
 *
 * A missing one stops the build: it would otherwise surface as a broken
 * deployment on its first request.
 */
export async function copyRuntimeFiles(entrySource, runtimeDir, destination) {
  for (const name of runtimeFilesFor(entrySource)) {
    const source = path.join(runtimeDir, name)
    if (!existsSync(source)) {
      throw new Error(
        `RUV2201 The Ruvyxa runtime file ${name} is missing from ${runtimeDir}. ` +
          'Reinstall the ruvyxa package, or run `pnpm --filter ruvyxa build` in a checkout ' +
          'to regenerate it.',
      )
    }
    await cp(source, path.join(destination, name))
  }
}

/**
 * Point `destination` at `source`, falling back until something works.
 *
 * Relative first, so the deployment directory can be moved or archived and
 * still resolve — a junction stores an absolute path, which stops being true
 * the moment the output is packaged somewhere else. Windows refuses a directory
 * symlink without Developer Mode and takes the junction instead, and a
 * filesystem that takes neither gets a copy: a working deployment that is
 * larger beats a build that stops.
 */
export async function linkOrCopy(source, destination) {
  try {
    await symlink(path.relative(path.dirname(destination), source), destination, 'dir')
    return true
  } catch {
    // a directory symlink is not always permitted
  }
  try {
    await symlink(source, destination, 'junction')
    return true
  } catch {
    // and a junction exists only on Windows
  }
  await cp(source, destination, { recursive: true })
  return false
}

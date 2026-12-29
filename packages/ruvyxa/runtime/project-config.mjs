/**
 * Loading what a project configures as code.
 *
 * Most of `ruvyxa.config.ts` reaches the CLI as JSON. The processes that run
 * project code need the module itself: the proxy handler, the adapter, and the
 * content engine are functions.
 */

import { existsSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import {
  cacheFileName,
  compileBundleIfChanged,
  runtimeAliases,
  serverPlatform,
  toImportPath,
} from './compiler.mjs'

/** The config file of the project at `root`, or null. */
export function findConfig(root) {
  for (const fileName of [
    'ruvyxa.config.ts',
    'ruvyxa.config.mts',
    'ruvyxa.config.js',
    'ruvyxa.config.mjs',
  ]) {
    const file = path.join(root, fileName)
    if (existsSync(file)) return file
  }
  return null
}

/**
 * The project's config, or `{}` when it has none.
 *
 * `reader` names who is asking, so two processes starting together do not
 * write the same compiled file.
 */
export async function loadProjectConfig(root, reader, options = {}) {
  const configFile = findConfig(root)
  if (!configFile) return {}
  const moduleCode = `export { default } from ${JSON.stringify(toImportPath(configFile))}`
  const mod = await importCompiled(root, moduleCode, [configFile, reader], options)
  return mod.default ?? {}
}

/** The content engine `config` turns on, or undefined. */
export async function loadContentEngine(root, config) {
  const content = config?.content
  const isObject = (value) => value && typeof value === 'object' && !Array.isArray(value)
  const enabled =
    content === true || (isObject(content) && (content.engine === true || isObject(content.engine)))
  if (!enabled) return undefined
  const moduleCode = 'export { createContentEngine as default } from "ruvyxa/content-engine"'
  const mod = await importCompiled(root, moduleCode, [findConfig(root), 'content-engine-runtime'])
  return mod.default(config)
}

async function importCompiled(root, moduleCode, identity, options = {}) {
  const outfile = path.join(
    root,
    '.ruvyxa',
    'cache',
    'config',
    cacheFileName([moduleCode, ...identity], 'mjs'),
  )
  await compileBundleIfChanged({
    projectRoot: root,
    entrySource: moduleCode,
    sourcefile: 'ruvyxa:project-config-entry.ts',
    outfile,
    platform: serverPlatform(),
    bundleAliasDependencies: true,
    aliases: runtimeAliases(import.meta.dirname),
    ...options,
  })
  return import(`${pathToFileURL(outfile).href}?t=${Date.now()}`)
}

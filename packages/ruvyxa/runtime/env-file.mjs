/**
 * `.env` and `.env.local`, read by a self-hosted server when it starts.
 *
 * The parser is the JavaScript half of `env_file.rs`; both replay
 * `tests/fixtures/env-file-conformance.json`.
 */

import { readFileSync } from 'node:fs'
import path from 'node:path'

/** Later files win. */
const ENV_FILES = ['.env', '.env.local']

/**
 * Parse `.env` text into assignments.
 *
 * @param {string} source
 * @returns {Map<string, string>}
 */
export function parseEnvSource(source) {
  const values = new Map()
  const lines = source
    .replace(/^\uFEFF/, '')
    .split('\n')
    .map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line))
  let index = 0
  while (index < lines.length) {
    const line = lines[index].trim().replace(/^export[ \t]\s*/, '')
    index += 1
    const separator = line.indexOf('=')
    if (line.startsWith('#') || separator === -1) continue
    const key = line.slice(0, separator).trim()
    if (key === '') continue
    const { value, consumed } = readEnvValue(line.slice(separator + 1).trimStart(), lines, index)
    index += consumed
    values.set(key, value)
  }
  return values
}

/** The value an assignment carries, and how many further lines it took. */
function readEnvValue(first, lines, next) {
  const quote = first[0]
  if (quote !== '"' && quote !== "'") return { value: withoutComment(first), consumed: 0 }

  const body = first.slice(1)
  const end = closingQuote(body, quote)
  if (end !== -1) {
    const trailing = body.slice(end + 1).trim()
    // Text after the closing quote that is not a comment is malformed, and is
    // handed back as written rather than cut short.
    const wellFormed = trailing === '' || trailing.startsWith('#')
    return { value: wellFormed ? body.slice(0, end) : first.trimEnd(), consumed: 0 }
  }

  let value = body
  for (let index = next; index < lines.length; index += 1) {
    const close = closingQuote(lines[index], quote)
    if (close !== -1) {
      return { value: `${value}\n${lines[index].slice(0, close)}`, consumed: index - next + 1 }
    }
    value += `\n${lines[index]}`
  }
  // Never closed. Taking the rest of the file would lose every variable below
  // one stray quote, so only this line is read.
  return { value: first.trimEnd(), consumed: 0 }
}

/** Where the unescaped closing quote is; only double quotes allow escapes. */
function closingQuote(text, quote) {
  for (let index = 0; index < text.length; index += 1) {
    if (quote === '"' && text[index] === '\\') index += 1
    else if (text[index] === quote) return index
  }
  return -1
}

/** Drop a trailing `# comment`; `abc#def` has none. */
function withoutComment(value) {
  const comment = /(?:^|[ \t\n\f\r])#/.exec(value)
  if (comment === null) return value.trimEnd()
  return value.slice(0, comment.index).trimEnd()
}

/**
 * Add a directory's `.env` files to `environment`.
 *
 * A variable that is already set keeps its value: what the platform or the
 * shell provides outranks a file, so a stale `.env` in an image cannot replace
 * a deployment's own secret.
 *
 * @param {string} directory
 * @param {Record<string, string | undefined>} environment
 */
export function loadEnvFiles(directory, environment) {
  const values = new Map()
  for (const name of ENV_FILES) {
    const file = path.join(directory, name)
    let source
    try {
      source = readFileSync(file, 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') continue
      throw new Error(`[ruvyxa] could not read ${file}: ${error.message}`, { cause: error })
    }
    for (const [key, value] of parseEnvSource(source)) values.set(key, value)
  }
  for (const [key, value] of values) {
    if (environment[key] === undefined) environment[key] = value
  }
}

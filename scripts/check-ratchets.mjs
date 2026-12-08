#!/usr/bin/env node
/**
 * Quality ratchets: numbers that may only move in one direction.
 *
 * Two measurements, each with a ceiling recorded in `scripts/ratchets.json`:
 *
 * - **File size.** A non-test source file over `fileSize.cap` lines is where
 *   several concerns end up tangled, and every one of those files was once
 *   under it. A new file must stay at or under the cap. A file already over it
 *   is listed with its own ceiling and may shrink but never grow.
 * - **Sync debt.** A comment saying one piece of code "mirrors", is the "twin
 *   of", or "must stay in sync" with another is a rule implemented twice and
 *   held together by somebody remembering. The repository-wide count may fall
 *   but never rise; the architecture plan in `docs/plans/` is the work that
 *   lowers it.
 *
 * A ceiling that is no longer reached is reported, not failed: lowering it is
 * the point, and `--write` does that. `--write` never raises a ceiling — a
 * higher number is a deliberate edit to `ratchets.json` that a reviewer sees.
 * An entry naming a file that no longer exists *is* a failure, because a list
 * of exemptions nobody can check is the wall of excuses this gate exists to
 * prevent.
 *
 * Usage:
 *   node scripts/check-ratchets.mjs          report and fail
 *   node scripts/check-ratchets.mjs --write  tighten ceilings to today's values
 */

import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const REPO_ROOT = resolve(import.meta.dirname, '..')
const BASELINE_PATH = join(REPO_ROOT, 'scripts', 'ratchets.json')

/** Source extensions both measurements read. */
const SOURCE_PATTERNS = ['*.rs', '*.mjs', '*.ts', '*.tsx']

/** Roots both measurements read; everything else is tooling, docs, or fixtures. */
const SOURCE_ROOTS = ['crates/', 'packages/']

/**
 * The phrases that mark a hand-held duplicate. Matched case-insensitively,
 * one count per line.
 */
export const SYNC_DEBT_PATTERN =
  /\b(mirrors\b|mirrored\b|mirroring\b|twin of\b|must (stay|agree|match)\b|kept in (sync|step)\b|in sync with\b)/i

/** Whether a repository path is test code, which the size cap does not govern. */
export function isTestPath(path) {
  return (
    /(^|\/)tests?\//.test(path) ||
    /(^|\/)tests\.rs$/.test(path) ||
    /_tests?\.rs$/.test(path) ||
    /\.test\.(mjs|ts|tsx)$/.test(path) ||
    /(^|\/)benches\//.test(path)
  )
}

/** Whether a repository path is source the ratchets measure. */
export function isMeasuredSource(path) {
  if (!SOURCE_ROOTS.some((root) => path.startsWith(root))) return false
  if (/(^|\/)(dist|node_modules|template|native-bin)\//.test(path)) return false
  if (path.endsWith('.d.ts')) return false
  return /\.(rs|mjs|ts|tsx)$/.test(path)
}

/** Line count as an editor shows it: a trailing newline does not add a line. */
export function lineCount(text) {
  if (text.length === 0) return 0
  const lines = text.split('\n').length
  return text.endsWith('\n') ? lines - 1 : lines
}

/** Lines in `text` that carry a sync-debt phrase. */
export function syncDebtLines(text) {
  return text.split('\n').filter((line) => SYNC_DEBT_PATTERN.test(line)).length
}

/**
 * Measure a set of files.
 *
 * @param {string[]} paths repository-relative, forward-slashed
 * @param {(path: string) => string} read
 */
export function measure(paths, read) {
  const sizes = {}
  let syncDebt = 0
  for (const path of [...paths].sort()) {
    const text = read(path)
    syncDebt += syncDebtLines(text)
    if (!isTestPath(path)) sizes[path] = lineCount(text)
  }
  return { sizes, syncDebt }
}

/**
 * Compare a measurement with the recorded ceilings.
 *
 * @returns {{ failures: string[], tightenable: string[] }}
 */
export function evaluate(baseline, measured) {
  const failures = []
  const tightenable = []
  const { cap, ceilings } = baseline.fileSize

  for (const [path, lines] of Object.entries(measured.sizes)) {
    const ceiling = ceilings[path]
    if (ceiling === undefined) {
      if (lines > cap) {
        failures.push(
          `${path} has ${lines} lines; a file not already listed may have at most ${cap}. Split it along the seam it already has.`,
        )
      }
    } else if (lines > ceiling) {
      failures.push(
        `${path} grew to ${lines} lines past its ceiling of ${ceiling}. Files over ${cap} lines may shrink, never grow.`,
      )
    } else if (lines < ceiling) {
      tightenable.push(`${path}: ${ceiling} -> ${lines}`)
    }
  }
  for (const path of Object.keys(ceilings)) {
    if (!(path in measured.sizes)) {
      failures.push(
        `scripts/ratchets.json lists ${path}, which is not a measured source file any more. Remove the entry.`,
      )
    }
  }

  if (measured.syncDebt > baseline.syncDebt.ceiling) {
    failures.push(
      `sync-debt comments rose to ${measured.syncDebt} past the ceiling of ${baseline.syncDebt.ceiling}. ` +
        'A rule written twice needs one owner or a shared fixture in tests/fixtures/, not another comment promising agreement.',
    )
  } else if (measured.syncDebt < baseline.syncDebt.ceiling) {
    tightenable.push(`sync debt: ${baseline.syncDebt.ceiling} -> ${measured.syncDebt}`)
  }

  return { failures, tightenable }
}

/** The baseline with every ceiling lowered to what was measured, never raised. */
export function tightened(baseline, measured) {
  const ceilings = {}
  for (const [path, ceiling] of Object.entries(baseline.fileSize.ceilings).sort()) {
    const lines = measured.sizes[path]
    if (lines === undefined || lines <= baseline.fileSize.cap) continue
    ceilings[path] = Math.min(ceiling, lines)
  }
  return {
    ...baseline,
    fileSize: { ...baseline.fileSize, ceilings },
    syncDebt: { ceiling: Math.min(baseline.syncDebt.ceiling, measured.syncDebt) },
  }
}

/** Tracked files and untracked ones that are not ignored — see `AGENTS.md`. */
function repositorySources() {
  return execFileSync(
    'git',
    ['ls-files', '--cached', '--others', '--exclude-standard', '--', ...SOURCE_PATTERNS],
    { encoding: 'utf8', cwd: REPO_ROOT },
  )
    .split('\n')
    .map((file) => file.trim())
    .filter(Boolean)
    .filter(isMeasuredSource)
}

function readSource(path) {
  try {
    return readFileSync(join(REPO_ROOT, path), 'utf8')
  } catch (error) {
    // Deleted in the working tree but not yet staged is still listed; it has
    // no lines to measure. Any other failure is a real one.
    if (error.code === 'ENOENT') return null
    throw error
  }
}

function main() {
  const baseline = JSON.parse(readFileSync(BASELINE_PATH, 'utf8'))
  const present = repositorySources().filter((path) => readSource(path) !== null)
  const measured = measure(present, (path) => readSource(path))

  if (process.argv.includes('--write')) {
    const next = tightened(baseline, measured)
    writeFileSync(BASELINE_PATH, `${JSON.stringify(next, null, 2)}\n`)
    console.log('scripts/ratchets.json tightened to the current measurement.')
    return
  }

  const { failures, tightenable } = evaluate(baseline, measured)
  if (tightenable.length > 0) {
    console.log(
      `Ratchets that can be tightened (run \`node scripts/check-ratchets.mjs --write\`):\n  ${tightenable.join('\n  ')}`,
    )
  }
  if (failures.length > 0) {
    console.error(`Quality ratchets failed:\n  ${failures.join('\n  ')}`)
    process.exitCode = 1
    return
  }
  console.log(
    `Quality ratchets hold: ${Object.keys(baseline.fileSize.ceilings).length} files over ${baseline.fileSize.cap} lines, ${measured.syncDebt} sync-debt comments.`,
  )
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main()

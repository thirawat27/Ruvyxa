#!/usr/bin/env node
/**
 * Build `packages/ruvyxa/runtime/image-codec.wasm` from `crates/ruvyxa_image`.
 *
 * The module is committed, so installing, testing, and publishing need neither
 * clang nor the WebAssembly target. It carries a hash of the sources it came
 * from, and `--check` fails when those sources have changed since.
 *
 * Building needs `rustup target add wasm32-unknown-unknown` and clang 16 or
 * newer. Set LLVM_BIN when clang is not on PATH.
 *
 * Usage:
 *   node scripts/build-image-wasm.mjs          build and write the module
 *   node scripts/build-image-wasm.mjs --check  fail when it is out of date
 */

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const REPO_ROOT = path.resolve(import.meta.dirname, '..')
export const OUTPUT = path.join(REPO_ROOT, 'packages/ruvyxa/runtime/image-codec.wasm')
const TARGET = 'wasm32-unknown-unknown'
const HASH_SECTION = 'ruvyxa-source'

/** The crates whose version decides the output. */
const CODEC_CRATES = ['image-webp', 'libwebp-sys', 'pic-scale', 'png', 'webp', 'zune-jpeg']

function sourceFiles(directory) {
  return readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && !entry.name.endsWith('.md'))
    .map((entry) => path.join(entry.parentPath, entry.name))
}

/** A digest of every input, independent of line endings and path separators. */
export function sourceHash() {
  const files = ['crates/ruvyxa_image', 'crates/ruvyxa_image_wasm']
    .flatMap((directory) => sourceFiles(path.join(REPO_ROOT, directory)))
    .map((file) => ({ file, name: path.relative(REPO_ROOT, file).split(path.sep).join('/') }))
    .sort((left, right) => (left.name < right.name ? -1 : 1))
  const hash = createHash('sha256')
  for (const { file, name } of files) {
    // A release changes the crate versions and nothing the compiler reads.
    const text = readFileSync(file, 'utf8')
      .replaceAll('\r\n', '\n')
      .replace(/^version = .*\n/m, '')
    hash.update(`${name}\0${text}\0`)
  }
  const lock = readFileSync(path.join(REPO_ROOT, 'Cargo.lock'), 'utf8').replaceAll('\r\n', '\n')
  for (const name of CODEC_CRATES) {
    const entry = lock.split('[[package]]').find((block) => block.includes(`\nname = "${name}"\n`))
    if (!entry) throw new Error(`Cargo.lock has no entry for ${name}`)
    hash.update(`${name}@${/^version = "(.+)"$/m.exec(entry)[1]}\0`)
  }
  return hash.digest('hex')
}

/** The source hash a built module carries, or null when it carries none. */
export async function embeddedHash(file = OUTPUT) {
  if (!existsSync(file)) return null
  const module = await WebAssembly.compile(readFileSync(file))
  const [section] = WebAssembly.Module.customSections(module, HASH_SECTION)
  return section ? Buffer.from(section).toString('utf8') : null
}

/** Encode an unsigned LEB128 integer. */
function leb128(value) {
  const bytes = []
  do {
    const byte = value & 0x7f
    value >>>= 7
    bytes.push(value === 0 ? byte : byte | 0x80)
  } while (value !== 0)
  return Buffer.from(bytes)
}

function customSection(name, contents) {
  const label = Buffer.from(name)
  const body = Buffer.concat([leb128(label.length), label, Buffer.from(contents)])
  return Buffer.concat([Buffer.from([0]), leb128(body.length), body])
}

function build() {
  const extension = process.platform === 'win32' ? '.exe' : ''
  const llvmBin =
    process.env.LLVM_BIN ??
    ['C:/Program Files/LLVM/bin', '/opt/homebrew/opt/llvm/bin'].find((directory) =>
      existsSync(path.join(directory, `clang${extension}`)),
    )
  const tool = (name) => (llvmBin ? path.join(llvmBin, name + extension) : name)
  const targetDir = mkdtempSync(path.join(tmpdir(), 'ruvyxa-image-wasm-'))
  const cargoHome = process.env.CARGO_HOME ?? path.join(homedir(), '.cargo')
  const sysroot = execFileSync('rustc', ['--print', 'sysroot'], { encoding: 'utf8' }).trim()
  // Panic messages carry source paths. Remapped, so the published file does not
  // name the directories of whoever built it.
  const remap = [
    [cargoHome, '/cargo'],
    [sysroot, '/rust'],
    [REPO_ROOT, '/ruvyxa'],
  ].map(([from, to]) => `--remap-path-prefix=${path.resolve(from)}=${to}`)
  try {
    execFileSync(
      'cargo',
      [
        'build',
        '--release',
        '--locked',
        '--package=ruvyxa_image_wasm',
        `--target=${TARGET}`,
        '--config=profile.release.panic="abort"',
        '--config=profile.release.lto="fat"',
      ],
      {
        cwd: REPO_ROOT,
        stdio: 'inherit',
        env: {
          ...process.env,
          CARGO_TARGET_DIR: targetDir,
          CARGO_ENCODED_RUSTFLAGS: ['-Ctarget-feature=+simd128', ...remap].join('\x1f'),
          CC_wasm32_unknown_unknown: tool('clang'),
          AR_wasm32_unknown_unknown: tool('llvm-ar'),
          // Encoded because cc-rs splits the plain form on spaces, which a
          // checkout path may contain.
          CC_SHELL_ESCAPED_FLAGS: '1',
          CFLAGS_wasm32_unknown_unknown: [
            '-isystem',
            `"${path.join(REPO_ROOT, 'crates/ruvyxa_image_wasm/libc').split(path.sep).join('/')}"`,
            '-msimd128',
            '-w',
          ].join(' '),
        },
      },
    )
    const built = readFileSync(path.join(targetDir, TARGET, 'release/ruvyxa_image_wasm.wasm'))
    writeFileSync(OUTPUT, Buffer.concat([built, customSection(HASH_SECTION, sourceHash())]))
    console.log(`wrote ${path.relative(REPO_ROOT, OUTPUT)}`)
  } finally {
    rmSync(targetDir, { recursive: true, force: true })
  }
}

async function check() {
  if ((await embeddedHash()) === sourceHash()) {
    console.log('image-codec.wasm matches its sources')
    return
  }
  console.error(
    'packages/ruvyxa/runtime/image-codec.wasm was not built from the current sources.\n' +
      'Run `node scripts/build-image-wasm.mjs` and commit the result.',
  )
  process.exitCode = 1
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.includes('--check')) await check()
  else build()
}

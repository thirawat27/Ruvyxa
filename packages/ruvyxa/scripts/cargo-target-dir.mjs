import { spawnSync } from 'node:child_process'

/**
 * The directory cargo writes build output to for the workspace at `repoRoot`.
 *
 * `<repo>/target` is only cargo's default: `CARGO_TARGET_DIR` or a
 * `build.target-dir` in the user's cargo config moves the build elsewhere, and
 * a script that assumes the default then fails to find a binary cargo just
 * built. Ask cargo instead. Exits the process when cargo cannot answer, since
 * every caller is a build script with nothing sensible to fall back to.
 */
export function cargoTargetDir(repoRoot) {
  const metadata = spawnSync('cargo', ['metadata', '--format-version', '1', '--no-deps'], {
    cwd: repoRoot,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  })
  if (metadata.status !== 0) {
    console.error(metadata.stderr)
    process.exit(metadata.status ?? 1)
  }
  return JSON.parse(metadata.stdout).target_directory
}

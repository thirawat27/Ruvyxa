import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'

import { loadEnvFiles, parseEnvSource } from '../../../packages/ruvyxa/runtime/env-file.mjs'

const table = JSON.parse(
  readFileSync(new URL('../../fixtures/env-file-conformance.json', import.meta.url), 'utf8'),
)

function project(t) {
  const directory = mkdtempSync(path.join(tmpdir(), 'ruvyxa-env-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  return directory
}

describe('.env files', () => {
  for (const { name, source, values } of table.cases) {
    it(`parses ${name}`, () => {
      assert.deepEqual(Object.fromEntries(parseEnvSource(source)), values)
    })
  }

  it('layers .env.local over .env and leaves what is already set', (t) => {
    const directory = project(t)
    writeFileSync(path.join(directory, '.env'), 'A=file\nB=file\nC=file\nD=file\n')
    writeFileSync(path.join(directory, '.env.local'), 'B=local\nC=local\n')
    const environment = { C: 'platform', D: '' }

    loadEnvFiles(directory, environment)

    assert.deepEqual(environment, { A: 'file', B: 'local', C: 'platform', D: '' })
  })

  it('does nothing without files, and names a file it cannot read', (t) => {
    const directory = project(t)
    const environment = {}
    loadEnvFiles(directory, environment)
    assert.deepEqual(environment, {})

    mkdirSync(path.join(directory, '.env'))
    assert.throws(() => loadEnvFiles(directory, environment), /could not read .*\.env/)
  })
})

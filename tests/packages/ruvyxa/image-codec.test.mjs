import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { it } from 'node:test'

import { embeddedHash, OUTPUT, sourceHash } from '../../../scripts/build-image-wasm.mjs'

it('ships the image codec that the crates in this repository describe', async () => {
  // The module is built by hand and committed, so an edit to the codec without
  // a rebuild would leave self-hosted servers resizing with the old one.
  assert.equal(await embeddedHash(), sourceHash(), 'run `node scripts/build-image-wasm.mjs`')
})

it('carries no path from the machine that built the codec', () => {
  assert.doesNotMatch(
    readFileSync(OUTPUT).toString('latin1'),
    /[A-Za-z]:[\\/]Users|\/home\/|\/Users\//,
  )
})

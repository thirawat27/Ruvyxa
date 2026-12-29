import assert from 'node:assert/strict'
import { test } from 'node:test'

import { distTag } from '../../../scripts/dist-tag.mjs'

test('only a finished release becomes the version everybody installs', () => {
  assert.equal(distTag('2.0.0'), 'latest')
  assert.equal(distTag('2.0.0-next.0'), 'next')
  assert.equal(distTag('2.0.0-rc.1'), 'next')
})

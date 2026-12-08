/**
 * The rules `scripts/check-ratchets.mjs` applies, tested against stand-in
 * measurements rather than the repository, so each rule is seen failing on an
 * input built to break it — a gate run only against a tree that passes proves
 * nothing about the trees it is meant to stop.
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  evaluate,
  isMeasuredSource,
  isTestPath,
  lineCount,
  measure,
  syncDebtLines,
  tightened,
} from '../../../scripts/check-ratchets.mjs'

const baseline = (ceilings = {}, syncDebt = 10) => ({
  fileSize: { cap: 100, ceilings },
  syncDebt: { ceiling: syncDebt },
})

describe('file size ratchet', () => {
  it('fails a new file over the cap', () => {
    const { failures } = evaluate(baseline(), {
      sizes: { 'crates/a/src/new.rs': 101 },
      syncDebt: 0,
    })
    assert.equal(failures.length, 1)
    assert.match(failures[0], /new\.rs has 101 lines/)
  })

  it('accepts a new file exactly at the cap', () => {
    const { failures } = evaluate(baseline(), {
      sizes: { 'crates/a/src/new.rs': 100 },
      syncDebt: 0,
    })
    assert.deepEqual(failures, [])
  })

  it('fails a listed file that grew by one line', () => {
    const { failures } = evaluate(baseline({ 'crates/a/src/big.rs': 500 }), {
      sizes: { 'crates/a/src/big.rs': 501 },
      syncDebt: 0,
    })
    assert.equal(failures.length, 1)
    assert.match(failures[0], /grew to 501 lines past its ceiling of 500/)
  })

  it('reports a listed file that shrank as tightenable, not as a failure', () => {
    const result = evaluate(baseline({ 'crates/a/src/big.rs': 500 }), {
      sizes: { 'crates/a/src/big.rs': 450 },
      syncDebt: 10,
    })
    assert.deepEqual(result.failures, [])
    assert.deepEqual(result.tightenable, ['crates/a/src/big.rs: 500 -> 450'])
  })

  it('fails an entry whose file is gone', () => {
    const { failures } = evaluate(baseline({ 'crates/a/src/gone.rs': 500 }), {
      sizes: {},
      syncDebt: 10,
    })
    assert.equal(failures.length, 1)
    assert.match(failures[0], /lists crates\/a\/src\/gone\.rs/)
  })
})

describe('sync debt ratchet', () => {
  it('fails when the count rises by one', () => {
    const { failures } = evaluate(baseline({}, 10), { sizes: {}, syncDebt: 11 })
    assert.equal(failures.length, 1)
    assert.match(failures[0], /rose to 11 past the ceiling of 10/)
  })

  it('counts each marked line once, case-insensitively', () => {
    const source = [
      '// Mirrors `x` in compiler.mjs.',
      '/// Twin of `y` — must stay in sync with z.',
      '// mirrored by the Rust host',
      '// this line names a mirror image and nothing else',
      'const a = 1',
    ].join('\n')
    assert.equal(syncDebtLines(source), 3)
  })
})

describe('tightening', () => {
  it('lowers ceilings and never raises one', () => {
    const next = tightened(baseline({ 'a.rs': 500, 'b.rs': 300 }, 10), {
      sizes: { 'a.rs': 450, 'b.rs': 900 },
      syncDebt: 7,
    })
    assert.deepEqual(next.fileSize.ceilings, { 'a.rs': 450, 'b.rs': 300 })
    assert.equal(next.syncDebt.ceiling, 7)
  })

  it('drops an entry once its file is back under the cap', () => {
    const next = tightened(baseline({ 'a.rs': 500 }), { sizes: { 'a.rs': 80 }, syncDebt: 10 })
    assert.deepEqual(next.fileSize.ceilings, {})
  })
})

describe('what is measured', () => {
  it('counts lines the way an editor shows them', () => {
    assert.equal(lineCount(''), 0)
    assert.equal(lineCount('a'), 1)
    assert.equal(lineCount('a\n'), 1)
    assert.equal(lineCount('a\nb'), 2)
  })

  it('exempts test code from the size cap but still counts its sync debt', () => {
    const files = {
      'crates/a/src/tests.rs': '// mirrors b\n'.repeat(3),
      'crates/a/src/lib.rs': 'fn a() {}\n',
    }
    const measured = measure(Object.keys(files), (path) => files[path])
    assert.deepEqual(measured.sizes, { 'crates/a/src/lib.rs': 1 })
    assert.equal(measured.syncDebt, 3)
  })

  it('recognises the repository test layouts', () => {
    for (const path of [
      'crates/ruvyxa_cli/src/tests.rs',
      'crates/ruvyxa_graph/src/discovery_tests.rs',
      'crates/ruvyxa_axum/tests/serve.rs',
      'packages/@ruvyxa/react/test/flight-decoder.test.mjs',
    ]) {
      assert.ok(isTestPath(path), path)
    }
    assert.ok(!isTestPath('crates/ruvyxa_bundler/src/linker.rs'))
  })

  it('measures crate and package source, not generated or vendored output', () => {
    assert.ok(isMeasuredSource('crates/ruvyxa_bundler/src/linker.rs'))
    assert.ok(isMeasuredSource('packages/ruvyxa/runtime/compiler.mjs'))
    assert.ok(!isMeasuredSource('packages/ruvyxa/dist/index.js'))
    assert.ok(!isMeasuredSource('packages/@ruvyxa/core/dist/index.d.ts'))
    assert.ok(!isMeasuredSource('packages/create-ruvyxa/template/minimal/app/page.tsx'))
    assert.ok(!isMeasuredSource('scripts/check-ratchets.mjs'))
    assert.ok(!isMeasuredSource('examples/demo/app/page.tsx'))
  })
})

import { describe, expect, it } from 'vitest'
import {
  counterTotals,
  remapLoss,
  selectNativeInputs,
  staleInputs,
} from '../../../scripts/coverage-inputs.cjs'

// Minimal Istanbul file coverage: `hits` per statement, `functionHits` per
// function and `arms` (hit counts) per branch.
function fileCoverage(path, hits, functionHits = [], arms = []) {
  const location = { start: { line: 1, column: 0 }, end: { line: 1, column: 1 } }
  return {
    path,
    statementMap: Object.fromEntries(hits.map((_, index) => [index, location])),
    s: Object.fromEntries(hits.map((count, index) => [index, count])),
    fnMap: Object.fromEntries(
      functionHits.map((_, index) => [index, { name: `f${index}`, decl: location, loc: location }]),
    ),
    f: Object.fromEntries(functionHits.map((count, index) => [index, count])),
    branchMap: Object.fromEntries(
      arms.map((counts, index) => [
        index,
        { type: 'if', loc: location, locations: counts.map(() => location) },
      ]),
    ),
    b: Object.fromEntries(arms.map((counts, index) => [index, counts])),
  }
}

describe('coverage counter totals', () => {
  it('counts totals and uncovered counters per metric', () => {
    expect(counterTotals(fileCoverage('/src/A.vue', [1, 0, 2], [0, 3], [[1, 0], [0, 0]]))).toEqual({
      statements: { total: 3, uncovered: 1 },
      functions: { total: 2, uncovered: 1 },
      branches: { total: 4, uncovered: 3 },
    })
  })
})

describe('source-map remap loss', () => {
  it('reports files whose counters shrank and the totals before and after', () => {
    const raw = {
      '/src/VUART.vue': fileCoverage('/src/VUART.vue', [1, 0, 0, 1], [1, 0]),
      '/src/main.js': fileCoverage('/src/main.js', [1, 1]),
    }
    const mapped = {
      '/src/VUART.vue': fileCoverage('/src/VUART.vue', [1, 0], [1]),
      '/src/main.js': fileCoverage('/src/main.js', [1, 1]),
    }
    const loss = remapLoss(raw, mapped)
    expect(loss.files).toEqual([
      {
        file: '/src/VUART.vue',
        raw: {
          statements: { total: 4, uncovered: 2 },
          functions: { total: 2, uncovered: 1 },
          branches: { total: 0, uncovered: 0 },
        },
        mapped: {
          statements: { total: 2, uncovered: 1 },
          functions: { total: 1, uncovered: 0 },
          branches: { total: 0, uncovered: 0 },
        },
      },
    ])
    expect(loss.raw.statements).toEqual({ total: 6, uncovered: 2 })
    expect(loss.mapped.statements).toEqual({ total: 4, uncovered: 1 })
  })

  it('counts a file the remap dropped entirely as a full loss', () => {
    const raw = { '/src/App.vue': fileCoverage('/src/App.vue', [1, 0]) }
    const loss = remapLoss(raw, {})
    expect(loss.files[0].file).toBe('/src/App.vue')
    expect(loss.files[0].mapped.statements).toEqual({ total: 0, uncovered: 0 })
  })
})

describe('native E2E coverage inputs', () => {
  it('uses the shard files of a parallel run in order', () => {
    expect(selectNativeInputs(['browser.json', 'native-1.json', 'native-0.json'])).toEqual({
      files: ['native-0.json', 'native-1.json'],
    })
  })

  it('uses native.json of a serial run', () => {
    expect(selectNativeInputs(['native.json', 'browser.json'])).toEqual({
      files: ['native.json'],
    })
  })

  it('refuses a mix of serial and shard files', () => {
    expect(selectNativeInputs(['native.json', 'native-0.json']).error).toMatch(
      /native\.json.*native-0\.json/,
    )
  })
})

describe('merged E2E coverage freshness', () => {
  const recorded = [
    { name: 'native-0.json', mtimeMs: 10 },
    { name: 'browser.json', mtimeMs: 11 },
  ]

  it('accepts the inputs the merge recorded', () => {
    expect(staleInputs(recorded, recorded)).toEqual([])
  })

  it('reports an input that changed after the merge', () => {
    expect(
      staleInputs(recorded, [
        { name: 'native-0.json', mtimeMs: 20 },
        { name: 'browser.json', mtimeMs: 11 },
      ]),
    ).toEqual(['native-0.json'])
  })

  it('reports an input the merge did not use', () => {
    expect(staleInputs(recorded, [...recorded, { name: 'native-1.json', mtimeMs: 5 }])).toEqual([
      'native-1.json',
    ])
  })

  it('treats a merge without a record as stale', () => {
    expect(staleInputs(null, recorded)).toEqual(['native-0.json', 'browser.json'])
  })
})

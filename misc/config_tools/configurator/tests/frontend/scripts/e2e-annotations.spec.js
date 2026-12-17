// SPDX-License-Identifier: BSD-3-Clause
import { describe, expect, it } from 'vitest'
import { githubAnnotations } from '../../../scripts/e2e-retry.cjs'

describe('githubAnnotations', () => {
  it('writes one error annotation per failed test with its diagnostic', () => {
    const lines = githubAnnotations(
      [{ name: 'opens, the board: 50%', error: "  error: 'timeout'\n  code: 'ERR'" }],
      'unused',
    )
    expect(lines).toEqual([
      "::error title=E2E failure%3A opens%2C the board%3A 50%25::  error: 'timeout'%0A  code: 'ERR'",
    ])
  })

  it('falls back to the tail of the output when no test was reported', () => {
    const output = Array.from({ length: 60 }, (_, index) => `line ${index}`).join('\n')
    const [line, ...rest] = githubAnnotations([], output)
    expect(rest).toEqual([])
    expect(line.startsWith('::error title=E2E run failed before reporting a test::')).toBe(true)
    expect(line).toContain('line 59')
    expect(line).not.toContain('line 19%0A')
  })

  it('caps the count and the message length', () => {
    const failures = Array.from({ length: 12 }, (_, index) => ({
      name: `t${index}`,
      error: 'x'.repeat(5000),
    }))
    const lines = githubAnnotations(failures, '')
    expect(lines).toHaveLength(10)
    expect(lines[0].length).toBeLessThan(4200)
  })
})

describe('githubAnnotations with a failed hook', () => {
  it('reports the cause and leaves out the tests it cancelled', () => {
    const lines = githubAnnotations(
      [
        { name: 'first', error: 'cancelled', cancelled: true },
        { name: 'Suite', error: "error: 'driver not found'", hook: true },
      ],
      '',
    )
    expect(lines).toEqual(["::error title=E2E failure%3A Suite::error: 'driver not found'"])
  })
})

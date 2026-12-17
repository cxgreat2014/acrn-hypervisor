import { describe, expect, it } from 'vitest'
import { retryDecision, SESSION_LOSS, tapFailures } from '../../../scripts/e2e-retry.cjs'

// Shape of node 22 `--test-reporter=tap` output for a describe() with two
// failing tests and one passing test.
const TAP = `TAP version 13
# Subtest: Configurator
    # Subtest: A edits
    not ok 1 - A edits
      ---
      duration_ms: 0.697058
      type: 'test'
      failureType: 'testCodeFailure'
      error: '3 == 4'
      code: 'ERR_ASSERTION'
      name: 'AssertionError'
      ...
    # Subtest: B saves
    not ok 2 - B saves
      ---
      duration_ms: 0.084546
      type: 'test'
      failureType: 'testCodeFailure'
      error: 'invalid session id: session deleted'
      code: 'ERR_TEST_FAILURE'
      ...
    # Subtest: C ok
    ok 3 - C ok
      ---
      duration_ms: 0.097471
      type: 'test'
      ...
    1..3
not ok 1 - Configurator
  ---
  duration_ms: 1.520797
  type: 'suite'
  failureType: 'subtestsFailed'
  error: '2 subtests failed'
  code: 'ERR_TEST_FAILURE'
  ...
1..1
# tests 3
# pass 1
# fail 2
`

describe('E2E retry decision', () => {
  it('retries when the only failures are lost sessions', () => {
    expect(retryDecision([{ name: 'B saves', error: 'invalid session id' }], TAP)).toEqual({
      retry: true,
      realFailures: [],
    })
  })

  it('does not retry when an assertion failed beside a lost session', () => {
    const failures = [
      { name: 'A', error: 'AssertionError: expected 3 to equal 4' },
      { name: 'B', error: 'no such session' },
    ]
    expect(retryDecision(failures, TAP)).toEqual({ retry: false, realFailures: ['A'] })
  })

  it('retries a run that died before reporting tests', () => {
    expect(retryDecision([], 'tauri-driver: session not created: WebKit crashed').retry).toBe(
      true,
    )
  })

  it('does not retry a plain failure', () => {
    expect(retryDecision([], 'Error: Cannot find module tests/e2e/missing.js')).toEqual({
      retry: false,
      realFailures: [],
    })
  })

  it('classifies only the error, not the test name', () => {
    const failures = [{ name: 'logs invalid session id', error: 'AssertionError: 1 == 2' }]
    expect(retryDecision(failures, TAP)).toEqual({
      retry: false,
      realFailures: ['logs invalid session id'],
    })
  })

  it('tapFailures ignores the failing suite and keeps leaf tests', () => {
    const failures = tapFailures(TAP)
    expect(failures.map((failure) => failure.name)).toEqual(['A edits', 'B saves'])
    expect(failures[0].error).toContain("error: '3 == 4'")
    expect(failures[1].error).toMatch(SESSION_LOSS)
    expect(failures[0].error).not.toMatch(SESSION_LOSS)
  })
})

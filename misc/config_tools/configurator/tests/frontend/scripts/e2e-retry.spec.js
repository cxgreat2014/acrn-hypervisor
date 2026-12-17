import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  reportedFailures,
  retryDecision,
  SESSION_LOSS,
  tapFailures,
  withTapReporter,
} from '../../../scripts/e2e-retry.cjs'

// Real node 22 output (stack frames removed), captured with
// --test-reporter=tap: a worker whose process died before it reported a test,
// and a describe() with an AssertionError whose diff mentions a lost session
// next to a real WebDriver session loss.
const fixture = (name) =>
  readFileSync(path.join(process.cwd(), 'tests/frontend/scripts/fixtures', name), 'utf8')
const WORKER_DIED = fixture('worker-died.tap')
const ASSERTION = fixture('assertion.tap')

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

  it('treats an assertion that mentions a lost session as a real failure', () => {
    expect(retryDecision(tapFailures(ASSERTION), ASSERTION)).toEqual({
      retry: false,
      realFailures: ['logs are clean'],
    })
  })

  it('retries a worker that died before reporting any test', () => {
    expect(retryDecision(tapFailures(WORKER_DIED), WORKER_DIED)).toEqual({
      retry: true,
      realFailures: [],
    })
  })

  it('does not retry a worker that died without a lost session', () => {
    const output = WORKER_DIED.replace(/invalid session id: session deleted/, 'segfault')
    expect(retryDecision(tapFailures(output), output).retry).toBe(false)
  })

  it('reads the same decision from the JSON reporter results', () => {
    const tests = [
      { name: 'logs are clean', status: 'fail', error: "+ 'log: invalid session id seen'",
        errorCode: 'ERR_ASSERTION', errorName: 'AssertionError' },
      { name: 'lost', status: 'fail', error: 'invalid session id: session deleted',
        errorCode: 'ERR_TEST_FAILURE', errorName: 'WebDriverError' },
      { name: 'passes', status: 'pass' },
    ]
    expect(retryDecision(reportedFailures(tests, ''), '')).toEqual({
      retry: false,
      realFailures: ['logs are clean'],
    })
    const died = [{ name: 'dies.test.cjs', status: 'fail', error: 'test failed', exited: true }]
    expect(retryDecision(reportedFailures(died, WORKER_DIED), WORKER_DIED).retry).toBe(true)
    expect(reportedFailures(null, ASSERTION).map((failure) => failure.name)).toEqual([
      'logs are clean',
      'lost',
    ])
  })

  it('tapFailures ignores the failing suite and keeps leaf tests', () => {
    const failures = tapFailures(TAP)
    expect(failures.map((failure) => failure.name)).toEqual(['A edits', 'B saves'])
    expect(failures[0].error).toContain("error: '3 == 4'")
    expect(failures[1].error).toMatch(SESSION_LOSS)
    expect(failures[0].error).not.toMatch(SESSION_LOSS)
  })
})

// Real node 22 output for a describe() whose before() hook threw: the suite
// carries the hook's error and its tests are only cancelled.
const HOOK_FAILED = fixture('hook-failed.tap')

describe('a failed before() hook', () => {
  it('tapFailures keeps the suite whose hook failed and flags the cancelled tests', () => {
    const failures = tapFailures(HOOK_FAILED)
    expect(failures.map((failure) => [failure.name, failure.hook, failure.cancelled])).toEqual([
      ['first', false, true],
      ['second', false, true],
      ['Suite', true, false],
    ])
    expect(failures[2].error).toContain('session not created')
  })

  it('retries when the hook lost the WebDriver session', () => {
    expect(retryDecision(tapFailures(HOOK_FAILED), HOOK_FAILED)).toEqual({
      retry: true,
      realFailures: [],
    })
  })

  it('does not retry another hook failure and names the suite', () => {
    const output = HOOK_FAILED.replace('session not created: driver refused', 'driver not found')
    expect(retryDecision(tapFailures(output), output)).toEqual({
      retry: false,
      realFailures: ['Suite'],
    })
  })

  it('falls back to the output when only cancelled tests were reported', () => {
    const tests = [
      { name: 'first', status: 'fail', error: 'test did not finish', cancelled: true },
      { name: 'second', status: 'fail', error: 'test did not finish', cancelled: true },
    ]
    expect(retryDecision(reportedFailures(tests, ''), 'x session not created y')).toEqual({
      retry: true,
      realFailures: [],
    })
    expect(retryDecision(reportedFailures(tests, ''), 'driver not found')).toEqual({
      retry: false,
      realFailures: ['first', 'second'],
    })
  })
})

describe('withTapReporter', () => {
  // Node 24 prints the spec reporter even when its output is piped; the
  // runners parse TAP.
  it('asks for the TAP reporter', () => {
    expect(withTapReporter(['--test', '--test-timeout=1'])).toEqual([
      '--test',
      '--test-timeout=1',
      '--test-reporter=tap',
    ])
  })

  it('keeps a reporter the caller chose', () => {
    const options = ['--test', '--test-reporter=spec']
    expect(withTapReporter(options)).toEqual(options)
  })
})

// SPDX-License-Identifier: BSD-3-Clause

/**
 * Decide whether a failed WebDriver run may be retried.
 *
 * Long WebKit and WebView2 runs occasionally lose the WebDriver session
 * without a product failure, so the runners retry such a run once. A retry
 * must never hide a real failure: it is allowed only when every failed test
 * of the first run failed because the session was lost. Pure functions; the
 * runners (e2e-parallel.cjs, e2e-run.cjs) do the I/O.
 */

const SESSION_LOSS = /invalid session id|session deleted|no such session|session not created/i

const NOT_OK = /^(\s*)not ok \d+ - (.*)$/

function indentation(line) {
    return line.length - line.trimStart().length
}

/**
 * Failed leaf tests of node:test TAP output, each with the text of its YAML
 * diagnostic block. Suites (describe blocks, `type: 'suite'`) only repeat
 * that their subtests failed and are skipped, except a suite whose before()
 * or after() hook failed: it carries the hook's error (`hook`), and its
 * tests are only cancelled (`cancelled`). `assertion` marks a failed
 * assertion (always a real failure, whatever its text says); `exited` marks
 * the entry node:test writes for a test file whose process ended before it
 * reported its tests (it carries `exitCode` and `signal`).
 */
function tapFailures(output) {
    const lines = String(output).split(/\r?\n/)
    const failures = []
    for (let index = 0; index < lines.length; index += 1) {
        const match = NOT_OK.exec(lines[index])
        if (!match) {
            continue
        }
        const indent = match[1].length
        const block = []
        for (let next = index + 1; next < lines.length; next += 1) {
            const line = lines[next]
            if (line.trim() !== '' && indentation(line) <= indent) {
                break
            }
            block.push(line)
        }
        const error = block.join('\n')
        const hook = /^\s*failureType: 'hookFailed'\s*$/m.test(error)
        if (/^\s*type: 'suite'\s*$/m.test(error) && !hook) {
            continue
        }
        failures.push({
            name: match[2].replace(/\\#/g, '#').trim(),
            error,
            assertion: /^\s*(code: 'ERR_ASSERTION'|name: 'AssertionError')\s*$/m.test(error),
            exited: /^\s*exitCode: /m.test(error),
            hook,
            cancelled: /^\s*failureType: 'cancelledByParent'\s*$/m.test(error),
        })
    }
    return failures
}

/**
 * Failed tests of one run from the JSON reporter results
 * (e2e-results-reporter.mjs), or from the TAP output when there are none.
 */
function reportedFailures(tests, output) {
    if (!tests) {
        return tapFailures(output)
    }
    return tests.filter(test => test.status === 'fail').map(test => ({
        name: test.name,
        error: test.error || '',
        assertion: test.errorCode === 'ERR_ASSERTION' || test.errorName === 'AssertionError',
        exited: Boolean(test.exited),
        hook: false,
        cancelled: Boolean(test.cancelled),
    }))
}

/**
 * `failures` are the failed tests of the first run; `output` is its complete
 * output. A lost session is a failure whose error mentions it and that is not
 * a failed assertion. Retry when every reported failure is a lost session, or
 * when no test reported a failure (none at all, or only the entry of a test
 * process that died) but the output shows a lost session. Tests cancelled
 * by a failed hook say nothing about the cause: the hook's own failure
 * decides, or the output when the hook was not reported. `realFailures`
 * names the failures a retry must not hide.
 */
function retryDecision(failures, output) {
    const reported = failures.filter(failure => !failure.exited && !failure.cancelled)
    const realFailures = reported
        .filter(failure => failure.assertion || !SESSION_LOSS.test(failure.error || ''))
        .map(failure => failure.name)
    if (reported.length > 0) {
        return {retry: realFailures.length === 0, realFailures}
    }
    const retry = SESSION_LOSS.test(String(output))
    const cancelled = failures.filter(failure => failure.cancelled).map(failure => failure.name)
    return {retry, realFailures: retry ? [] : cancelled}
}

const MAX_ANNOTATIONS = 10
const MAX_MESSAGE = 4000
const TAIL_LINES = 40

function escapeData(text) {
    return String(text).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A')
}

function escapeProperty(text) {
    return escapeData(text).replace(/:/g, '%3A').replace(/,/g, '%2C')
}

/**
 * GitHub Actions error annotations for a failed run: one per failed test
 * (at most 10, each message cut to 4000 characters), or, when no test was
 * reported, the last 40 lines of the output. Tests cancelled by a failed
 * hook are left out when the hook itself is reported. Annotations can be
 * read from the public check-run API, unlike the job log.
 */
function githubAnnotations(allFailures, output) {
    const causes = allFailures.filter(failure => !failure.cancelled)
    const failures = causes.length > 0 ? causes : allFailures
    if (failures.length === 0) {
        const tail = String(output).trimEnd().split(/\r?\n/).slice(-TAIL_LINES).join('\n')
        return [`::error title=E2E run failed before reporting a test::${escapeData(tail.slice(-MAX_MESSAGE))}`]
    }
    return failures.slice(0, MAX_ANNOTATIONS).map(failure =>
        `::error title=${escapeProperty(`E2E failure: ${failure.name}`)}::`
        + escapeData(String(failure.error || '').slice(0, MAX_MESSAGE)))
}

/**
 * `node --test` options with the TAP reporter that tapFailures() parses,
 * unless the caller chose a reporter. Node 24 prints the spec reporter even
 * when its output is piped.
 */
function withTapReporter(options) {
    return options.some(option => option.startsWith('--test-reporter'))
        ? options
        : [...options, '--test-reporter=tap']
}

module.exports = {
    SESSION_LOSS, githubAnnotations, reportedFailures, retryDecision, tapFailures, withTapReporter,
}

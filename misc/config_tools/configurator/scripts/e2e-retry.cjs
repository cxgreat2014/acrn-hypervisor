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
 * that their subtests failed and are skipped.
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
        if (/^\s*type: 'suite'\s*$/m.test(error)) {
            continue
        }
        failures.push({name: match[2].replace(/\\#/g, '#').trim(), error})
    }
    return failures
}

/**
 * `failures` are the failed tests of the first run ({name, error}); `output`
 * is its complete output. Retry when every failure is a lost session, or
 * when no test reported a failure but the output shows a lost session (the
 * worker died before it could report). `realFailures` names the failures a
 * retry must not hide.
 */
function retryDecision(failures, output) {
    const realFailures = failures
        .filter(failure => !SESSION_LOSS.test(failure.error || ''))
        .map(failure => failure.name)
    if (failures.length > 0) {
        return {retry: realFailures.length === 0, realFailures}
    }
    return {retry: SESSION_LOSS.test(String(output)), realFailures}
}

module.exports = {SESSION_LOSS, retryDecision, tapFailures}

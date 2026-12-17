// SPDX-License-Identifier: BSD-3-Clause

/**
 * node:test reporter that records every finished test as JSON.
 *
 * scripts/e2e-parallel.cjs adds it next to the TAP reporter so the runner can
 * read test names, outcomes and durations without parsing TAP text. Suites
 * (describe blocks) are omitted; only leaf tests are written.
 */
export default async function* e2eResultsReporter(source) {
    const tests = []
    for await (const event of source) {
        if (event.type !== 'test:pass' && event.type !== 'test:fail') {
            continue
        }
        const {data} = event
        if (data.details?.type === 'suite') {
            continue
        }
        let status = event.type === 'test:pass' ? 'pass' : 'fail'
        if (data.skip !== undefined) {
            status = 'skip'
        } else if (data.todo !== undefined) {
            status = 'todo'
        }
        const entry = {
            name: data.name,
            nesting: data.nesting,
            status,
            durationMs: Math.round(data.details?.duration_ms ?? 0),
        }
        if (status === 'fail') {
            // e2e-retry.cjs tells a lost WebDriver session from a real
            // failure by this text.
            const error = data.details?.error
            const cause = error?.cause ?? error
            entry.error = String(cause?.message ?? '')
            entry.errorCode = cause?.code ?? error?.code ?? null
            entry.errorName = cause?.name ?? null
            // node:test reports a test file whose process ended before it
            // reported its tests as one failure with the exit status.
            entry.exited = error?.exitCode !== undefined || error?.signal !== undefined
            // A test cancelled because a hook of its suite failed; the
            // cause is in the output, not in this entry.
            entry.cancelled = error?.failureType === 'cancelledByParent'
        }
        tests.push(entry)
    }
    yield `${JSON.stringify({tests}, null, 2)}\n`
}

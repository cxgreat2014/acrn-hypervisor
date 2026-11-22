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
        tests.push({
            name: data.name,
            nesting: data.nesting,
            status,
            durationMs: Math.round(data.details?.duration_ms ?? 0),
        })
    }
    yield `${JSON.stringify({tests}, null, 2)}\n`
}

// SPDX-License-Identifier: BSD-3-Clause

/**
 * Pure helpers for the E2E coverage scripts (e2e-coverage.cjs, coverage.cjs).
 *
 * - counterTotals() / remapLoss(): how many statement, function and branch
 *   counters each source file had before and after the source-map remap.
 *   Compiled Vue template code often has no original position and is dropped
 *   by the remap, which shrinks the gate's denominator; the loss is reported,
 *   never enforced, because part of it is compiler-generated code.
 * - selectNativeInputs(): which native coverage files belong to one run.
 * - staleInputs(): whether coverage/e2e/merged.json still reflects the input
 *   files it was built from.
 */

const METRICS = ['statements', 'functions', 'branches']

function tally(counts) {
    return {total: counts.length, uncovered: counts.filter(count => count === 0).length}
}

function counterTotals(fileCoverage) {
    return {
        statements: tally(Object.values(fileCoverage.s || {})),
        functions: tally(Object.values(fileCoverage.f || {})),
        branches: tally(Object.values(fileCoverage.b || {}).flat()),
    }
}

function emptyTotals() {
    return Object.fromEntries(METRICS.map(metric => [metric, {total: 0, uncovered: 0}]))
}

function addTotals(sum, totals) {
    for (const metric of METRICS) {
        sum[metric].total += totals[metric].total
        sum[metric].uncovered += totals[metric].uncovered
    }
}

/**
 * Compare raw (instrumented-coordinate) coverage with its remapped form, both
 * keyed by source file. `files` lists every file that lost counters.
 */
function remapLoss(raw, mapped) {
    const rawSum = emptyTotals()
    const mappedSum = emptyTotals()
    const files = []
    for (const file of Object.keys(raw).sort()) {
        const before = counterTotals(raw[file])
        const after = mapped[file] ? counterTotals(mapped[file]) : emptyTotals()
        addTotals(rawSum, before)
        addTotals(mappedSum, after)
        if (METRICS.some(metric => after[metric].total < before[metric].total)) {
            files.push({file, raw: before, mapped: after})
        }
    }
    return {raw: rawSum, mapped: mappedSum, files}
}

/**
 * Native inputs of one run: the shard files of e2e-parallel.cjs, or the
 * native.json of a serial run. Both at once means one of them is left over
 * from an earlier run.
 */
function selectNativeInputs(names) {
    const shards = names.filter(name => /^native-\d+\.json$/.test(name))
        .sort((a, b) => Number(a.match(/\d+/)[0]) - Number(b.match(/\d+/)[0]))
    const serial = names.includes('native.json')
    if (serial && shards.length > 0) {
        return {
            error: `Both native.json and ${shards.join(', ')} exist in coverage/e2e; ` +
                'one of them is left over from an earlier run. Rerun the E2E coverage suite.',
        }
    }
    return {files: shards.length > 0 ? shards : ['native.json']}
}

/**
 * Names of current inputs ({name, mtimeMs}) that the merge did not record
 * with the same modification time. A missing record makes every input stale.
 */
function staleInputs(recorded, current) {
    const known = new Map((recorded || []).map(input => [input.name, input.mtimeMs]))
    return current
        .filter(input => known.get(input.name) !== input.mtimeMs)
        .map(input => input.name)
}

module.exports = {counterTotals, remapLoss, selectNativeInputs, staleInputs}

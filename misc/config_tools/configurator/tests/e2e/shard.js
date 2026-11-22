import {readFileSync, writeFileSync} from 'node:fs'

/**
 * Decide which native tests this worker runs.
 *
 * Node's --test-shard only shards files, so scripts/e2e-parallel.cjs starts
 * one process per shard and every process registers the whole suite through
 * this filter. With E2E_SHARD_PLAN the runner passes a duration-balanced
 * {shards, assignments: {testName: shard}} map built from earlier runs. Tests
 * that the plan does not name (new tests, or no timings yet) fall back to
 * ordinal % shards. Every process computes the same answer, so each test runs
 * in exactly one shard, and tests keep their declaration order within a shard.
 *
 * With E2E_SHARD_MANIFEST the process writes every registered test and its
 * shard on exit, which lets the runner verify that the shards together ran
 * the whole suite.
 */
export function createShardFilter({
    shard = 0,
    shards = 1,
    planFile = '',
    manifestFile = '',
} = {}) {
    let assignments = null
    if (shards > 1 && planFile) {
        const plan = JSON.parse(readFileSync(planFile, 'utf8'))
        if (plan.shards === shards) {
            assignments = new Map(Object.entries(plan.assignments))
        }
    }
    const registered = []
    if (manifestFile) {
        process.once('exit', () => {
            writeFileSync(manifestFile, JSON.stringify({
                shard, shards, planned: assignments !== null, tests: registered,
            }, null, 2))
        })
    }
    return function selected(name) {
        const ordinal = registered.length
        const owner = shards > 1
            ? (assignments?.get(name) ?? ordinal % shards)
            : 0
        registered.push({name, ordinal, shard: owner})
        return owner === shard
    }
}

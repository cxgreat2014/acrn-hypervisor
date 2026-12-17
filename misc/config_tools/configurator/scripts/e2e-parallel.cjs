#!/usr/bin/env node
// SPDX-License-Identifier: BSD-3-Clause

/**
 * Run the E2E suites with independently isolated workers.
 *
 * The native suite has one Tauri application and one WebDriver session per
 * worker. Each worker gets its own shard environment, temporary HOME/config,
 * ports, artifacts directory and (in coverage mode) native-<shard>.json.
 *
 * Scheduling:
 * - Native tests are split by a duration-balanced plan (longest processing
 *   time first) built from test-results/e2e/timings[-coverage].json, which
 *   every passing run refreshes. Without timings, or with
 *   E2E_BALANCE=round-robin, tests fall back to ordinal % shards.
 * - The browser suite starts in the lane of the first native worker that
 *   finishes, so at most E2E_SHARDS WebKit sessions run at a time. The plan
 *   reserves the browser suite's duration in one lane.
 * - A worker is retried once, and only that worker, when its WebDriver
 *   session was lost; the other workers keep running and keep their results.
 * - After the run the shard manifests must show that every registered native
 *   test ran in exactly one shard.
 *
 * - On Linux every job attempt runs on its own private virtual display
 *   (e2e-display.cjs: Xvfb plus openbox by default, E2E_DISPLAY=host for the
 *   current desktop), which is torn down after the attempt and on signals.
 *
 * On Windows only the WebView2 suite exists, so it runs as a single job on
 * the desktop.
 */
const {spawn} = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const {pathToFileURL} = require('node:url')
const {
    checkTools, describeMode, displayMode, killAllDisplaysNow, signalTree, startDisplay,
    stopAllDisplays,
} = require('./e2e-display.cjs')
const {retryDecision, tapFailures} = require('./e2e-retry.cjs')

const packageRoot = path.resolve(__dirname, '..')
const e2eDir = path.join(packageRoot, 'coverage', 'e2e')
const e2eResultsRoot = path.join(packageRoot, 'test-results', 'e2e')
const resultsDir = path.join(e2eResultsRoot, 'parallel')
const coverage = process.env.E2E_COVERAGE === 'true'
const platformWindows = process.platform === 'win32'
// Coverage builds are slower, so keep their durations apart.
const timingsFile = path.join(e2eResultsRoot,
    coverage ? 'timings-coverage.json' : 'timings.json')
const reporter = pathToFileURL(path.join(__dirname, 'e2e-results-reporter.mjs')).href
const balance = process.env.E2E_BALANCE === 'round-robin' ? 'round-robin' : 'timings'
const requestedShards = Number.parseInt(process.env.E2E_SHARDS || '', 10)
// Two native workers stay the default because stability comes first. With the
// browser suite in the first free lane, a default run never has more than two
// WebKit sessions on the display, as in the earlier two-shard runner. Three
// and four workers were faster on the 20-thread WSLg host (scripts/README.md),
// but each of them failed a UI race before the latest fixes, and four workers
// have only a few clean repeats since then, all on one loaded host. Raise
// E2E_SHARDS on a host where more workers have been measured to be stable.
const DEFAULT_SHARDS = 2
const shardCount = platformWindows
    ? 1
    : Math.max(1, Math.min(8, Number.isFinite(requestedShards)
        ? requestedShards
        : DEFAULT_SHARDS))
// Weight of a test the timings file knows by name but has no duration for.
const DEFAULT_TEST_MS = 5000
// Printed by the suites when a WebDriver click failed and was replaced by a
// DOM click; counted per job in the summary.
const CLICK_FALLBACK = /^.*E2E click fallback:.*$/gm

let display
try {
    display = displayMode()
    checkTools(display)
} catch (error) {
    console.error(error.message)
    process.exit(1)
}

fs.rmSync(resultsDir, {recursive: true, force: true})
fs.mkdirSync(resultsDir, {recursive: true})

if (coverage) {
    fs.mkdirSync(e2eDir, {recursive: true})
    for (const name of fs.readdirSync(e2eDir)) {
        // Inputs and every output derived from them, so a run that fails
        // before merging leaves nothing a later check could mistake for its
        // result.
        if (/^native(-\d+)?\.json$/.test(name) || name === 'browser.json' ||
            ['merged.json', 'merged.inputs.json', 'dropped.json', 'remap-loss.json']
                .includes(name)) {
            fs.rmSync(path.join(e2eDir, name), {force: true})
        }
    }
}

function readTimings() {
    try {
        const timings = JSON.parse(fs.readFileSync(timingsFile, 'utf8'))
        if (timings.version === 1 && timings.tests && typeof timings.tests === 'object') {
            return timings
        }
    } catch {
        // Missing or unreadable timings only disable the balanced plan.
    }
    return null
}

/**
 * Longest-processing-time-first assignment of the known native tests. Lane 0
 * starts with the browser suite's duration because that suite runs after the
 * first native worker that finishes.
 */
function balancedPlan(timings, shards, withBrowser) {
    if (shards < 2 || balance !== 'timings' || !timings ||
        Object.keys(timings.tests).length === 0) {
        return null
    }
    const loads = new Array(shards).fill(0)
    if (withBrowser) {
        loads[0] += timings.suites?.browser || 0
    }
    const entries = Object.entries(timings.tests)
        .map(([name, ms]) => [name, Number(ms) > 0 ? Number(ms) : DEFAULT_TEST_MS])
        .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
    const assignments = {}
    for (const [name, ms] of entries) {
        let lane = 0
        for (let index = 1; index < shards; index += 1) {
            if (loads[index] < loads[lane]) {
                lane = index
            }
        }
        assignments[name] = lane
        loads[lane] += ms
    }
    return {
        shards,
        expectedLoadMs: loads.map(Math.round),
        assignments,
    }
}

function baseEnvironment() {
    return {
        ...process.env,
        E2E_COVERAGE: coverage ? 'true' : process.env.E2E_COVERAGE || 'false',
    }
}

const timings = readTimings()
const nativeJobs = []
let browserJob = null
let plan = null
if (platformWindows) {
    nativeJobs.push({
        label: 'windows',
        file: 'tests/e2e/windows.e2e.js',
        timeout: '1800000',
        env: {...baseEnvironment(), E2E_SHARD: '0', E2E_SHARDS: '1'},
    })
} else {
    plan = balancedPlan(timings, shardCount, true)
    const planFile = path.join(resultsDir, 'plan.json')
    if (plan) {
        fs.writeFileSync(planFile, JSON.stringify(plan, null, 2))
    }
    for (let shard = 0; shard < shardCount; shard += 1) {
        const env = {
            ...baseEnvironment(),
            E2E_SHARD: String(shard),
            E2E_SHARDS: String(shardCount),
            E2E_SHARD_MANIFEST: path.join(resultsDir, `native-${shard}.manifest.json`),
        }
        delete env.E2E_SHARD_PLAN
        if (plan) {
            env.E2E_SHARD_PLAN = planFile
        }
        nativeJobs.push({
            label: `native#${shard}`,
            shard,
            file: 'tests/e2e/configurator.e2e.js',
            timeout: '1800000',
            results: true,
            env,
        })
    }
    browserJob = {
        label: 'browser',
        file: 'tests/e2e/browser.e2e.js',
        timeout: '900000',
        results: true,
        env: {...baseEnvironment(), E2E_SHARD: '0', E2E_SHARDS: '1'},
    }
}

const runStarted = process.hrtime.bigint()

function elapsedSeconds() {
    return Number(process.hrtime.bigint() - runStarted) / 1e9
}

function readJson(file) {
    try {
        return JSON.parse(fs.readFileSync(file, 'utf8'))
    } catch {
        return null
    }
}

const runningChildren = new Set()

function spawnJob(job, env, log) {
    return new Promise(resolve => {
        const reporterArgs = job.results
            ? [
                '--test-reporter=tap', '--test-reporter-destination=stdout',
                `--test-reporter=${reporter}`, `--test-reporter-destination=${job.resultsPath}`,
            ]
            : []
        const child = spawn(process.execPath, [
            '--test',
            '--test-concurrency=1',
            `--test-timeout=${job.timeout}`,
            ...reporterArgs,
            job.file,
        ], {
            cwd: packageRoot,
            env,
            stdio: ['ignore', 'pipe', 'pipe'],
        })
        runningChildren.add(child)
        let output = ''
        const collect = chunk => {
            output += chunk
            log.write(chunk)
        }
        child.stdout.on('data', collect)
        child.stderr.on('data', collect)
        child.once('error', error => {
            runningChildren.delete(child)
            output += `\n${error}`
            log.write(`\nspawn error: ${error.stack || error}\n`)
            resolve({output, status: null})
        })
        child.once('close', status => {
            runningChildren.delete(child)
            resolve({output, status})
        })
    })
}

async function runOnce(job, attempt) {
    const base = job.label.replace('#', '-')
    const suffix = attempt > 1 ? `.retry-${attempt - 1}` : ''
    const logPath = path.join(resultsDir, `${base}${suffix}.log`)
    const resultsPath = path.join(resultsDir, `${base}${suffix}.results.json`)
    const log = fs.createWriteStream(logPath)
    const started = elapsedSeconds()
    let outcome
    let session = null
    try {
        if (!interrupted) {
            session = await startDisplay({
                mode: display,
                env: job.env,
                logPath: path.join(resultsDir, `${base}${suffix}.display.log`),
            })
            if (session.mode !== 'host') {
                log.write(`# E2E display ${session.display} (${describeMode(session.mode)})\n`)
            }
        }
        // After a signal no new suite process may start: the signal handler
        // only stops the processes and displays that exist when it runs.
        if (interrupted) {
            outcome = {output: 'E2E run interrupted; this job was not started.\n', status: null}
            log.write(outcome.output)
        } else {
            outcome = await spawnJob({...job, resultsPath}, session.env, log)
        }
    } catch (error) {
        outcome = {output: `E2E display error: ${error.message}\n`, status: null}
        log.write(outcome.output)
    } finally {
        if (session) {
            await session.stop()
        }
        await new Promise(resolve => log.end(resolve))
    }
    return {
        job, attempt, output: outcome.output, status: outcome.status, logPath, started,
        ended: elapsedSeconds(),
        tests: job.results ? readJson(resultsPath)?.tests || null : null,
        clickFallbacks: (outcome.output.match(CLICK_FALLBACK) || []).length,
    }
}

function counts(output) {
    const tests = /# tests (\d+)/.exec(output)
    const pass = /# pass (\d+)/.exec(output)
    const fail = /# fail (\d+)/.exec(output)
    return {
        tests: tests ? Number(tests[1]) : 0,
        pass: pass ? Number(pass[1]) : 0,
        fail: fail ? Number(fail[1]) : 0,
    }
}

function failed(result) {
    const summary = counts(result.output)
    return result.status !== 0 || summary.fail > 0 ||
        /^not ok \d/m.test(result.output) || summary.pass === 0
}

// Failed tests of one run: from the JSON reporter when it wrote results,
// otherwise from the TAP output.
function failedTests(result) {
    if (result.tests) {
        return result.tests
            .filter(test => test.status === 'fail')
            .map(test => ({name: test.name, error: test.error || ''}))
    }
    return tapFailures(result.output)
}

async function runWithRetry(job) {
    const first = await runOnce(job, 1)
    if (!failed(first)) {
        return {...first, attempts: [first], realFailures: []}
    }
    const decision = retryDecision(failedTests(first), first.output)
    if (!decision.retry) {
        return {...first, attempts: [first], realFailures: decision.realFailures}
    }
    console.error(`${job.label}: WebDriver session was lost; retrying this worker once.`)
    const second = await runOnce(job, 2)
    return {...second, attempts: [first, second], realFailures: []}
}

/**
 * Check that the native shards together ran every registered test exactly
 * once. Returns a list of problems; an empty list means the split was sound.
 */
function verifyNativeCoverage(results) {
    const problems = []
    const manifests = results.map(result => readJson(result.job.env.E2E_SHARD_MANIFEST))
    if (manifests.some(manifest => !manifest)) {
        return ['a native shard wrote no test manifest']
    }
    const registered = manifests[0].tests.map(test => `${test.name}\u0000${test.shard}`)
    for (const manifest of manifests.slice(1)) {
        const other = manifest.tests.map(test => `${test.name}\u0000${test.shard}`)
        if (other.join('\n') !== registered.join('\n')) {
            problems.push(`native#${manifest.shard} registered a different test list or split`)
        }
    }
    const expected = new Map()
    for (const test of manifests[0].tests) {
        const key = `${test.shard}\u0000${test.name}`
        expected.set(key, (expected.get(key) || 0) + 1)
    }
    for (const result of results) {
        if (!result.tests) {
            problems.push(`${result.job.label} wrote no test results`)
            continue
        }
        for (const test of result.tests) {
            if (test.nesting !== 1) {
                continue
            }
            const key = `${result.job.shard}\u0000${test.name}`
            const remaining = expected.get(key) || 0
            if (remaining === 0) {
                problems.push(`${result.job.label} ran an unexpected or duplicate test: ${test.name}`)
            } else {
                expected.set(key, remaining - 1)
            }
        }
    }
    for (const [key, remaining] of expected) {
        if (remaining > 0) {
            const [shard, name] = key.split('\u0000')
            problems.push(`native#${shard} did not run: ${name}`)
        }
    }
    return problems
}

function updateTimings(nativeResults, browserResult) {
    const manifests = nativeResults.map(result => readJson(result.job.env.E2E_SHARD_MANIFEST))
    const previous = timings?.tests || {}
    const names = manifests.every(Boolean)
        ? new Set(manifests[0].tests.map(test => test.name))
        : new Set(Object.keys(previous))
    const tests = {}
    for (const name of names) {
        if (previous[name] > 0) {
            tests[name] = previous[name]
        }
    }
    for (const result of nativeResults) {
        for (const test of result.tests || []) {
            if (test.nesting === 1 && test.status === 'pass' && names.has(test.name)) {
                // Average with the previous run so one noisy run does not
                // reshuffle the whole plan.
                tests[test.name] = previous[test.name] > 0
                    ? Math.round((previous[test.name] + test.durationMs) / 2)
                    : test.durationMs
            }
        }
    }
    const suites = {...(timings?.suites || {})}
    if (browserResult && !failed(browserResult)) {
        const ms = Math.round((browserResult.ended - browserResult.started) * 1000)
        suites.browser = suites.browser > 0 ? Math.round((suites.browser + ms) / 2) : ms
    }
    fs.mkdirSync(e2eResultsRoot, {recursive: true})
    fs.writeFileSync(timingsFile, JSON.stringify({
        version: 1, updated: new Date().toISOString(), suites, tests,
    }, null, 2))
}

function seconds(value) {
    return `${value.toFixed(1)}s`
}

function printSummary(results, wall, problems) {
    const rows = results.map(result => {
        const summary = counts(result.output)
        const firstStart = result.attempts[0].started
        return {
            label: result.job.label,
            tests: summary.tests,
            pass: summary.pass,
            fail: summary.fail,
            attempts: result.attempts.length,
            start: firstStart,
            end: result.ended,
            busy: result.attempts.reduce((sum, item) => sum + item.ended - item.started, 0),
            clickFallbacks: result.attempts.reduce((sum, item) => sum + item.clickFallbacks, 0),
            realFailures: result.realFailures,
        }
    })
    console.log('')
    console.log(`E2E summary: wall ${seconds(wall)}, ${shardCount} native shard(s), ` +
        `${describeMode(display)}, ` +
        `${plan ? 'timing-balanced' : 'round-robin'} split` +
        (plan ? ` (expected lane load ${plan.expectedLoadMs.map(ms => seconds(ms / 1000)).join(' / ')})` : ''))
    console.log('  job          tests  pass  fail  tries    start      end     busy  click-fallbacks')
    for (const row of rows) {
        console.log(`  ${row.label.padEnd(11)} ${String(row.tests).padStart(6)} ` +
            `${String(row.pass).padStart(5)} ${String(row.fail).padStart(5)} ` +
            `${String(row.attempts).padStart(6)} ${seconds(row.start).padStart(8)} ` +
            `${seconds(row.end).padStart(8)} ${seconds(row.busy).padStart(8)} ` +
            `${String(row.clickFallbacks).padStart(16)}`)
    }
    const slowest = results
        .flatMap(result => (result.tests || [])
            .filter(test => test.nesting === 1)
            .map(test => ({...test, label: result.job.label})))
        .sort((a, b) => b.durationMs - a.durationMs)
        .slice(0, 10)
    if (slowest.length > 0) {
        console.log('  slowest tests:')
        for (const test of slowest) {
            console.log(`    ${seconds(test.durationMs / 1000).padStart(7)}  ${test.label.padEnd(10)} ` +
                `${test.status === 'pass' ? '' : `[${test.status}] `}${test.name}`)
        }
    }
    const retried = results.filter(result => result.attempts.length > 1)
    console.log(retried.length === 0
        ? '  retries: none'
        : `  retries: ${retried.map(result => `${result.job.label} (WebDriver session lost)`).join(', ')}`)
    for (const result of results.filter(item => item.realFailures.length > 0)) {
        console.error(`  real failures in first attempt of ${result.job.label}: ` +
            result.realFailures.join('; '))
    }
    for (const problem of problems) {
        console.error(`  test split: ${problem}`)
    }
    fs.writeFileSync(path.join(resultsDir, 'summary.json'), JSON.stringify({
        wallSeconds: Number(wall.toFixed(1)),
        shards: shardCount,
        display,
        split: plan ? 'timing-balanced' : 'round-robin',
        expectedLoadMs: plan?.expectedLoadMs || null,
        jobs: rows,
        slowest: slowest.map(({name, label, durationMs, status}) => ({name, job: label, durationMs, status})),
        problems,
    }, null, 2))
}

async function main() {
    const nativeRuns = nativeJobs.map(runWithRetry)
    // The browser suite takes the lane of the first native worker that
    // finishes. Starting it alongside every native worker would put one more
    // WebKit process on the display than there are lanes.
    const browserRun = browserJob
        ? Promise.race(nativeRuns).then(() => runWithRetry(browserJob))
        : Promise.resolve(null)
    const nativeResults = await Promise.all(nativeRuns)
    const browserResult = await browserRun
    if (interrupted) {
        // The signal handler reports the interruption and sets the exit
        // status; an interrupted run neither updates timings nor summarizes.
        return
    }
    const wall = elapsedSeconds()
    const results = browserResult ? [...nativeResults, browserResult] : nativeResults

    const problems = platformWindows ? [] : verifyNativeCoverage(nativeResults)
    if (!platformWindows) {
        updateTimings(nativeResults, browserResult)
    }
    printSummary(results, wall, problems)

    let failedJobs = 0
    for (const result of results) {
        if (failed(result)) {
            failedJobs += 1
            console.error(`${result.job.label}: failure log ${path.relative(packageRoot, result.logPath)}`)
            console.error(result.output.split('\n').filter(line => line.startsWith('not ok') ||
                line.includes('error:')).slice(0, 20).join('\n'))
        }
    }
    if (failedJobs > 0 || problems.length > 0) {
        if (failedJobs > 0) {
            console.error(`${failedJobs} E2E worker(s) failed.`)
        }
        if (problems.length > 0) {
            console.error('The native shards did not run every registered test exactly once.')
        }
        process.exitCode = 1
        return
    }
    console.log(`All ${results.length} E2E workers passed.`)
}

let interrupted = false

async function interrupt(signal) {
    if (interrupted) {
        return
    }
    interrupted = true
    console.error(`E2E run interrupted by ${signal}; stopping the jobs and their displays.`)
    const children = [...runningChildren]
    for (const child of children) {
        signalTree(child.pid, 'SIGTERM')
    }
    await Promise.race([
        Promise.all(children.map(child => new Promise(resolve => child.once('close', resolve)))),
        new Promise(resolve => setTimeout(resolve, 5000)),
    ])
    for (const child of children) {
        signalTree(child.pid, 'SIGKILL')
    }
    await stopAllDisplays()
    process.exit(128 + os.constants.signals[signal])
}

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(signal, () => {
        interrupt(signal).catch(error => {
            console.error(error)
            process.exit(1)
        })
    })
}
process.on('exit', killAllDisplaysNow)

main().catch(error => {
    console.error(error)
    process.exitCode = 1
})

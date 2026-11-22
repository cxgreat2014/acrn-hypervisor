#!/usr/bin/env node
/**
 * Run the E2E suites with independently isolated workers.
 *
 * The native suite has one Tauri application and one WebDriver session per
 * worker. Each worker gets its own shard environment, temporary HOME/config,
 * ports, artifacts directory and (in coverage mode) native-<shard>.json. The
 * browser suite runs concurrently in its own MiniBrowser session.
 *
 * On Windows only the WebView2 suite exists, so it runs as a single job.
 */
const {spawn} = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')

const packageRoot = path.resolve(__dirname, '..')
const e2eDir = path.join(packageRoot, 'coverage', 'e2e')
const resultsDir = path.join(packageRoot, 'test-results', 'e2e', 'parallel')
const coverage = process.env.E2E_COVERAGE === 'true'
const platformWindows = process.platform === 'win32'
const requestedShards = Number.parseInt(process.env.E2E_SHARDS || '', 10)
// Two Tauri+Pyodide workers are the measured stable default: the WSLg N=2
// baseline passed 90/90, while every Xvfb N=2..5 repeat failed at least one
// test and reruns with E2E_TIMEOUT_SCALE=2 cleared nothing. Wall time drops
// from ~333 s at N=2 to ~180 s at N=5, but only N=2 had a clean repeat, so
// keep 2 and let E2E_SHARDS raise it on a machine with more headroom. The
// browser suite runs after the native workers below to avoid three concurrent
// WebKit processes.
const shardCount = platformWindows
    ? 1
    : Math.max(1, Math.min(8, Number.isFinite(requestedShards)
        ? requestedShards
        : 2))
const SESSION_LOSS = /invalid session id|session deleted|no such session|session not created/i

fs.rmSync(resultsDir, {recursive: true, force: true})
fs.mkdirSync(resultsDir, {recursive: true})

if (coverage) {
    fs.mkdirSync(e2eDir, {recursive: true})
    for (const name of fs.readdirSync(e2eDir)) {
        if (/^native(-\d+)?\.json$/.test(name) || name === 'browser.json') {
            fs.rmSync(path.join(e2eDir, name), {force: true})
        }
    }
}

function baseEnvironment() {
    return {
        ...process.env,
        E2E_COVERAGE: coverage ? 'true' : process.env.E2E_COVERAGE || 'false',
    }
}

const nativeJobs = []
let browserJob = null
if (platformWindows) {
    nativeJobs.push({
        label: 'windows',
        file: 'tests/e2e/windows.e2e.js',
        timeout: '1800000',
        env: {...baseEnvironment(), E2E_SHARD: '0', E2E_SHARDS: '1'},
    })
} else {
    for (let shard = 0; shard < shardCount; shard += 1) {
        nativeJobs.push({
            label: `native#${shard}`,
            file: 'tests/e2e/configurator.e2e.js',
            timeout: '1800000',
            env: {
                ...baseEnvironment(),
                E2E_SHARD: String(shard),
                E2E_SHARDS: String(shardCount),
            },
        })
    }
    browserJob = {
        label: 'browser',
        file: 'tests/e2e/browser.e2e.js',
        timeout: '900000',
        env: {...baseEnvironment(), E2E_SHARD: '0', E2E_SHARDS: '1'},
    }
}

function runOnce(job) {
    return new Promise(resolve => {
        const logPath = path.join(resultsDir, `${job.label.replace('#', '-')}.log`)
        const log = fs.createWriteStream(logPath)
        const child = spawn(process.execPath, [
            '--test',
            '--test-concurrency=1',
            `--test-timeout=${job.timeout}`,
            job.file,
        ], {
            cwd: packageRoot,
            env: job.env,
            stdio: ['ignore', 'pipe', 'pipe'],
        })
        let output = ''
        const collect = chunk => {
            output += chunk
            log.write(chunk)
        }
        child.stdout.on('data', collect)
        child.stderr.on('data', collect)
        child.once('error', error => {
            log.end(`\nspawn error: ${error.stack || error}\n`)
            resolve({job, output: `${output}\n${error}`, logPath})
        })
        child.once('close', status => {
            log.end()
            resolve({job, status, output, logPath})
        })
    })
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
    return summary.fail > 0 || /^not ok \d/m.test(result.output) ||
        summary.pass === 0
}

async function runWithRetry(job) {
    let result = await runOnce(job)
    if (!failed(result) || !SESSION_LOSS.test(result.output)) {
        return result
    }
    console.error(`${job.label}: WebDriver session was lost; retrying this worker once.`)
    result = await runOnce(job)
    return result
}

async function main() {
    const started = process.hrtime.bigint()
    const results = await Promise.all(nativeJobs.map(runWithRetry))
    // Run the browser suite after the native workers: too many concurrent
    // WebKit processes make WebDriver clicks flaky on this display.
    if (browserJob) {
        results.push(await runWithRetry(browserJob))
    }
    let failedJobs = 0
    for (const result of results) {
        const summary = counts(result.output)
        const duration = Number(process.hrtime.bigint() - started) / 1e9
        console.log(
            `${result.job.label}: tests ${summary.tests}, pass ${summary.pass}, ` +
            `fail ${summary.fail} (wall ${duration.toFixed(1)}s)`)
        if (failed(result)) {
            failedJobs += 1
            console.error(`${result.job.label}: failure log ${path.relative(packageRoot, result.logPath)}`)
            console.error(result.output.split('\n').filter(line => line.startsWith('not ok') ||
                line.includes('error:')).slice(0, 20).join('\n'))
        }
    }
    if (failedJobs > 0) {
        console.error(`${failedJobs} E2E worker(s) failed.`)
        process.exitCode = 1
        return
    }
    console.log(`All ${results.length} E2E workers passed.`)
}

main().catch(error => {
    console.error(error)
    process.exitCode = 1
})

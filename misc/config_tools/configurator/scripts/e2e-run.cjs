#!/usr/bin/env node
// SPDX-License-Identifier: BSD-3-Clause

/**
 * Run the WebDriver suites, retrying a suite file once only when every failed
 * test lost its WebDriver session (see e2e-retry.cjs). Long WebKit runs
 * occasionally report "invalid session id" without a product failure. A run
 * with any other failure is not retried, and those tests are listed, so the
 * retry cannot hide a regression.
 *
 * With several test files (test:e2e:serial) each file runs in its own
 * `node --test` process, one after another, and only a file whose session was
 * lost is retried. `--test-concurrency=1` already ran the files serially, so
 * the order and isolation are unchanged. Options are passed to every process
 * and must use the `--name=value` form.
 *
 * On Linux every attempt runs on its own private virtual display, as in
 * e2e-parallel.cjs (E2E_DISPLAY, see e2e-display.cjs); other platforms use
 * the desktop.
 */
const {spawn} = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const {
  checkTools, describeMode, displayMode, killAllDisplaysNow, signalTree, startDisplay,
  stopAllDisplays,
} = require('./e2e-display.cjs')
const {
  githubAnnotations, retryDecision, tapFailures, withTapReporter,
} = require('./e2e-retry.cjs')

const attempts = 2
const args = process.argv.slice(2)
const options = withTapReporter(args.filter(arg => arg.startsWith('-')))
const files = args.filter(arg => !arg.startsWith('-'))

// A serial coverage run writes native.json. Shard files of an earlier
// parallel run would make the merge pick those instead (or refuse the mix),
// so remove them.
if (process.env.E2E_COVERAGE === 'true') {
  const e2eDir = path.resolve(__dirname, '..', 'coverage', 'e2e')
  for (const name of fs.existsSync(e2eDir) ? fs.readdirSync(e2eDir) : []) {
    if (/^native-\d+\.json$/.test(name)) {
      fs.rmSync(path.join(e2eDir, name), {force: true})
    }
  }
}

let display
try {
  display = displayMode()
  checkTools(display)
} catch (error) {
  console.error(error.message)
  process.exit(1)
}

let running = null

function runNode(fileArgs, env) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, fileArgs, {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    running = child
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', chunk => {
      stdout += chunk
      process.stdout.write(chunk)
    })
    child.stderr.on('data', chunk => {
      stderr += chunk
      process.stderr.write(chunk)
    })
    child.once('error', error => {
      running = null
      resolve({status: null, stdout, stderr: `${stderr}\n${error}`})
    })
    child.once('close', status => {
      running = null
      resolve({status, stdout, stderr})
    })
  })
}

// Set by the signal handler: the exit status of an interrupted run.
let interruptedStatus = null

async function runFile(file) {
  const fileArgs = file === undefined ? options : [...options, file]
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    console.log(`E2E attempt ${attempt}/${attempts}: node ${fileArgs.join(' ')}`)
    const session = await startDisplay({mode: display})
    let result
    try {
      // After a signal no new suite process may start.
      if (interruptedStatus !== null) {
        return interruptedStatus
      }
      if (session.mode !== 'host') {
        console.log(`E2E display ${session.display} (${describeMode(session.mode)})`)
      }
      result = await runNode(fileArgs, session.env)
    } finally {
      await session.stop()
    }
    if (interruptedStatus !== null) {
      return interruptedStatus
    }
    const output = `${result.stdout}\n${result.stderr}`
    const failedTests = /# fail [1-9]\d*/.test(output) || /^not ok \d/m.test(output)
    if (result.status === 0 && !failedTests) {
      return 0
    }
    const failures = tapFailures(result.stdout)
    const decision = retryDecision(failures, output)
    if (process.env.GITHUB_ACTIONS === 'true') {
      for (const line of githubAnnotations(failures, output)) {
        console.log(line)
      }
    }
    if (!decision.retry) {
      console.error('E2E failed without a lost WebDriver session; not retrying.')
      if (decision.realFailures.length > 0) {
        console.error(`Real failures: ${decision.realFailures.join('; ')}`)
      }
      return result.status || 1
    }
    if (attempt < attempts) {
      console.error('WebDriver session was lost; retrying this suite file once.')
    }
  }
  return 1
}

// On a signal, stop the running suite (and the drivers it started) and let
// main() finish: runFile() stops the display and starts nothing new.
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(signal, () => {
    if (interruptedStatus !== null) {
      return
    }
    interruptedStatus = 128 + os.constants.signals[signal]
    console.error(`E2E run interrupted by ${signal}; stopping the suite and its display.`)
    const child = running
    if (child) {
      signalTree(child.pid, 'SIGTERM')
      const timer = setTimeout(() => signalTree(child.pid, 'SIGKILL'), 5000)
      child.once('close', () => clearTimeout(timer))
    }
  })
}
process.on('exit', killAllDisplaysNow)

async function main() {
  let status = 0
  for (const file of files.length > 0 ? files : [undefined]) {
    // As in a single serial node --test run, a failing file does not stop
    // the remaining files; the exit status still reports it.
    const fileStatus = await runFile(file)
    if (interruptedStatus !== null) {
      await stopAllDisplays()
      return interruptedStatus
    }
    if (fileStatus !== 0) {
      status = fileStatus
    }
  }
  return status
}

main().then(status => process.exit(status), error => {
  console.error(error)
  process.exit(1)
})

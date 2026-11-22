#!/usr/bin/env node
/**
 * Run the WebDriver suites, retrying a suite file once only when the browser
 * driver lost its session. Long WebKit runs occasionally report
 * "invalid session id" without a product failure. Real assertion failures are
 * reported immediately so the retry cannot hide a regression.
 *
 * With several test files (test:e2e:serial) each file runs in its own
 * `node --test` process, one after another, and only a file whose session was
 * lost is retried. `--test-concurrency=1` already ran the files serially, so
 * the order and isolation are unchanged. Options are passed to every process
 * and must use the `--name=value` form.
 */
const {spawnSync} = require('node:child_process')

const attempts = 2
const args = process.argv.slice(2)
const SESSION_LOSS = /invalid session id|session deleted|no such session|session not created/i
const options = args.filter(arg => arg.startsWith('-'))
const files = args.filter(arg => !arg.startsWith('-'))

function runFile(file) {
  const fileArgs = file === undefined ? options : [...options, file]
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    console.log(`E2E attempt ${attempt}/${attempts}: node ${fileArgs.join(' ')}`)
    const result = spawnSync(process.execPath, fileArgs, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    process.stdout.write(result.stdout || '')
    process.stderr.write(result.stderr || '')
    const output = `${result.stdout || ''}\n${result.stderr || ''}`
    const failedTests = /# fail [1-9]\d*/.test(output) || /^not ok \d/m.test(output)
    if (result.status === 0 && !failedTests) {
      return 0
    }
    if (!SESSION_LOSS.test(output)) {
      console.error('E2E failed without a lost WebDriver session; not retrying.')
      return result.status || 1
    }
    if (attempt < attempts) {
      console.error('WebDriver session was lost; retrying this suite file once.')
    }
  }
  return 1
}

let status = 0
for (const file of files.length > 0 ? files : [undefined]) {
  // As in a single serial node --test run, a failing file does not stop the
  // remaining files; the exit status still reports it.
  const fileStatus = runFile(file)
  if (fileStatus !== 0) {
    status = fileStatus
  }
}
process.exit(status)

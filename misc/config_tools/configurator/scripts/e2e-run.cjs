#!/usr/bin/env node
/**
 * Run the WebDriver suites, retrying the whole run once only when the browser
 * driver lost its session. Long WebKit runs occasionally report
 * "invalid session id" without a product failure. Real assertion failures are
 * reported immediately so the retry cannot hide a regression.
 */
const {spawnSync} = require('node:child_process')

const attempts = 2
const args = process.argv.slice(2)
const SESSION_LOSS = /invalid session id|session deleted|no such session|session not created/i

for (let attempt = 1; attempt <= attempts; attempt += 1) {
  console.log(`E2E attempt ${attempt}/${attempts}: node ${args.join(' ')}`)
  const result = spawnSync(process.execPath, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  process.stdout.write(result.stdout || '')
  process.stderr.write(result.stderr || '')
  const output = `${result.stdout || ''}\n${result.stderr || ''}`
  const failedTests = /# fail [1-9]\d*/.test(output) || /^not ok \d/m.test(output)
  if (result.status === 0 && !failedTests) {
    process.exit(0)
  }
  if (!SESSION_LOSS.test(output)) {
    console.error('E2E failed without a lost WebDriver session; not retrying.')
    process.exit(result.status || 1)
  }
  if (attempt < attempts) {
    console.error('WebDriver session was lost; retrying the suite once.')
  }
}

process.exit(1)

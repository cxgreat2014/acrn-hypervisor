#!/usr/bin/env node
/**
 * Run the WebDriver suites, retrying the whole run once when the browser
 * driver loses its session. Long WebKit runs occasionally report
 * "invalid session id" without a product failure; a single retry keeps that
 * environment flake from turning CI red while still failing real assertions.
 */
const { spawnSync } = require('node:child_process')

const attempts = 2
const args = process.argv.slice(2)

for (let attempt = 1; attempt <= attempts; attempt += 1) {
  console.log(`E2E attempt ${attempt}/${attempts}: node ${args.join(' ')}`)
  const result = spawnSync(process.execPath, args, { stdio: 'inherit' })
  if (result.status === 0) {
    process.exit(0)
  }
  if (attempt < attempts) {
    console.error('E2E run failed; retrying once (possible WebDriver session loss).')
  }
}

process.exit(1)

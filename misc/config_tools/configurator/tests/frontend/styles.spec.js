// SPDX-License-Identifier: BSD-3-Clause
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

function sourceFiles(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(directory, entry.name)
    if (entry.isDirectory()) {
      return sourceFiles(file)
    }
    return /\.(vue|scss)$/.test(entry.name) ? [file] : []
  })
}

describe('stylesheets', () => {
  // Sass removes @import in Dart Sass 3; every build printed deprecation
  // warnings for it. A plain CSS file (.css) may still be imported.
  it('load Sass files with @use, not @import', () => {
    const offenders = sourceFiles(path.join(process.cwd(), 'src')).flatMap((file) =>
      readFileSync(file, 'utf8')
        .split('\n')
        .filter((line) => /^\s*@import\s+['"][^'"]+['"]/.test(line) && !/\.css['"]/.test(line))
        .map((line) => `${path.relative(process.cwd(), file)}: ${line.trim()}`),
    )
    expect(offenders).toEqual([])
  })
})

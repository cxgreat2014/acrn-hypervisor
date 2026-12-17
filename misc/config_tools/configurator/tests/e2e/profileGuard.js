// SPDX-License-Identifier: BSD-3-Clause

/**
 * Keep a user file (the real Configurator history) as it was while an E2E
 * suite runs. The suites point the application at their own config directory,
 * so the file should never change; this is the safety net for an application
 * build that ignores that setting.
 *
 * protectFile() first restores a backup that a killed run left on disk, then
 * records the file and copies it to `<file>.e2e-backup`. verify() puts the
 * recorded file back if it changed (or removes one the run created), deletes
 * the backup and reports whether anything changed, so the caller can fail.
 */
import fs from 'node:fs/promises'

async function readOrNull(file) {
  try {
    return await fs.readFile(file)
  } catch (error) {
    if (error.code === 'ENOENT') {
      return null
    }
    throw error
  }
}

export async function protectFile(file) {
  const backup = `${file}.e2e-backup`
  const leftover = await readOrNull(backup)
  if (leftover !== null) {
    await fs.writeFile(file, leftover)
  }
  const original = await readOrNull(file)
  if (original !== null) {
    await fs.writeFile(backup, original)
  }
  return {
    async verify() {
      const current = await readOrNull(file)
      const changed = original === null ? current !== null : current === null || !current.equals(original)
      if (changed) {
        if (original === null) {
          await fs.rm(file, {force: true})
        } else {
          await fs.writeFile(file, original)
        }
      }
      await fs.rm(backup, {force: true})
      return {changed}
    },
  }
}

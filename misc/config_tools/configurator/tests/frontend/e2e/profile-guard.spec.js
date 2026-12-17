import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { protectFile } from '../../e2e/profileGuard.js'

describe('E2E protection of the real Configurator history', () => {
  let directory
  let config

  beforeEach(async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'acrn-profile-guard-'))
    config = path.join(directory, 'config.json')
  })

  afterEach(async () => {
    await fs.rm(directory, { recursive: true, force: true })
  })

  const exists = (file) =>
    fs.access(file).then(
      () => true,
      () => false,
    )

  it('reports no change and removes its backup when the file is untouched', async () => {
    await fs.writeFile(config, '{"history":{"board_file":["/mine.xml"]}}')
    const guard = await protectFile(config)
    expect(await exists(`${config}.e2e-backup`)).toBe(true)
    expect(await guard.verify()).toEqual({ changed: false })
    expect(await exists(`${config}.e2e-backup`)).toBe(false)
  })

  it('restores the file the run overwrote and still reports the change', async () => {
    await fs.writeFile(config, '{"history":{"board_file":["/mine.xml"]}}')
    const guard = await protectFile(config)
    await fs.writeFile(config, '{"history":{"board_file":["/tmp/e2e.xml"]}}')
    expect(await guard.verify()).toEqual({ changed: true })
    expect(await fs.readFile(config, 'utf8')).toBe('{"history":{"board_file":["/mine.xml"]}}')
    expect(await exists(`${config}.e2e-backup`)).toBe(false)
  })

  it('removes a file the run created where there was none', async () => {
    const guard = await protectFile(config)
    await fs.writeFile(config, '{}')
    expect(await guard.verify()).toEqual({ changed: true })
    expect(await exists(config)).toBe(false)
  })

  it('restores the backup a killed run left behind before protecting again', async () => {
    await fs.writeFile(config, '{"history":{"board_file":["/tmp/e2e.xml"]}}')
    await fs.writeFile(`${config}.e2e-backup`, '{"history":{"board_file":["/mine.xml"]}}')
    const guard = await protectFile(config)
    expect(await fs.readFile(config, 'utf8')).toBe('{"history":{"board_file":["/mine.xml"]}}')
    expect(await guard.verify()).toEqual({ changed: false })
  })
})

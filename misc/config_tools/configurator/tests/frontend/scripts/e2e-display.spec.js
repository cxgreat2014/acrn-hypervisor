import { describe, expect, it } from 'vitest'
import { treeKillCommand } from '../../../scripts/e2e-display.cjs'

describe('E2E process tree termination', () => {
  it('stops a Windows process tree with taskkill', () => {
    expect(treeKillCommand('win32', 42)).toEqual(['taskkill', ['/PID', '42', '/T', '/F']])
  })

  it('leaves other platforms to the /proc walk', () => {
    expect(treeKillCommand('linux', 42)).toBeNull()
  })
})

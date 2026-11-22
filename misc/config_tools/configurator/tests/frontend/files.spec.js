import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import Scenario from '../../src/features/configuration/scenario/Scenario.vue'
import Board from '../../src/features/configuration/board/Board.vue'
import NewConfiguration from '../../src/features/welcome/NewConfiguration.vue'
import {useScenarioStore} from '../../src/stores/scenario'
import {useWorkspaceStore} from '../../src/stores/workspace'
import {setupTestServices} from './helpers/services'

let engine
let platform

beforeEach(() => {
    ({engine, platform} = setupTestServices())
})

afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
})

describe('file loading and cleanup', () => {
    it('ignores a stale scenario response after a newer selection loads', async () => {
        const pending = {}
        vi.spyOn(platform.fs, 'readText').mockImplementation(path => {
            return new Promise(resolve => { pending[path] = resolve })
        })
        vi.spyOn(engine, 'loadScenario').mockImplementation(({xml}) => ({
            'a.xml': {vm: [{name: 'old'}]},
            'b.xml': {vm: [{name: 'new'}]},
        })[xml])
        const context = {
            currentSelectedScenario: 'a.xml',
            scenarioStore: useScenarioStore(),
            $emit: vi.fn()
        }

        const first = Scenario.methods.loadScenario.call(context, true)
        context.currentSelectedScenario = 'b.xml'
        const second = Scenario.methods.loadScenario.call(context, true)
        pending['b.xml']('b.xml')
        await second
        pending['a.xml']('a.xml')
        await first

        expect(context.$emit).toHaveBeenCalledTimes(1)
        expect(context.$emit).toHaveBeenCalledWith('scenarioUpdate', expect.objectContaining({
            vm: [expect.objectContaining({name: 'new'})]
        }))
    })

    it('keeps the latest Scenario history selection when an older request finishes last', async () => {
        const pending = []
        vi.spyOn(platform.history, 'get').mockImplementation(() =>
            new Promise(resolve => pending.push(resolve)))
        const context = {workspaceStore: useWorkspaceStore(), currentSelectedScenario: ''}

        const first = Scenario.methods.getScenarioHistory.call(context)
        const second = Scenario.methods.getScenarioHistory.call(context)
        pending[1](['new.xml'])
        await second
        pending[0](['old.xml'])
        await first

        expect(context.workspaceStore.scenarioHistory).toEqual(['new.xml'])
        expect(context.currentSelectedScenario).toBe('new.xml')
    })

    it('keeps the latest Board history selection when an older request finishes last', async () => {
        const pending = []
        vi.spyOn(platform.history, 'get').mockImplementation(() =>
            new Promise(resolve => pending.push(resolve)))
        const context = {workspaceStore: useWorkspaceStore(), currentSelectedBoard: ''}

        const first = Board.methods.getBoardHistory.call(context)
        const second = Board.methods.getBoardHistory.call(context)
        pending[1](['new.board.xml'])
        await second
        pending[0](['old.board.xml'])
        await first

        expect(context.workspaceStore.boardHistory).toEqual(['new.board.xml'])
        expect(context.currentSelectedBoard).toBe('new.board.xml')
    })

    it('does not emit a board update when its durable copy fails', async () => {
        vi.stubGlobal('alert', vi.fn())
        vi.spyOn(engine, 'loadBoard').mockReturnValue({
            scenarioJSONSchema: {},
            boardInfo: {name: 'new.board.xml', content: '<board/>'}
        })
        vi.spyOn(platform.fs, 'writeTextAtomic').mockRejectedValue(new Error('disk full'))
        const removeFile = vi.spyOn(platform.fs, 'removeFile')
        const context = {
            importing: false,
            currentSelectedBoard: '/work/old.board.xml',
            newFilePath: '',
            WorkingFolder: '/work/',
            getBoardHistory: vi.fn(),
            scenarioStore: useScenarioStore(),
            workspaceStore: useWorkspaceStore(),
            $platform: platform,
            $emit: vi.fn()
        }

        await Board.methods.importBoard.call(context)

        expect(context.$emit).not.toHaveBeenCalled()
        expect(removeFile).not.toHaveBeenCalled()
        expect(context.importing).toBe(false)
    })

    it('does not delete an external source board after importing a replacement', async () => {
        vi.spyOn(engine, 'loadBoard').mockReturnValue({
            scenarioJSONSchema: {},
            boardInfo: {name: 'new.board.xml', content: '<board/>'}
        })
        vi.spyOn(platform.fs, 'writeTextAtomic').mockResolvedValue()
        vi.spyOn(platform.history, 'add').mockResolvedValue()
        const removeFile = vi.spyOn(platform.fs, 'removeFile')
        const context = {
            importing: false,
            currentSelectedBoard: '/external/old.board.xml',
            newFilePath: '/external/new.board.xml',
            WorkingFolder: '/work/',
            getBoardHistory: vi.fn().mockResolvedValue(),
            scenarioStore: useScenarioStore(),
            workspaceStore: useWorkspaceStore(),
            $platform: platform,
            $emit: vi.fn()
        }

        await Board.methods.importBoard.call(context, true)

        expect(removeFile).not.toHaveBeenCalled()
        expect(context.$emit).toHaveBeenCalledWith('boardUpdate', {
            name: 'new.board.xml', content: '<board/>'
        }, {})
    })

    it('loads an imported board even when history persistence is unavailable', async () => {
        vi.spyOn(engine, 'loadBoard').mockReturnValue({
            scenarioJSONSchema: {},
            boardInfo: {name: 'new.board.xml', content: '<board/>'}
        })
        vi.spyOn(platform.fs, 'writeTextAtomic').mockResolvedValue()
        vi.spyOn(platform.history, 'add').mockRejectedValue(new Error('damaged config'))
        vi.spyOn(console, 'warn').mockImplementation(() => {})
        const context = {
            importing: false,
            currentSelectedBoard: '/work/old.board.xml',
            newFilePath: '',
            WorkingFolder: '/work/',
            getBoardHistory: vi.fn(),
            scenarioStore: useScenarioStore(),
            workspaceStore: useWorkspaceStore(),
            $platform: platform,
            $emit: vi.fn()
        }

        await Board.methods.importBoard.call(context)

        expect(context.$emit).toHaveBeenCalledWith('boardUpdate', {
            name: 'new.board.xml', content: '<board/>'
        }, {})
        expect(context.importing).toBe(false)
    })

    it('does not continue to a new configuration when cleanup fails', async () => {
        vi.spyOn(platform.dialog, 'confirm').mockResolvedValue(true)
        vi.stubGlobal('alert', vi.fn())
        vi.spyOn(platform.fs, 'list').mockResolvedValue([{path: '/work/scenario.xml'}])
        vi.spyOn(platform.fs, 'removeFile').mockRejectedValue(new Error('permission denied'))
        const approve = vi.spyOn(platform.fs, 'approveWorkingFolder')
        const workspaceStore = useWorkspaceStore()
        workspaceStore.homeDir = '/home/test'
        workspaceStore.pathSeparator = '/'
        const context = {
            WorkingFolder: '/work/',
            defaultWorkingFolder: '/work/',
            workspaceStore,
            $platform: platform,
            nextPage: vi.fn()
        }
        context.cleanOldFiles = NewConfiguration.methods.cleanOldFiles.bind(context)

        await NewConfiguration.methods.usingWorkingFolder.call(context)

        expect(platform.dialog.confirm).toHaveBeenCalledWith(
            'Warning: delete previous config files in the following working folder: \n/work/?'
        )
        expect(context.nextPage).not.toHaveBeenCalled()
        expect(approve).toHaveBeenCalledWith('/work/')
    })
})

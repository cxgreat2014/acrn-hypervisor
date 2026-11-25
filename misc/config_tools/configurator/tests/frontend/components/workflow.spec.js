import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import {flushPromises, mount, shallowMount} from '@vue/test-utils'
import Board from '../../../src/features/configuration/board/Board.vue'
import NewConfiguration from '../../../src/features/welcome/NewConfiguration.vue'
import UseExisting from '../../../src/features/welcome/UseExisting.vue'
import {serviceGlobals, setupTestServices} from '../helpers/services'
import {useWorkspaceStore} from '../../../src/stores/workspace'

let engine
let platform
let services

beforeEach(() => {
    services = setupTestServices()
    ;({engine, platform} = services)
    const workspace = useWorkspaceStore()
    workspace.homeDir = '/home/test'
    workspace.pathSeparator = '/'
})

afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
})

describe('configuration workflow components', () => {
    it('imports the selected board from the rendered component', async () => {
        vi.stubGlobal('alert', vi.fn())
        vi.spyOn(platform.fs, 'list').mockResolvedValue([])
        vi.spyOn(platform.history, 'get').mockResolvedValue(['/fixtures/generic_board.xml'])
        vi.spyOn(engine, 'loadBoard').mockReturnValue({
            scenarioJSONSchema: {HV: {}},
            boardInfo: {
                name: 'generic_board.board.xml',
                content: '<board/>',
                BIOS_INFO: 'BIOS Information',
                BASE_BOARD_INFO: 'Base Board Information'
            }
        })
        const writeFile = vi.spyOn(platform.fs, 'writeTextAtomic').mockResolvedValue()
        vi.spyOn(platform.history, 'add').mockResolvedValue()

        const wrapper = shallowMount(Board, {
            props: {WorkingFolder: '/work/', board: {}, schemas: {}},
            global: serviceGlobals(services, {stubs: {NewBoard: true}})
        })
        await flushPromises()

        expect(wrapper.get('select').element.value).toBe('/fixtures/generic_board.xml')
        await wrapper.get('button').trigger('click')
        await flushPromises()

        expect(writeFile).toHaveBeenCalledWith('/work/generic_board.board.xml', '<board/>')
        expect(wrapper.emitted('boardUpdate')).toHaveLength(1)
        expect(wrapper.emitted('boardUpdate')[0][0].name).toBe('generic_board.board.xml')
    })

    it('drops a Board read that finishes after the configuration closed', async () => {
        vi.stubGlobal('alert', vi.fn())
        vi.spyOn(platform.fs, 'list').mockResolvedValue([])
        vi.spyOn(platform.history, 'get').mockResolvedValue(['/fixtures/generic_board.xml'])
        let finishRead
        vi.spyOn(platform.fs, 'readText').mockReturnValue(new Promise(resolve => {
            finishRead = resolve
        }))
        vi.spyOn(engine, 'loadBoard').mockReturnValue({
            scenarioJSONSchema: {HV: {}},
            boardInfo: {name: 'generic_board.board.xml', content: '<board/>'}
        })
        const writeFile = vi.spyOn(platform.fs, 'writeTextAtomic').mockResolvedValue()

        const wrapper = shallowMount(Board, {
            props: {WorkingFolder: '/work/', board: {}, schemas: {}},
            global: serviceGlobals(services, {stubs: {NewBoard: true}})
        })
        await flushPromises()
        await wrapper.get('button').trigger('click')
        wrapper.unmount()
        finishRead('<board/>')
        await flushPromises()

        expect(engine.loadBoard).not.toHaveBeenCalled()
        expect(writeFile).not.toHaveBeenCalled()
        expect(wrapper.emitted('boardUpdate')).toBeUndefined()
    })

    it('approves a new folder and opens the expected route state', async () => {
        vi.spyOn(platform.fs, 'list').mockResolvedValue([])
        const approve = vi.spyOn(platform.fs, 'approveWorkingFolder')
            .mockResolvedValue('/tmp/acrn component/')
        const push = vi.fn()
        const wrapper = mount(NewConfiguration, {
            global: serviceGlobals(services, {mocks: {$router: {push}}})
        })

        expect(wrapper.get('input').element.placeholder).toBe('/home/test/acrn-work/MyConfiguration/')
        await wrapper.get('input').setValue('/tmp/acrn component')
        await wrapper.get('button').trigger('click')
        await flushPromises()

        expect(approve).toHaveBeenCalledWith('/tmp/acrn component/')
        expect(push).toHaveBeenCalledWith({
            name: 'Config',
            params: {WorkingFolder: '/tmp/acrn component/'},
            query: {isNewConfig: 'true'}
        })
    })

    it('opens an existing folder selected from history', async () => {
        vi.spyOn(platform.history, 'get').mockResolvedValue(['/work/existing/'])
        const push = vi.fn()
        const wrapper = mount(UseExisting, {
            global: serviceGlobals(services, {mocks: {$router: {push}}})
        })
        await flushPromises()

        expect(wrapper.get('select').element.value).toBe('/work/existing/')
        await wrapper.get('button').trigger('click')

        expect(push).toHaveBeenCalledWith({
            name: 'Config',
            params: {WorkingFolder: '/work/existing/'},
            query: {isNewConfig: 'false'}
        })
    })
})

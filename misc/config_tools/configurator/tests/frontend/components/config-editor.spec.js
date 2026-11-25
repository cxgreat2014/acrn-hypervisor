import {flushPromises, mount} from '@vue/test-utils'
import {afterEach, describe, expect, it, vi} from 'vitest'
import Config from '../../../src/features/configuration/Config.vue'
import {useScenarioStore} from '../../../src/stores/scenario'
import {serviceGlobals, setupTestServices} from '../helpers/services'

const slotStub = {template: '<div><slot name="title" /><slot /></div>'}

function mountConfig() {
    const services = setupTestServices()
    const wrapper = mount(Config, {
        props: {WorkingFolder: '/work/', isNewConfig: 'false'},
        global: serviceGlobals(services, {
            stubs: {
                Banner: slotStub,
                'b-accordion': slotStub,
                'b-accordion-item': slotStub,
                Board: true,
                Scenario: true,
                TabBox: true,
                ConfigForm: true,
                SaveScenario: true,
                BusyOverlay: true,
                Icon: true,
                AngleLeft: true,
            },
        }),
    })
    return {wrapper, services}
}

afterEach(() => {
    vi.restoreAllMocks()
})

describe('configuration editor while saving', () => {
    it('makes the editor inert so neither pointer nor keyboard can edit during a save', async () => {
        const {wrapper} = mountConfig()
        const store = useScenarioStore()
        store.doc = {hv: {}, vm: [{'@id': 0, name: 'VM0', load_order: 'SERVICE_VM'}]}
        await flushPromises()

        const editor = () => wrapper.find('[aria-busy]')
        expect(editor().exists()).toBe(true)
        expect(editor().attributes('inert')).toBeUndefined()
        expect(editor().attributes('aria-busy')).toBe('false')

        await wrapper.setData({saving: true})
        expect(editor().attributes('inert')).toBeDefined()
        expect(editor().attributes('aria-busy')).toBe('true')
        expect(editor().classes()).toContain('config-editor-saving')

        await wrapper.setData({saving: false})
        expect(editor().attributes('inert')).toBeUndefined()
        wrapper.unmount()
    })
})

import {mount} from '@vue/test-utils'
import {describe, expect, it} from 'vitest'
import SaveScenario from '../../../src/features/configuration/scenario/SaveScenario.vue'

const BModalStub = {
    props: {modelValue: {type: Boolean, required: true}},
    emits: ['update:modelValue'],
    template: `
        <div v-if="modelValue">
            <button type="button" @click="$emit('update:modelValue', false)">OK</button>
            <slot/>
        </div>
    `
}

describe('Scenario save result', () => {
    it('forwards modal visibility changes without mutating the prop', async () => {
        const wrapper = mount(SaveScenario, {
            props: {showModal: true, totalMsg: 'All files successfully saved'},
            global: {stubs: {'b-modal': BModalStub}}
        })

        await wrapper.find('button').trigger('click')

        expect(wrapper.emitted('update:showModal')).toEqual([[false]])
        expect(wrapper.props('showModal')).toBe(true)
    })

    it.each([
        ['the warning icon for a failed save whose text does not say so', true,
            'Scenario xml saved\nPlease check your configuration', 'Config_save_warningfail'],
        ['the success icon for a save into a folder named "failed"', false,
            'All files successfully saved to your working folder /work/failed/', 'Config_save_success']
    ])('shows %s', (_label, failed, totalMsg, icon) => {
        const wrapper = mount(SaveScenario, {
            props: {showModal: true, totalMsg, failed},
            global: {stubs: {'b-modal': BModalStub}}
        })

        expect(wrapper.find('img').attributes('src')).toContain(icon)
    })

    it('renders validation messages as text instead of injected HTML', () => {
        const message = 'Multiple VMs have the same name: <img src=x onerror=alert(1)>'
        const wrapper = mount(SaveScenario, {
            props: {showModal: true, totalMsg: message},
            global: {stubs: {'b-modal': BModalStub}}
        })

        expect(wrapper.find('p').text()).toBe(message)
        expect(wrapper.find('p img').exists()).toBe(false)
    })
})

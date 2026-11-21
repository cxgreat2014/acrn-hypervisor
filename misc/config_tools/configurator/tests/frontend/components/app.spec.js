import {describe, expect, it} from 'vitest'
import {mount} from '@vue/test-utils'
import App from '../../../src/App.vue'

function mountApp() {
    return mount(App, {
        global: {
            stubs: {
                ControlBar: {template: '<section class="control-bar"><slot /></section>'},
                Footer: {template: '<footer class="app-footer" />'},
            },
            components: {
                RouterView: {template: '<main class="routed-view" />'},
            },
        },
    })
}

describe('application shell', () => {
    it('renders the control bar, routed content, and footer', () => {
        const wrapper = mountApp()

        expect(wrapper.find('.control-bar').exists()).toBe(true)
        expect(wrapper.find('.acrnBody').exists()).toBe(true)
        expect(wrapper.find('.routed-view').exists()).toBe(true)
        expect(wrapper.find('.app-footer').exists()).toBe(true)
    })
})

import {beforeEach, describe, expect, it, vi} from 'vitest'
import {mount} from '@vue/test-utils'
import ControlBar from '../../../src/components/common/ControlBar.vue'

let platform

function createFakePlatform() {
    return {
        supportsDevtools: true,
        window: {
            minimize: vi.fn(),
            toggleMaximize: vi.fn(),
            close: vi.fn(),
            openDevtools: vi.fn(),
        },
    }
}

function mountControlBar() {
    return mount(ControlBar, {global: {mocks: {$platform: platform}}})
}

describe('window control bar', () => {
    beforeEach(() => {
        platform = createFakePlatform()
    })

    it('minimizes and closes the native window', () => {
        const wrapper = mountControlBar()

        wrapper.vm.minus()
        wrapper.vm.close()

        expect(platform.window.minimize).toHaveBeenCalledTimes(1)
        expect(platform.window.close).toHaveBeenCalledTimes(1)
    })

    it('toggles native window maximization', () => {
        const wrapper = mountControlBar()

        wrapper.vm.maximize()

        expect(platform.window.toggleMaximize).toHaveBeenCalledTimes(1)
    })

    it('asks the platform to open developer tools', () => {
        const wrapper = mountControlBar()

        wrapper.vm.openDevtools()

        expect(platform.window.openDevtools).toHaveBeenCalledTimes(1)
    })

    it('keeps the window controls outside the native drag region', () => {
        const wrapper = mountControlBar()
        const controls = wrapper.find('.controlButtons')

        expect(controls.attributes('data-tauri-drag-region')).toBeUndefined()
        expect(controls.element.children).toHaveLength(4)
    })

    it('hides developer tools in builds without devtools support', () => {
        platform.supportsDevtools = false
        const wrapper = mountControlBar()

        expect(wrapper.find('.controlButtons').element.children).toHaveLength(3)
        expect(wrapper.find('.controlButtons').text()).not.toContain('Cog')
    })
})

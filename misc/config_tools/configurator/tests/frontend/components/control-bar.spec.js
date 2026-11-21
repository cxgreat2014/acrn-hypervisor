import {beforeEach, describe, expect, it, vi} from 'vitest'
import {mount} from '@vue/test-utils'
import ControlBar from '../../../src/components/common/ControlBar.vue'

let platform

function createFakePlatform() {
    return {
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
})

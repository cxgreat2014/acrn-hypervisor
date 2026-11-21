import {describe, expect, it, vi} from 'vitest'
import {createApp} from 'vue'
import {createPinia, defineStore, setActivePinia} from 'pinia'
import type {EnginePort} from '../../../src/engine/types'
import type {PlatformPorts} from '../../../src/platform/types'
import {createServicePlugin} from '../../../src/stores/services'

const useServiceProbeStore = defineStore('service-probe', {
    actions: {
        services() {
            return {engine: this.$engine, platform: this.$platform}
        },
    },
})

function setupServices() {
    const engine = {dispose: vi.fn()} as unknown as EnginePort
    const platform = {getHome: vi.fn()} as unknown as PlatformPorts
    const app = createApp({})
    const pinia = createPinia()
    app.use(pinia)
    pinia.use(createServicePlugin({engine, platform}))
    setActivePinia(pinia)
    const store = useServiceProbeStore()
    return {app, engine, platform, store}
}

describe('Pinia service plugin', () => {
    it('injects the same services into option stores and component properties', () => {
        const {app, engine, platform, store} = setupServices()

        expect(store.services()).toEqual({engine, platform})
        expect(store.$engine).toBe(engine)
        expect(store.$platform).toBe(platform)
        expect(app.config.globalProperties.$engine).toBe(engine)
        expect(app.config.globalProperties.$platform).toBe(platform)
    })

    it('keeps service instances independent between Pinia installations', () => {
        const first = setupServices()
        const second = setupServices()

        expect(first.store.$engine).toBe(first.engine)
        expect(second.store.$engine).toBe(second.engine)
        expect(first.store.$platform).not.toBe(second.store.$platform)
    })
})

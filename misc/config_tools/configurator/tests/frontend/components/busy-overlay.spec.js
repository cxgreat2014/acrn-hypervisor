import {mount} from '@vue/test-utils'
import {describe, expect, it} from 'vitest'
import BusyOverlay from '../../../src/components/common/BusyOverlay.vue'
import Config from '../../../src/features/configuration/Config.vue'

describe('engine busy overlay', () => {
    it('blocks pointer input only for a blocking operation', () => {
        const blocking = mount(BusyOverlay, {props: {message: 'Saving', blocking: true}})
        const passive = mount(BusyOverlay, {props: {message: 'Loading'}})

        expect(blocking.attributes('role')).toBe('status')
        expect(blocking.classes()).toContain('engine-busy-overlay')
        expect(blocking.classes()).not.toContain('engine-busy-overlay-passive')
        expect(blocking.find('.engine-busy-message').text()).toBe('Saving')
        expect(passive.classes()).toContain('engine-busy-overlay-passive')
        expect(passive.find('.engine-busy-message').text()).toBe('Loading')
    })

    it('describes a save before a pending load and stays hidden when idle', () => {
        const busyMessage = Config.computed.busyMessage

        expect(busyMessage.call({saving: true, scenarioStore: {pendingLoads: 1}}))
            .toBe('Saving the scenario and generating configuration files…')
        expect(busyMessage.call({saving: false, scenarioStore: {pendingLoads: 1}}))
            .toBe('Loading the configuration…')
        expect(busyMessage.call({saving: false, scenarioStore: {pendingLoads: 0}})).toBe('')
    })
})

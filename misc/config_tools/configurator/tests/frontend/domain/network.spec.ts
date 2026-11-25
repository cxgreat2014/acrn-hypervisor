import {readFileSync} from 'node:fs'
import path from 'node:path'
import {describe, expect, it} from 'vitest'
import {
    INTERFACE_NAME_PATTERN,
    findInvalidNetworkInterface,
    invalidNetworkInterfaceMessage,
    isValidInterfaceName,
} from '../../../src/domain/scenario/network'

describe('virtio network interface names', () => {
    it('uses the interface_name pattern of the Scenario schema', () => {
        const xsd = readFileSync(
            path.resolve(__dirname, '../../../../schema/VMtypes.xsd'), 'utf8')
        const definition = xsd.slice(xsd.indexOf('<xs:complexType name="VirtioNetworkConfiguration">'))
        const pattern = /<xs:pattern value="([^"]+)" \/>/.exec(definition)
        expect(pattern?.[1]).toBe(INTERFACE_NAME_PATTERN)
    })

    it.each([
        ['WaaG', true],
        ['tap_1-x', true],
        [7, true],
        ['', false],
        [null, false],
        [undefined, false],
        ['two words', false],
        ['eth0!', false],
    ])('checks %j as a whole value: %s', (value, valid) => {
        expect(isValidInterfaceName(value)).toBe(valid)
    })

    it('accepts a pattern from the form schema', () => {
        expect(isValidInterfaceName('abc', '[a-c]+')).toBe(true)
        expect(isValidInterfaceName('abcd', '[a-c]+')).toBe(false)
    })

    it('finds the first Virtio network device without a valid interface name', () => {
        const doc = {
            hv: {},
            vm: [
                {'@id': 0, name: 'SERVICE', load_order: 'SERVICE_VM'},
                {'@id': 1, name: 'GOOD', virtio_devices: {network: [{interface_name: 'WaaG'}]}},
                {'@id': 2, name: 'SINGLE', virtio_devices: {network: {interface_name: 'tap0'}}},
                {'@id': 3, name: 'EMPTY', virtio_devices: {
                    network: [{interface_name: 'ok'}, {virtio_framework: 'User space based (VBSU)'}]
                }},
                {'@id': 4, name: 'LATER', virtio_devices: {network: [{interface_name: ''}]}},
            ],
        }

        expect(findInvalidNetworkInterface(doc)).toEqual({vmId: 3, vmName: 'EMPTY', index: 1})
    })

    it('accepts documents whose devices are all named or that have no VM list', () => {
        expect(findInvalidNetworkInterface({hv: {}})).toBeNull()
        expect(findInvalidNetworkInterface({hv: {}, vm: [
            {'@id': 0, name: 'A', virtio_devices: {network: [{interface_name: 'a'}, null]}},
            {'@id': 1, name: 'B', virtio_devices: {}},
            {'@id': 2, name: 'C', virtio_devices: null},
        ]})).toBeNull()
    })

    it('names the VM and the device in the save message', () => {
        expect(invalidNetworkInterfaceMessage({vmId: 3, vmName: 'POST_STD_VM1', index: 1}))
            .toBe('Virtio network device 2 of VM POST_STD_VM1 needs a network interface name ' +
                'of letters, digits, underscores or dashes. Enter the name or remove the device.')
    })
})

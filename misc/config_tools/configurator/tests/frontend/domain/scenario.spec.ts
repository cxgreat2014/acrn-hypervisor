import {describe, expect, it} from 'vitest'
import {convertScenarioToXML, createNewScenario, newVM} from '@/domain/scenario'

describe('scenario VM creation', () => {
    it('creates pre- and post-launched VMs with a default vCPU affinity', () => {
        const expectedAffinity = {
            pcpu: [{pcpu_id: null, real_time_vcpu: 'n'}]
        }

        expect(newVM(0, 'PRE_LAUNCHED_VM')).toEqual({
            '@id': 0,
            uid: 0,
            load_order: 'PRE_LAUNCHED_VM',
            name: 'VM0',
            cpu_affinity: expectedAffinity
        })
        expect(newVM(2, 'POST_LAUNCHED_VM')).toEqual({
            '@id': 2,
            uid: 2,
            load_order: 'POST_LAUNCHED_VM',
            name: 'VM2',
            cpu_affinity: expectedAffinity
        })
    })

    it('creates a Service VM without a default vCPU affinity', () => {
        expect(newVM(1, 'SERVICE_VM')).toEqual({
            '@id': 1,
            uid: 1,
            load_order: 'SERVICE_VM',
            name: 'VM1',
            cpu_affinity: null
        })
    })
})

describe('scenario creation', () => {
    it('numbers VMs sequentially in pre, Service, post load order', () => {
        expect(createNewScenario(2, 1, 1)).toEqual({
            hv: {},
            vm: [
                {
                    '@id': 0,
                    uid: 0,
                    load_order: 'PRE_LAUNCHED_VM',
                    name: 'VM0',
                    cpu_affinity: {pcpu: [{pcpu_id: null, real_time_vcpu: 'n'}]}
                },
                {
                    '@id': 1,
                    uid: 1,
                    load_order: 'PRE_LAUNCHED_VM',
                    name: 'VM1',
                    cpu_affinity: {pcpu: [{pcpu_id: null, real_time_vcpu: 'n'}]}
                },
                {
                    '@id': 2,
                    uid: 2,
                    load_order: 'SERVICE_VM',
                    name: 'VM2',
                    cpu_affinity: null
                },
                {
                    '@id': 3,
                    uid: 3,
                    load_order: 'POST_LAUNCHED_VM',
                    name: 'VM3',
                    cpu_affinity: {pcpu: [{pcpu_id: null, real_time_vcpu: 'n'}]}
                }
            ]
        })
    })

    it('creates an empty scenario when every VM count is zero', () => {
        expect(createNewScenario(0, 0, 0)).toEqual({hv: {}, vm: []})
    })
})

describe('scenario XML conversion', () => {
    it('retains the generic serializer declaration, attributes, indentation and null handling', () => {
        const scenario = {
            'acrn-config': {
                '@board': 'board & one',
                hv: {},
                vm: [{
                    '@id': 0,
                    name: 'VM<0>',
                    load_order: 'SERVICE_VM',
                    cpu_affinity: null
                }]
            }
        }

        expect(convertScenarioToXML(scenario)).toBe(
            '<?xml version="1.0" encoding="utf-8"?>\n' +
            '<acrn-config board="board &amp; one">\n' +
            '  <hv>\n' +
            '  </hv>\n' +
            '  <vm id="0">\n' +
            '    <name>VM&lt;0&gt;</name>\n' +
            '    <load_order>SERVICE_VM</load_order>\n' +
            '  </vm>\n' +
            '</acrn-config>'
        )
    })
})

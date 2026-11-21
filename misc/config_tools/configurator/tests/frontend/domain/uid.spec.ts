import {describe, expect, it} from 'vitest'
import {
    assignVmUids,
    prepareScenarioForXml,
    removeVmReferencesByUid,
    syncVmReferences,
} from '../../../src/domain/references/uid'

function scenario() {
    return {
        vm: [
            {'@id': 0, name: 'A'},
            {'@id': 1, name: 'B'},
        ],
        hv: {
            FEATURES: {
                IVSHMEM: {
                    IVSHMEM_REGION: [{
                        IVSHMEM_VMS: {
                            IVSHMEM_VM: [{VM_NAME: 'A'}, {VM_NAME: 'B'}]
                        }
                    }]
                }
            },
            vuart_connections: {
                vuart_connection: [{
                    endpoint: [{vm_name: 'A'}, {vm_name: 'B'}]
                }]
            },
            CACHE_REGION: {
                CACHE_ALLOCATION: [{
                    POLICY: [{VM: 'A'}, {VM: 'B'}]
                }]
            }
        }
    }
}

describe('stable VM uids', () => {
    it('assigns unique uids and preserves existing ones', () => {
        const doc = scenario()
        doc.vm[0].uid = 7

        const next = assignVmUids(doc, new Map(), 1)

        expect(doc.vm[0].uid).toBe(7)
        expect(doc.vm[1].uid).toBe(8)
        expect(next).toBe(9)
    })

    it('attaches uids and follows renames without deleting references', () => {
        const doc = scenario()
        assignVmUids(doc)
        syncVmReferences(doc)

        const region = doc.hv.FEATURES.IVSHMEM.IVSHMEM_REGION[0].IVSHMEM_VMS.IVSHMEM_VM
        const endpoints = doc.hv.vuart_connections.vuart_connection[0].endpoint
        const policies = doc.hv.CACHE_REGION.CACHE_ALLOCATION[0].POLICY
        expect(region.map(vm => vm.VM_UID)).toEqual([1, 2])

        doc.vm[1].name = 'B2'
        syncVmReferences(doc)
        expect(region[1].VM_NAME).toBe('B2')
        expect(endpoints[1].vm_name).toBe('B2')
        expect(policies[1].VM).toBe('B2')

        doc.vm[0].name = ''
        syncVmReferences(doc)
        expect(region[0].VM_NAME).toBe('A')
        expect(endpoints[0].vm_name).toBe('A')
        expect(policies[0].VM).toBe('A')
    })

    it('removes references by uid and keeps the existing pruning rules', () => {
        const doc = scenario()
        assignVmUids(doc)
        syncVmReferences(doc)

        removeVmReferencesByUid(doc, 1, 'A')

        expect(doc.hv.FEATURES.IVSHMEM.IVSHMEM_REGION).toEqual([])
        expect(doc.hv.vuart_connections.vuart_connection).toEqual([])
        expect(doc.hv.CACHE_REGION.CACHE_ALLOCATION[0].POLICY.map(policy => policy.VM))
            .toEqual(['B'])
    })

    it('serializes names and strips every runtime uid field', () => {
        const doc = scenario()
        assignVmUids(doc)
        syncVmReferences(doc)

        const prepared = prepareScenarioForXml({'acrn-config': doc})['acrn-config']
        const text = JSON.stringify(prepared)

        expect(text).not.toContain('"uid"')
        expect(text).not.toContain('VM_UID')
        expect(prepared.hv.vuart_connections.vuart_connection[0].endpoint[0].vm_name)
            .toBe('A')
    })
})

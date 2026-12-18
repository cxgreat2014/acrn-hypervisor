import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import type {EnginePort, ScenarioDoc} from '../../../src/engine/types'
import {setupTestServices} from '../helpers/services'
import {useScenarioStore} from '../../../src/stores/scenario'

let engine: EnginePort

beforeEach(() => {
    ({engine} = setupTestServices())
})

afterEach(() => {
    vi.restoreAllMocks()
})

const vm = (id: number, name: string): ScenarioDoc =>
    ({'@id': id, name, load_order: 'PRE_LAUNCHED_VM'})
const region = (name: string, ...vmNames: string[]): ScenarioDoc =>
    ({name, IVSHMEM_VMS: {IVSHMEM_VM: vmNames.map(vmName => ({VM_NAME: vmName}))}})
const scenario = (vms: ScenarioDoc[], regions: ScenarioDoc[], endpoints: string[] = []): ScenarioDoc => ({
    hv: {
        FEATURES: {
            RDT: {RDT_ENABLED: 'n'},
            IVSHMEM: {IVSHMEM_REGION: regions}
        },
        vuart_connections: {
            vuart_connection: endpoints.length > 0
                ? [{name: 'link', endpoint: endpoints.map(name => ({vm_name: name}))}]
                : []
        }
    },
    vm: vms
})
const regionsOf = (doc: ScenarioDoc) => doc.hv.FEATURES.IVSHMEM.IVSHMEM_REGION
    .map((entry: ScenarioDoc) =>
        [entry.name, entry.IVSHMEM_VMS.IVSHMEM_VM.map((member: ScenarioDoc) => member.VM_NAME)])
const endpointsOf = (doc: ScenarioDoc) => doc.hv.vuart_connections.vuart_connection[0].endpoint
    .map((endpoint: ScenarioDoc) => endpoint.vm_name)

describe('IVSHMEM regions when a VM is removed', () => {
    it('keeps a region the removed VM was not in, however few VMs it has', () => {
        const store = useScenarioStore()
        store.load(scenario(
            [vm(0, 'A'), vm(1, 'B'), vm(2, 'C')],
            [region('single', 'A'), region('shared', 'A', 'B', 'C')]
        ))

        store.removeVm(2)

        expect(regionsOf(store.doc!)).toEqual([['single', ['A']], ['shared', ['A', 'B']]])
    })

    it('removes a region that is left with one VM', () => {
        const store = useScenarioStore()
        store.load(scenario(
            [vm(0, 'A'), vm(1, 'B'), vm(2, 'C')],
            [region('single', 'A'), region('pair', 'B', 'C')]
        ))

        store.removeVm(2)

        expect(regionsOf(store.doc!)).toEqual([['single', ['A']]])
    })
})

describe('references of a VM whose name is cleared while it is typed', () => {
    it.each([
        ['through the name field', (store: ReturnType<typeof useScenarioStore>, from: string, to: string) =>
            store.renameVm(from, to, 0)],
        ['through the form', (store: ReturnType<typeof useScenarioStore>, _from: string, to: string) =>
            store.updateActiveForm(0, {'@id': 0, name: to, load_order: 'PRE_LAUNCHED_VM'})],
    ])('stay with that VM when another VM has the name it passed through, edited %s', (_label, rename) => {
        const store = useScenarioStore()
        store.load(scenario(
            [vm(0, 'AB'), vm(1, 'A'), vm(2, 'S')],
            [region('shared', 'AB', 'S')]
        ))

        rename(store, 'AB', 'A')
        rename(store, 'A', '')
        // An edit elsewhere while the name is empty.
        store.updateActiveForm(-1, {...store.doc!.hv, marker: 1})
        rename(store, '', 'Z')

        expect(regionsOf(store.doc!)).toEqual([['shared', ['Z', 'S']]])
    })

    it('follow a VM chosen in a reference widget while their VM has no name', () => {
        const store = useScenarioStore()
        store.load(scenario(
            [vm(0, 'AB'), vm(1, 'A'), vm(2, 'S')],
            [region('shared', 'AB', 'S')]
        ))
        store.renameVm('AB', '', 0)

        // The widget writes the chosen name and leaves the older uid.
        const hv = JSON.parse(JSON.stringify(store.doc!.hv))
        hv.FEATURES.IVSHMEM.IVSHMEM_REGION[0].IVSHMEM_VMS.IVSHMEM_VM[0].VM_NAME = 'A'
        store.updateActiveForm(-1, hv)
        store.renameVm('', 'Z', 0)

        expect(regionsOf(store.doc!)).toEqual([['shared', ['A', 'S']]])
    })
})

describe('a save refused for the names of the VMs', () => {
    async function saveWithNames(names: string[], error: string) {
        const store = useScenarioStore()
        store.board = {content: '<board/>'} as never
        store.load(scenario([vm(0, 'A'), vm(1, 'B'), vm(2, 'S')], [], ['A', 'S']))
        store.renameVm('B', names[1], 1)
        // The engine returns a new document without the identities kept
        // while editing.
        engine.populateDefaults = vi.fn(() => ({
            json: {'acrn-config': scenario(names.map((name, id) => vm(id, name)), [], [names[0], 'S'])}
        }))

        const report = await store.save('/work/', error)

        expect(report.success).toBe(false)
        return store
    }

    it('leaves the references of two VMs with one name where they were', async () => {
        const store = await saveWithNames(['A', 'A', 'S'], 'Multiple VMs have the same name: A.')

        store.renameVm('A', 'B', 1)

        expect(store.doc!.vm.map((entry: ScenarioDoc) => entry.name)).toEqual(['A', 'B', 'S'])
        expect(endpointsOf(store.doc!)).toEqual(['A', 'S'])
    })
})

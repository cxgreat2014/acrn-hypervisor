import {beforeEach, describe, expect, it, vi} from 'vitest'
import type {EnginePort} from '../../../src/engine/types'
import type {PlatformPorts} from '../../../src/platform/types'
import {setupTestServices} from '../helpers/services'
import {useScenarioStore} from '../../../src/stores/scenario'
import {removeVm, renameVm} from '../../../src/domain/references/rename'
import {setClosMask} from '../../../src/domain/cat/toScenario'
import {pruneStaleLaunchScripts} from '../../../src/domain/artifacts/pipeline'
import {createWebMockPlatform} from '../../../src/platform/webMock'

function deferred<T>() {
    let resolve!: (value: T) => void
    let reject!: (reason?: unknown) => void
    const promise = new Promise<T>((resolvePromise, rejectPromise) => {
        resolve = resolvePromise
        reject = rejectPromise
    })
    return {promise, resolve, reject}
}

let engine: EnginePort
let platform: PlatformPorts

beforeEach(() => {
    ({engine, platform} = setupTestServices())
})

describe('scenario grouping and file-load guards', () => {
    it('ignores VMs whose load order is not a known group', () => {
        const store = useScenarioStore()
        store.doc = {
            hv: {},
            vm: [
                {'@id': 0, name: 'UNKNOWN', load_order: 'UNKNOWN'},
                {'@id': 1, name: 'VM1', load_order: 'POST_LAUNCHED_VM'},
            ]
        }

        expect(store.vmsByLoadOrder.POST_LAUNCHED_VM).toHaveLength(1)
        expect(store.vmsByLoadOrder.PRE_LAUNCHED_VM).toHaveLength(0)
    })

    it('discards a successful Board result after a newer revision', async () => {
        const store = useScenarioStore()
        const pending = deferred<string>()
        vi.spyOn(platform.fs, 'readText').mockReturnValue(pending.promise)
        const loading = store.loadBoardFromFile('/work/board.xml')
        store.invalidate()
        pending.resolve('<board/>')

        await expect(loading).resolves.toBeNull()
    })

    it('swallows a Board read failure that a newer revision superseded', async () => {
        const store = useScenarioStore()
        const pending = deferred<string>()
        vi.spyOn(platform.fs, 'readText').mockReturnValue(pending.promise)
        const loading = store.loadBoardFromFile('/work/board.xml')
        store.invalidate()
        pending.reject(new Error('unreadable'))

        await expect(loading).resolves.toBeNull()
    })

    it('discards a Scenario whose selection changed before the engine ran', async () => {
        const store = useScenarioStore()
        vi.spyOn(platform.fs, 'readText').mockResolvedValue('<scenario/>')
        let selectionChecks = 0
        const loadScenario = vi.spyOn(engine, 'loadScenario')

        await expect(store.loadFromFile('/work/scenario.xml',
            () => ++selectionChecks === 1)).resolves.toBeNull()
        // The selection is re-checked after structural validation so the
        // engine is not asked to parse a Scenario the user already left.
        expect(engine.loadScenario).not.toHaveBeenCalled()
    })

    it('discards a Scenario loaded after the store revision advanced', async () => {
        const store = useScenarioStore()
        vi.spyOn(platform.fs, 'readText').mockResolvedValue('<scenario/>')
        vi.spyOn(engine, 'validateScenarioStructure').mockImplementation(() => {
            store.invalidate()
            return ''
        })

        await expect(store.loadFromFile('/work/scenario.xml')).resolves.toBeNull()
        expect(engine.loadScenario).not.toHaveBeenCalled()
        expect(store.doc).toBeNull()
    })

    it('skips schema derivation until a VM, document, board, and schema are present', async () => {
        const store = useScenarioStore()
        store.activeVmId = 0
        await expect(store.updateLoadSchema()).resolves.toBe(true)
        store.doc = {hv: {}, vm: [{'@id': 0, load_order: 'PRE_LAUNCHED_VM'}]}
        await store.updateLoadSchema()
        store.board = {name: 'board.xml', content: '<board/>', CAT_INFO: []}
        await store.updateLoadSchema()
        expect(engine.deriveSchema).not.toHaveBeenCalled()
        store.schemas = {}
        await expect(store.updateLoadSchema()).resolves.toBe(true)

        expect(engine.deriveSchema).toHaveBeenCalledTimes(1)
    })

    it('discards a derived PCI list when the Board or document changed meanwhile', async () => {
        const store = useScenarioStore()
        const schemas = {PreLaunchedVM: {BasicConfigType: {definitions: {
            PCIDevsConfiguration: {properties: {pci_dev: {items: {enum: ['old']}}}},
        }}}}
        const release: Array<() => void> = []
        engine.deriveSchema = vi.fn(() => new Promise<string[]>(resolve => {
            release.push(() => resolve(['new']))
        }))
        store.board = {name: 'board.xml', content: '<board/>', CAT_INFO: []}
        store.schemas = schemas
        store.doc = {hv: {}, vm: [{'@id': 0, load_order: 'PRE_LAUNCHED_VM'}]}

        const boardSwitch = store.setActiveVm(0)
        store.board = {name: 'other.xml', content: '<other/>', CAT_INFO: []}
        release.shift()!()
        await boardSwitch
        expect(store.activeVmId).toBe(-1)
        expect(store.schemas).toEqual(schemas)

        const documentSwitch = store.updateLoadSchema(0)
        store.doc = {hv: {}, vm: []}
        release.shift()!()
        await expect(documentSwitch).resolves.toBe(false)
        expect(store.schemas).toEqual(schemas)

        const currentSwitch = store.setActiveVm(0)
        expect(store.activeVmId).toBe(-1)
        release.shift()!()
        await currentSwitch
        expect(store.activeVmId).toBe(0)
        expect(store.schemas.PreLaunchedVM.BasicConfigType.definitions.PCIDevsConfiguration
            .properties.pci_dev.items.enum).toEqual(['new'])
    })
})

describe('scenario VM action guards', () => {
    it('renames references when a form update changes only the name', () => {
        const store = useScenarioStore()
        store.doc = {
            hv: {},
            vm: [{
                '@id': 0, name: 'OLD', load_order: 'PRE_LAUNCHED_VM',
                vm_type: 'STANDARD_VM', cpu_affinity: {pcpu: [{pcpu_id: 0, real_time_vcpu: 'y'}]}
            }]
        }
        const renamed = {...store.doc.vm[0], name: 'NEW'}

        store.updateActiveForm(0, renamed)

        expect(store.doc.vm[0].name).toBe('NEW')
        expect(store.doc.vm[0].cpu_affinity?.pcpu[0].real_time_vcpu).toBe('n')
        expect(store.dirty).toBe(true)
    })

    it('keeps real-time vCPUs for an RTVM form update', () => {
        const store = useScenarioStore()
        store.doc = {
            hv: {},
            vm: [{
                '@id': 0, name: 'RT', load_order: 'PRE_LAUNCHED_VM',
                vm_type: 'RTVM', cpu_affinity: {pcpu: [{pcpu_id: 0, real_time_vcpu: 'y'}]}
            }]
        }

        store.updateActiveForm(0, {...store.doc.vm[0]})

        expect(store.doc.vm[0].cpu_affinity?.pcpu[0].real_time_vcpu).toBe('y')
    })

    it('ignores form updates for a missing VM or document', () => {
        const store = useScenarioStore()
        store.updateActiveForm(0, {})
        store.doc = {hv: {}, vm: []}
        store.update(5, {name: 'MISSING'})

        expect(store.doc.vm).toEqual([])
        expect(store.dirty).toBe(false)
    })

    it('adds the VM already selected, or not at all when the document changed meanwhile', async () => {
        const store = useScenarioStore()
        let release: () => void = () => {}
        engine.deriveSchema = vi.fn(() => new Promise<string[]>(resolve => {
            release = () => resolve([])
        }))
        store.board = {name: 'board.xml', content: '<board/>', CAT_INFO: []}
        store.schemas = {PreLaunchedVM: {}}
        const original = {hv: {}, vm: [{'@id': 0, name: 'VM0', load_order: 'SERVICE_VM'}]}
        store.doc = original

        const adding = store.addVm('PRE_LAUNCHED_VM')
        expect(store.doc.vm).toHaveLength(1)
        release()
        await expect(adding).resolves.toBe(1)
        expect(store.doc.vm).toHaveLength(2)
        expect(store.activeVmId).toBe(1)

        const abandoned = store.addVm('PRE_LAUNCHED_VM')
        store.doc = {hv: {}, vm: []}
        release()
        await expect(abandoned).resolves.toBe(-1)
        expect(original.vm).toHaveLength(2)
        expect(store.doc.vm).toEqual([])
    })

    it('allocates unique ids to additions that overlap while the engine works', async () => {
        const store = useScenarioStore()
        const releases: Array<() => void> = []
        engine.deriveSchema = vi.fn(() => new Promise<string[]>(resolve => {
            releases.push(() => resolve([]))
        }))
        store.board = {name: 'board.xml', content: '<board/>', CAT_INFO: []}
        store.schemas = {PreLaunchedVM: {}}
        store.doc = {hv: {}, vm: [{'@id': 0, name: 'VM0', load_order: 'PRE_LAUNCHED_VM'}]}

        const first = store.addVm('POST_LAUNCHED_VM')
        const second = store.addVm('POST_LAUNCHED_VM')
        releases.forEach(release => release())

        await expect(Promise.all([first, second])).resolves.toEqual([2, 3])
        expect(store.doc.vm.map(vm => [vm['@id'], vm.load_order])).toEqual([
            [0, 'PRE_LAUNCHED_VM'], [1, 'SERVICE_VM'],
            [2, 'POST_LAUNCHED_VM'], [3, 'POST_LAUNCHED_VM'],
        ])
        expect(store.activeVmId).toBe(3)
    })

    it('allocates ids while ignoring names that are not VM<number>', async () => {
        const store = useScenarioStore()
        store.doc = {
            hv: {},
            vm: [
                {'@id': 4, name: 'custom', load_order: 'SERVICE_VM'},
                {'@id': 2, name: 'VM1', load_order: 'POST_LAUNCHED_VM'},
            ]
        }

        const vmId = await store.addVm('POST_LAUNCHED_VM')

        expect(vmId).toBe(5)
        expect(store.doc.vm).toHaveLength(3)
        expect(store.doc.vm[2]).toMatchObject({'@id': 5, load_order: 'POST_LAUNCHED_VM'})
    })

    it('adds a Service VM only when a post-launched VM needs one', async () => {
        const store = useScenarioStore()
        store.doc = {hv: {}, vm: [{'@id': 3, name: 'VM3', load_order: 'PRE_LAUNCHED_VM'}]}

        const vmId = await store.addVm('POST_LAUNCHED_VM')

        expect(vmId).toBe(5)
        expect(store.doc.vm.map(vm => vm.load_order)).toEqual([
            'PRE_LAUNCHED_VM', 'SERVICE_VM', 'POST_LAUNCHED_VM'
        ])
    })

    it('ignores renames, additions, and removals without a document', async () => {
        const store = useScenarioStore()

        store.renameVm('OLD', 'NEW')
        await expect(store.addVm('POST_LAUNCHED_VM')).resolves.toBe(-1)
        store.removeVm(0)

        expect(store.doc).toBeNull()
        expect(store.revision).toBe(0)
    })

    it('keeps references when renaming to a transient empty name', () => {
        const store = useScenarioStore()
        store.doc = {
            hv: {
                vuart_connections: {
                    vuart_connection: [{endpoint: [{vm_name: 'OLD'}, {vm_name: 'KEEP'}]}]
                }
            },
            vm: [{'@id': 0, name: 'OLD', load_order: 'PRE_LAUNCHED_VM'}]
        }

        store.renameVm('OLD', '')

        expect(store.doc.hv.vuart_connections.vuart_connection).toHaveLength(1)
        expect(store.dirty).toBe(true)
    })

    it('ignores the initial form change when no previous VM name is known', () => {
        const store = useScenarioStore()
        store.doc = {
            hv: {
                vuart_connections: {
                    vuart_connection: [{endpoint: [{vm_name: ''}, {vm_name: ''}]}]
                }
            },
            vm: [{'@id': 0, name: 'VM0', load_order: 'PRE_LAUNCHED_VM'}]
        }

        store.renameVm('', 'VM0')

        expect(store.doc.hv.vuart_connections.vuart_connection[0].endpoint)
            .toEqual([{vm_name: ''}, {vm_name: ''}])
    })

    it('renames references from the remembered name after a transient clear', () => {
        const store = useScenarioStore()
        store.doc = {
            hv: {
                vuart_connections: {
                    vuart_connection: [{endpoint: [{vm_name: 'OLD'}, {vm_name: 'KEEP'}]}]
                }
            },
            vm: [{'@id': 0, name: 'OLD', load_order: 'PRE_LAUNCHED_VM'}]
        }
        store.activeVmId = 0

        store.renameVm('OLD', '')
        expect(store.doc.hv.vuart_connections.vuart_connection[0].endpoint[0].vm_name).toBe('OLD')

        store.renameVm('', 'NEW')
        expect(store.doc.hv.vuart_connections.vuart_connection[0].endpoint[0].vm_name).toBe('NEW')
    })

    it('removes references from the remembered name when a cleared VM is deleted', () => {
        const store = useScenarioStore()
        store.doc = {
            hv: {
                vuart_connections: {
                    vuart_connection: [{endpoint: [{vm_name: 'OLD'}, {vm_name: 'KEEP'}]}]
                }
            },
            vm: [{'@id': 0, name: 'OLD', load_order: 'PRE_LAUNCHED_VM'}]
        }
        store.activeVmId = 0

        store.renameVm('OLD', '')
        store.removeVm(0)

        expect(store.doc.hv.vuart_connections.vuart_connection).toEqual([])
    })

    it('loads a Scenario without vm elements and can add a VM', async () => {
        const store = useScenarioStore()

        store.load({hv: {}})

        expect(store.doc.vm).toEqual([])
        await expect(store.addVm('PRE_LAUNCHED_VM')).resolves.toBe(0)
        expect(store.doc.vm).toHaveLength(1)
    })

    it('ignores removal when the VM id is not present', () => {
        const store = useScenarioStore()
        store.doc = {hv: {}, vm: [{'@id': 0, name: 'VM0'}]}

        expect(store.removeVm(9)).toEqual([])
        expect(store.doc.vm).toHaveLength(1)
    })

    it('skips validation and save until both Board and Scenario exist', async () => {
        const store = useScenarioStore()
        await expect(store.validateCurrent()).resolves.toBeNull()
        await expect(store.save('/work/')).rejects.toThrow('No board or scenario has been loaded')
        store.doc = {hv: {}, vm: []}
        await expect(store.save('/work/')).rejects.toThrow('No board or scenario has been loaded')
    })
})

describe('domain guard branches', () => {
    it('prunes an IVSHMEM region that has no shared-VM list', () => {
        const doc = {
            hv: {
                FEATURES: {
                    IVSHMEM: {
                        IVSHMEM_REGION: [{NAME: 'region-without-vms'}]
                    }
                }
            },
            vm: [{'@id': 0, name: 'VM0'}]
        }

        removeVm(doc, 'VM0')

        expect(doc.hv.FEATURES.IVSHMEM.IVSHMEM_REGION).toEqual([])
    })

    it('does not prune when the IVSHMEM container is absent', () => {
        const doc = {hv: {}, vm: [{'@id': 0, name: 'VM0'}]}
        expect(removeVm(doc, 'VM0')).toBe(doc)
    })

    it('normalizes a non-array CAT policy to an empty list', () => {
        const region = {
            CACHE_ALLOCATION: [{
                CACHE_ID: '0', CACHE_LEVEL: 3,
                POLICY: null as unknown as never
            }]
        }

        const updated = setClosMask(region, {
            cacheId: '0', cacheLevel: 3, vm: 'VM1', vcpu: 0, type: 'Unified', closMask: '0xf'
        })

        expect(updated.CACHE_ALLOCATION[0].POLICY).toEqual([
            {VM: 'VM1', VCPU: 0, TYPE: 'Unified', CLOS_MASK: '0xf'}
        ])
    })

    it('ignores directory entries that are not launch scripts', async () => {
        const removeFile = vi.fn()
        await pruneStaleLaunchScripts('/work', new Set(), {
            listFiles: async () => [{path: '/work/'}, {path: '/work/README.txt'}],
            removeFile
        })
        expect(removeFile).not.toHaveBeenCalled()
    })

    it('keeps references that do not match the renamed or removed VM', () => {
        const doc = {
            hv: {
                vuart_connections: {
                    vuart_connection: [{endpoint: [{vm_name: 'OTHER'}, {vm_name: 'VM1'}]}]
                }
            },
            vm: []
        }

        renameVm(doc, 'MISSING', 'NEW')

        expect(doc.hv.vuart_connections.vuart_connection[0].endpoint[0].vm_name).toBe('OTHER')
    })
})

describe('browser mock directory listing variants', () => {
    it('lists nested directory entries recursively', async () => {
        const platform = createWebMockPlatform({
            files: {
                '/work/nested/deep/scenario.xml': 'scenario',
                '/work/board.xml': 'board'
            }
        })

        const entries = await platform.fs.list('/work', true)
        const nested = entries.find(entry => entry.path === '/work/nested')
        expect(nested?.children?.[0].path).toBe('/work/nested/deep')
        expect(nested?.children?.[0].children?.[0].path)
            .toBe('/work/nested/deep/scenario.xml')
    })

    it('does not list a deeper directory as a direct child', async () => {
        const platform = createWebMockPlatform({
            files: {'/work/nested/deep/scenario.xml': 'scenario'}
        })

        const entries = await platform.fs.list('/work')
        expect(entries.map(entry => entry.path)).toEqual(['/work/nested'])
    })
})

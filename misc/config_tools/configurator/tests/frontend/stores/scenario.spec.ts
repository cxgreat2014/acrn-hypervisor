import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import type {EnginePort} from '../../../src/engine/types'
import type {PlatformPorts} from '../../../src/platform/types'
import {setupTestServices} from '../helpers/services'
import {useScenarioStore, WORKSPACE_CHANGED_MESSAGE} from '../../../src/stores/scenario'
import {STALE_SAVE_MESSAGE} from '../../../src/domain/artifacts/pipeline'
import type {ScenarioDoc} from '../../../src/engine/types'
import type {CatRegionView, Policy} from '../../../src/domain/cat/model'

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

afterEach(() => {
    vi.restoreAllMocks()
})

describe('scenario getters and CAT guards', () => {
    it('returns empty values for missing schemas, documents, VMs, and names', () => {
        const store = useScenarioStore()

        expect(store.activeSchema).toBeNull()
        expect(store.activeFormData).toEqual({})
        expect(store.vmNames).toEqual([])

        store.schemas = {HV: {title: 'HV'}}
        store.activeVmId = 4
        expect(store.activeSchema).toBeNull()

        store.doc = {hv: {RELEASE: 'y'}, vm: []}
        expect(store.activeSchema).toBeNull()
        expect(store.activeFormData).toEqual({})
        expect(store.vmNames).toEqual([])
    })

    it('leaves an absent document or hypervisor untouched when correcting CAT switches', () => {
        const store = useScenarioStore()

        store.correctCatSwitches()
        expect(store.doc).toBeNull()

        store.doc = {hv: null, vm: []}
        store.correctCatSwitches()
        expect(store.doc.hv).toBeNull()
        expect(store.revision).toBe(0)
    })

    it('creates missing CAT feature containers and writes all default corrections', () => {
        const store = useScenarioStore()
        store.doc = {hv: {}, vm: []}

        store.correctCatSwitches()

        expect(store.doc.hv).toEqual({
            FEATURES: {
                RDT: {RDT_ENABLED: 'n', CDP_ENABLED: 'n', VCAT_ENABLED: 'n'}
            }
        })
    })

    it('applies conflicting CAT switch corrections inside an existing RDT object', () => {
        const store = useScenarioStore()
        store.doc = {
            hv: {FEATURES: {RDT: {RDT_ENABLED: 'n', CDP_ENABLED: 'y', VCAT_ENABLED: 'y'}}},
            vm: []
        }

        store.correctCatSwitches()

        expect(store.doc.hv.FEATURES.RDT).toEqual({
            RDT_ENABLED: 'y', CDP_ENABLED: 'y', VCAT_ENABLED: 'n'
        })
    })

    it('does not dirty the scenario when a CLOS mask has no hypervisor to update', () => {
        const store = useScenarioStore()
        const region = {id: '0', level: 3} as CatRegionView
        const policy: Policy = {VM: 'VM0', VCPU: 0, TYPE: 'Unified', CLOS_MASK: '0xff'}

        store.setClosMask(region, policy, '0x0f')
        expect(store.doc).toBeNull()

        store.doc = {hv: null, vm: []}
        store.setClosMask(region, policy, '0x0f')
        expect(store.doc.hv).toBeNull()
        expect(store.dirty).toBe(false)
        expect(store.revision).toBe(0)
    })
})

describe('scenario file loading', () => {
    it('loads a selected file with the default selection callback and resets editing state', async () => {
        const store = useScenarioStore()
        const doc = {hv: {RELEASE: 'y'}, vm: [{'@id': 0, name: 'VM0'}]}
        vi.spyOn(platform.fs, 'readText').mockResolvedValue('<scenario/>')
        const loadScenario = vi.spyOn(engine, 'loadScenario').mockReturnValue(doc)
        store.activeVmId = 0
        store.dirty = true

        const result = await store.loadFromFile('/work/scenario.xml')

        expect(platform.fs.readText).toHaveBeenCalledWith('/work/scenario.xml')
        expect(loadScenario).toHaveBeenCalledWith({xml: '<scenario/>'})
        expect(result).toEqual(doc)
        expect(store.doc).toEqual(doc)
        expect(store.activeVmId).toBe(-1)
        expect(store.dirty).toBe(false)
        expect(store.loadToken).toBe(1)
        expect(store.revision).toBe(1)
    })

    it('discards a successful result after the load is invalidated', async () => {
        const store = useScenarioStore()
        const pending = deferred<string>()
        vi.spyOn(platform.fs, 'readText').mockReturnValue(pending.promise)
        const current = {hv: {RELEASE: 'n'}, vm: []}
        store.doc = current
        store.dirty = true

        const loading = store.loadFromFile('/work/stale.xml')
        expect(store.invalidate()).toBe(1)
        pending.resolve('<scenario/>')

        await expect(loading).resolves.toBeNull()
        expect(store.doc).toEqual(current)
        expect(store.dirty).toBe(true)
        expect(store.loadToken).toBe(2)
        expect(store.revision).toBe(1)
    })

    it('suppresses a load failure after the load is invalidated', async () => {
        const store = useScenarioStore()
        const pending = deferred<string>()
        vi.spyOn(platform.fs, 'readText').mockReturnValue(pending.promise)
        const current = {hv: {RELEASE: 'n'}, vm: []}
        store.doc = current

        const loading = store.loadFromFile('/work/stale.xml')
        store.invalidate()
        pending.reject(new Error('stale read failed'))

        await expect(loading).resolves.toBeNull()
        expect(store.doc).toEqual(current)
        expect(store.loadToken).toBe(2)
        expect(store.revision).toBe(1)
    })

    it('discards a loaded document when its workspace is no longer selected', async () => {
        const store = useScenarioStore()
        vi.spyOn(platform.fs, 'readText').mockResolvedValue('<scenario/>')
        vi.spyOn(engine, 'loadScenario').mockReturnValue({hv: {}, vm: []})
        const isSelected = vi.fn(() => false)

        await expect(store.loadFromFile('/work/other.xml', isSelected)).resolves.toBeNull()

        expect(isSelected).toHaveBeenCalledOnce()
        expect(store.doc).toBeNull()
        expect(store.dirty).toBe(false)
    })

    it('propagates a current load failure without replacing the document', async () => {
        const store = useScenarioStore()
        const failure = new Error('malformed XML')
        vi.spyOn(platform.fs, 'readText').mockRejectedValue(failure)
        const current = {hv: {RELEASE: 'n'}, vm: []}
        store.doc = current

        await expect(store.loadFromFile('/work/broken.xml')).rejects.toBe(failure)

        expect(store.doc).toEqual(current)
        expect(store.loadToken).toBe(1)
        expect(store.revision).toBe(0)
    })
})


describe('board and scenario structure validation', () => {
    it('loads board data through the injected engine without changing the active board', async () => {
        const store = useScenarioStore()
        const result = {
            scenarioJSONSchema: {HV: {}},
            boardInfo: {name: 'board.board.xml', content: '<board/>', CAT_INFO: [], BIOS_INFO: '', BASE_BOARD_INFO: ''},
        }
        vi.spyOn(platform.fs, 'readText').mockResolvedValue('<board/>')
        vi.spyOn(engine, 'loadBoard').mockReturnValue(result)

        await expect(store.loadBoardFromFile('/work/board.board.xml')).resolves.toBe(result)

        expect(engine.validateBoardStructure).toHaveBeenCalledWith({xml: '<board/>'})
        expect(engine.loadBoard).toHaveBeenCalledWith({xml: '<board/>', path: '/work/board.board.xml'})
        expect(store.board).toBeNull()
        expect(store.loadToken).toBe(1)
        expect(store.revision).toBe(0)
    })

    it('preserves the exact board structure error', async () => {
        const store = useScenarioStore()
        vi.spyOn(platform.fs, 'readText').mockResolvedValue('<broken/>')
        vi.spyOn(engine, 'validateBoardStructure').mockReturnValue('broken root')

        await expect(store.loadBoardFromFile('/work/broken.xml'))
            .rejects.toThrow('The file has broken structure.')
        expect(engine.loadBoard).not.toHaveBeenCalled()
    })

    it('preserves the exact scenario structure error and upgrade guidance', async () => {
        const store = useScenarioStore()
        vi.spyOn(platform.fs, 'readText').mockResolvedValue('<broken/>')
        vi.spyOn(engine, 'validateScenarioStructure').mockReturnValue('broken root')

        await expect(store.loadFromFile('/work/broken.xml')).rejects.toThrow(
            'The loaded file does not look like a valid ACRN scenario XML.\n\n' +
            'If that file is used with ACRN 2.x, try upgrading it following the instructions at https://projectacrn.github.io/latest/tutorials/upgrading_configuration.html.\n'
        )
        expect(engine.loadScenario).not.toHaveBeenCalled()
    })
})

describe('scenario editing guards', () => {
    it('ignores form updates, update aliases, and renames without a document', () => {
        const store = useScenarioStore()

        store.updateActiveForm(-1, {RELEASE: 'y'})
        store.update(0, {name: 'replacement'})
        store.renameVm('VM0', 'VM1')

        expect(store.doc).toBeNull()
        expect(store.dirty).toBe(false)
        expect(store.revision).toBe(0)
    })

    it('ignores a form update for a VM ID that is not in the document', () => {
        const store = useScenarioStore()
        const existing = {'@id': 0, name: 'VM0', load_order: 'PRE_LAUNCHED_VM'}
        store.doc = {hv: {}, vm: [existing]}

        store.updateActiveForm(99, {'@id': 99, name: 'VM99', load_order: 'PRE_LAUNCHED_VM'})

        expect(store.doc.vm).toEqual([existing])
        expect(store.dirty).toBe(false)
        expect(store.revision).toBe(0)
    })

    it('renames references and normalizes non-RT vCPUs when a VM form changes', () => {
        const store = useScenarioStore()
        store.doc = {
            hv: {
                CACHE_REGION: {
                    CACHE_ALLOCATION: [{POLICY: [{VM: 'VM0'}, {VM: 'VM1'}]}]
                }
            },
            vm: [{'@id': 0, name: 'VM0', load_order: 'PRE_LAUNCHED_VM'}]
        }

        store.updateActiveForm(0, {
            '@id': 0,
            name: 'renamed',
            load_order: 'PRE_LAUNCHED_VM',
            vm_type: 'STANDARD_VM',
            cpu_affinity: {pcpu: [{pcpu_id: 0, real_time_vcpu: 'y'}]}
        })

        expect(store.doc.hv.CACHE_REGION.CACHE_ALLOCATION[0].POLICY.map(policy => policy.VM))
            .toEqual(['renamed', 'VM1'])
        expect(store.doc.vm[0].cpu_affinity.pcpu[0].real_time_vcpu).toBe('n')
        expect(store.dirty).toBe(true)
        expect(store.revision).toBe(1)
    })

    it('counts only real form changes as user edits', () => {
        const store = useScenarioStore()
        const vm = {
            '@id': 0,
            uid: 1,
            name: 'VM0',
            load_order: 'PRE_LAUNCHED_VM',
            vm_type: 'STANDARD_VM'
        }
        store.doc = {hv: {}, vm: [vm]}

        store.updateActiveForm(0, JSON.parse(JSON.stringify(vm)))
        expect(store.userEditRevision).toBe(0)

        store.updateActiveForm(0, {...vm, name: 'VM0_NEW'})
        expect(store.userEditRevision).toBe(1)
    })

    it('does not count redundant form refreshes as user edits', () => {
        const store = useScenarioStore()
        const vm = {
            '@id': 0,
            uid: 1,
            name: 'VM0',
            load_order: 'PRE_LAUNCHED_VM',
            vm_type: 'STANDARD_VM'
        }
        store.doc = {hv: {}, vm: [vm]}

        store.renameVm('VM0', 'VM0')
        expect(store.userEditRevision).toBe(0)

        store.renameVm('VM0', 'VM0_NEW')
        expect(store.userEditRevision).toBe(1)
    })

    it('renames only the edited VM when its name passes through another VM name', () => {
        const store = useScenarioStore()
        store.load({
            hv: {
                FEATURES: {
                    IVSHMEM: {
                        IVSHMEM_REGION: [{
                            IVSHMEM_VMS: {IVSHMEM_VM: [{VM_NAME: 'VM1'}, {VM_NAME: 'VM2'}]}
                        }]
                    }
                },
                vuart_connections: {
                    vuart_connection: [{endpoint: [{vm_name: 'VM0'}, {vm_name: 'VM1'}]}]
                },
                CACHE_REGION: {
                    CACHE_ALLOCATION: [{POLICY: [{VM: 'VM1'}, {VM: 'VM2'}]}]
                }
            },
            vm: [
                {'@id': 0, name: 'VM0', load_order: 'PRE_LAUNCHED_VM', vm_type: 'RTVM'},
                {'@id': 1, name: 'VM1', load_order: 'SERVICE_VM', vm_type: 'STANDARD_VM'},
                {'@id': 2, name: 'VM2', load_order: 'POST_LAUNCHED_VM', vm_type: 'STANDARD_VM'}
            ]
        })
        const referenceUids = () => ({
            ivshmem: store.doc.hv.FEATURES.IVSHMEM.IVSHMEM_REGION[0].IVSHMEM_VMS.IVSHMEM_VM
                .map(entry => entry.VM_UID),
            vuart: store.doc.hv.vuart_connections.vuart_connection[0].endpoint
                .map(entry => entry.VM_UID),
            cache: store.doc.hv.CACHE_REGION.CACHE_ALLOCATION[0].POLICY.map(entry => entry.VM_UID)
        })
        const uidsBefore = referenceUids()
        const vm1Uid = store.doc.vm[1].uid
        store.activeVmId = 2

        // ConfigForm emits vmNameChange before the form data update, and the
        // form edits a clone, so the store still holds the previous name when
        // renameVm runs. "VM1" is a transient state on the way to "VM1x".
        let previousName = 'VM2'
        for (const typed of ['V', 'VM', 'VM1', 'VM1x']) {
            store.renameVm(previousName, typed, 2)
            store.updateActiveForm(2, {...store.doc.vm[2], name: typed})
            previousName = typed
            expect(store.doc.vm[1].name).toBe('VM1')
            expect(store.doc.vm[1].uid).toBe(vm1Uid)
        }

        expect(store.doc.vm.map(vm => vm.name)).toEqual(['VM0', 'VM1', 'VM1x'])
        expect(referenceUids()).toEqual(uidsBefore)
        expect(store.doc.hv.CACHE_REGION.CACHE_ALLOCATION[0].POLICY.map(entry => entry.VM))
            .toEqual(['VM1', 'VM1x'])
        expect(store.doc.hv.FEATURES.IVSHMEM.IVSHMEM_REGION[0].IVSHMEM_VMS.IVSHMEM_VM
            .map(entry => entry.VM_NAME)).toEqual(['VM1', 'VM1x'])
    })

    it('ignores a rename for a VM ID that is not in the document', () => {
        const store = useScenarioStore()
        store.doc = {hv: {}, vm: [{'@id': 0, uid: 1, name: 'VM0'}]}

        store.renameVm('VM0', 'VM0_NEW', 5)

        expect(store.doc.vm[0].name).toBe('VM0')
        expect(store.dirty).toBe(false)
        expect(store.revision).toBe(0)
    })

    it('returns -1 rather than adding a VM without a document', async () => {
        const store = useScenarioStore()

        await expect(store.addVm('POST_LAUNCHED_VM')).resolves.toBe(-1)
        expect(store.doc).toBeNull()
        expect(store.dirty).toBe(false)
        expect(store.revision).toBe(0)
    })

    it('handles missing documents and IDs and removes the active VM by default', () => {
        const store = useScenarioStore()
        expect(store.removeVm()).toEqual([])

        store.doc = {
            hv: {},
            vm: [{'@id': 1, name: 'VM1', load_order: 'PRE_LAUNCHED_VM'}]
        }
        store.activeVmId = 9
        expect(store.removeVm()).toEqual([])
        expect(store.doc.vm).toHaveLength(1)
        expect(store.dirty).toBe(false)
        expect(store.revision).toBe(0)

        store.activeVmId = 1
        expect(store.removeVm()).toEqual(['VM1'])
        expect(store.doc.vm).toEqual([])
        expect(store.activeVmId).toBe(-1)
        expect(store.dirty).toBe(true)
        expect(store.revision).toBe(1)
    })

    it('rejects saving when either the document or board is absent', async () => {
        const store = useScenarioStore()

        await expect(store.save('/work')).rejects.toThrow('No board or scenario has been loaded')

        store.doc = {hv: {}, vm: []}
        await expect(store.save('/work')).rejects.toThrow('No board or scenario has been loaded')
        expect(store.revision).toBe(0)
    })
})

describe('asynchronous engine results', () => {
    it('counts pending Board and Scenario loads until each settles', async () => {
        const store = useScenarioStore()
        const board = deferred<string>()
        const scenario = deferred<string>()
        platform.fs.readText = vi.fn((path: string) =>
            path.endsWith('.board.xml') ? board.promise : scenario.promise)
        engine.loadBoard = vi.fn(async () => ({
            scenarioJSONSchema: {},
            boardInfo: {name: 'b', content: '<b/>', CAT_INFO: [], BIOS_INFO: '', BASE_BOARD_INFO: ''},
        }))

        const boardLoad = store.loadBoardFromFile('/work/x.board.xml')
        const scenarioLoad = store.loadFromFile('/work/scenario.xml')
        expect(store.pendingLoads).toBe(2)
        board.resolve('<board/>')
        await boardLoad
        expect(store.pendingLoads).toBe(1)
        scenario.reject(new Error('read failed'))
        await expect(scenarioLoad).rejects.toThrow('read failed')
        expect(store.pendingLoads).toBe(0)
    })

    it('completes a Board import when the user edits a field while the engine loads it', async () => {
        const store = useScenarioStore()
        const result = {
            scenarioJSONSchema: {HV: {}},
            boardInfo: {name: 'b', content: '<b/>', CAT_INFO: [], BIOS_INFO: '', BASE_BOARD_INFO: ''},
        }
        const loaded = deferred<typeof result>()
        vi.spyOn(platform.fs, 'readText').mockResolvedValue('<board/>')
        engine.loadBoard = vi.fn(() => loaded.promise)
        store.doc = {hv: {RELEASE: 'n'}, vm: []}

        const loading = store.loadBoardFromFile('/work/x.board.xml')
        await vi.waitFor(() => expect(engine.loadBoard).toHaveBeenCalled())
        store.updateActiveForm(-1, {RELEASE: 'y'})
        loaded.resolve(result)

        await expect(loading).resolves.toBe(result)
        expect(store.doc.hv).toEqual({RELEASE: 'y'})
        expect(store.pendingLoads).toBe(0)
    })

    it('completes a Scenario import when the user edits a field while the file is read', async () => {
        const store = useScenarioStore()
        const read = deferred<string>()
        vi.spyOn(platform.fs, 'readText').mockReturnValue(read.promise)
        const imported = {hv: {RELEASE: 'n'}, vm: [{'@id': 0, name: 'IMPORTED'}]}
        vi.spyOn(engine, 'loadScenario').mockReturnValue(imported)
        store.doc = {hv: {RELEASE: 'n'}, vm: []}

        const loading = store.loadFromFile('/work/scenario.xml')
        store.updateActiveForm(-1, {RELEASE: 'y'})
        read.resolve('<acrn-config/>')

        await expect(loading).resolves.toEqual(imported)
        expect(store.doc).toEqual(imported)
        expect(store.dirty).toBe(false)
    })

    it('lets the newer of two overlapping Scenario imports win', async () => {
        const store = useScenarioStore()
        const first = deferred<string>()
        const second = deferred<string>()
        platform.fs.readText = vi.fn((path: string) =>
            path === '/work/first.xml' ? first.promise : second.promise)
        engine.loadScenario = vi.fn(({xml}: {xml: string}) => ({hv: {}, vm: [{'@id': 0, name: xml}]}))

        const older = store.loadFromFile('/work/first.xml')
        const newer = store.loadFromFile('/work/second.xml')
        second.resolve('SECOND')
        await expect(newer).resolves.toMatchObject({vm: [{name: 'SECOND'}]})
        first.resolve('FIRST')

        await expect(older).resolves.toBeNull()
        expect(store.doc.vm[0].name).toBe('SECOND')
    })

    it('does not report success when the user edited the Scenario while it was saved', async () => {
        const store = useScenarioStore()
        const populated = deferred<any>()
        engine.populateDefaults = vi.fn(() => populated.promise)
        store.board = {name: 'b', content: '<board/>', CAT_INFO: []}
        store.schemas = {HV: {}}
        store.load({hv: {FEATURES: {RDT: {RDT_ENABLED: 'n'}}}, vm: [
            {'@id': 0, name: 'VM0', load_order: 'PRE_LAUNCHED_VM', memory: {size: 1024}},
        ]})
        const edited = store.doc

        const saving = store.save('/work/')
        store.updateActiveForm(0, {...store.doc.vm[0], memory: {size: 4096}})
        populated.resolve({xml: '<acrn-config/>', json: {'acrn-config': {
            hv: {FEATURES: {RDT: {RDT_ENABLED: 'n'}}},
            vm: [{'@id': 0, name: 'VM0', load_order: 'PRE_LAUNCHED_VM', memory: {size: 1024}}],
        }}})
        const report = await saving

        // Either the save keeps the edit or it fails; it must never announce
        // success for a snapshot that silently lost the edit.
        expect(report.success).toBe(false)
        expect(report.steps.find(step => step.id === 'populateDefaults')).toMatchObject({
            status: 'failed',
            detail: STALE_SAVE_MESSAGE,
        })
        expect(store.doc).toBe(edited)
        expect(store.doc.vm[0].memory.size).toBe(4096)
        expect(store.dirty).toBe(true)
        expect(platform.fs.writeTextAtomic).not.toHaveBeenCalled()
        expect(store.saving).toBe(false)
    })

    it('drops a save whose workspace was reset before the engine populated defaults', async () => {
        const store = useScenarioStore()
        const populated = deferred<any>()
        engine.populateDefaults = vi.fn(() => populated.promise)
        store.board = {name: 'b', content: '<board/>', CAT_INFO: []}
        store.schemas = {HV: {}}
        store.doc = {hv: {FEATURES: {RDT: {RDT_ENABLED: 'n'}}}, vm: [
            {'@id': 0, name: 'VM0', load_order: 'SERVICE_VM'},
        ]}

        const saving = store.save('/work/')
        store.reset()
        populated.resolve({xml: '<acrn-config/>', json: {'acrn-config': {
            hv: {FEATURES: {RDT: {RDT_ENABLED: 'n'}}},
            vm: [{'@id': 0, name: 'VM0', load_order: 'SERVICE_VM'}],
        }}})
        const report = await saving

        expect(report.success).toBe(false)
        expect(report.steps.find(step => step.id === 'populateDefaults')).toMatchObject({
            status: 'failed',
            detail: WORKSPACE_CHANGED_MESSAGE,
        })
        expect(platform.fs.writeTextAtomic).not.toHaveBeenCalled()
        expect(engine.validate).not.toHaveBeenCalled()
        expect(store.doc).toBeNull()
        expect(store.saving).toBe(false)
    })
})

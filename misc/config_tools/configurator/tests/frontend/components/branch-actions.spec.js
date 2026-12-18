import {flushPromises, mount} from '@vue/test-utils'
import {afterEach, describe, expect, it, vi} from 'vitest'
import Footer from '../../../src/components/common/Footer.vue'
import Board from '../../../src/features/configuration/board/Board.vue'
import Config from '../../../src/features/configuration/Config.vue'
import ConfigForm from '../../../src/features/configuration/editor/ConfigForm.vue'
import CAT from '../../../src/features/configuration/editor/fields/CAT.vue'
import Console from '../../../src/features/configuration/editor/fields/Console.vue'
import GPU from '../../../src/features/configuration/editor/fields/GPU.vue'
import IVSHMEM from '../../../src/features/configuration/editor/fields/IVSHMEM_REGION.vue'
import Input from '../../../src/features/configuration/editor/fields/Input.vue'
import Network from '../../../src/features/configuration/editor/fields/Network.vue'
import VUART from '../../../src/features/configuration/editor/fields/VUART.vue'
import cpuAffinity from '../../../src/features/configuration/editor/fields/cpu_affinity.vue'
import NewScenario from '../../../src/features/configuration/scenario/NewScenario.vue'
import NewConfiguration from '../../../src/features/welcome/NewConfiguration.vue'
import Scenario from '../../../src/features/configuration/scenario/Scenario.vue'
import UseExisting from '../../../src/features/welcome/UseExisting.vue'

afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
})

describe('footer version rendering', () => {
    it('shows the injected package version', async () => {
        vi.stubGlobal('packageVersion', '9.9.9')
        const wrapper = mount(Footer)
        await wrapper.vm.$nextTick()
        expect(wrapper.text()).toContain('- Version 9.9.9')
    })
})

describe('Board display normalization', () => {
    it('moves the revision line after the BIOS heading and annotates headings', () => {
        const context = {
            board: {
                BIOS_INFO: 'BIOS Information\nVersion: 1\nRevision 2\nBuild Date: today',
                BASE_BOARD_INFO: 'Base Board Information\nManufacturer: Example'
            }
        }

        Board.methods.reformatBoardInfo.call(context)

        expect(context.board.BIOS_INFO.split('\n')).toEqual([
            'BIOS Information:',
            'Revision 2',
            'Version: 1',
            'Build Date: today'
        ])
        expect(context.board.BASE_BOARD_INFO.split('\n')[0]).toBe('Base Board Information:')
    })

    it('leaves BIOS text without a revision or heading colon intact', () => {
        const context = {
            board: {
                BIOS_INFO: 'BIOS Information:\nVersion: 1',
                BASE_BOARD_INFO: 'Base Board Information:\nManufacturer: Example'
            }
        }

        Board.methods.reformatBoardInfo.call(context)

        expect(context.board.BIOS_INFO).toBe('BIOS Information:\nVersion: 1')
        expect(context.board.BASE_BOARD_INFO).toBe('Base Board Information:\nManufacturer: Example')
    })

    it('handles an imported board with only a base-board heading', () => {
        const context = {
            board: {
                BIOS_INFO: 'BIOS Information\nNo revision here',
                BASE_BOARD_INFO: 'Base Board Information\nVendor: Example'
            }
        }

        Board.methods.reformatBoardInfo.call(context)

        expect(context.board.BIOS_INFO).toContain('BIOS Information:')
        expect(context.board.BASE_BOARD_INFO).toContain('Base Board Information:')
        expect(context.board.BIOS_INFO.indexOf('Revision')).toBe(-1)
    })
})

describe('Board picker flows', () => {
    it('remembers an empty picker result and accepts an empty current selection', async () => {
        const context = {
            imported: true,
            currentSelectedBoard: '',
            newFilePath: 'unset',
            openBoardFileSelectDialog: () => Promise.resolve('')
        }

        Board.methods.importBoardButton.call(context)
        await flushPromises()

        expect(context.newFilePath).toBe('')
    })

    it('does not ask to overwrite the board that is already selected', async () => {
        const context = {
            imported: true,
            currentSelectedBoard: '/work/same.board.xml',
            showBoardOverwrite: false,
            openBoardFileSelectDialog: () => Promise.resolve('/work/same.board.xml')
        }

        Board.methods.importBoardButton.call(context)
        await flushPromises()

        expect(context.showBoardOverwrite).toBe(false)
        expect(context.newFilePath).toBe('/work/same.board.xml')
    })

    it('asks to overwrite a different board', async () => {
        const context = {
            imported: true,
            currentSelectedBoard: '/work/old.board.xml',
            showBoardOverwrite: false,
            openBoardFileSelectDialog: () => Promise.resolve('/work/new.board.xml')
        }

        Board.methods.importBoardButton.call(context)
        await flushPromises()

        expect(context.showBoardOverwrite).toBe(true)
    })

    it('ignores imports and pickers while another import is running', async () => {
        const context = {importing: true}
        const openBoardFileSelectDialog = vi.fn()
        const importBoard = vi.fn()

        await Board.methods.importBoard.call(context, true)
        Board.methods.browseForFile.call({...context, openBoardFileSelectDialog})
        Board.methods.importBoardButton.call({...context, imported: false, importBoard})
        await flushPromises()

        expect(openBoardFileSelectDialog).not.toHaveBeenCalled()
        expect(importBoard).toHaveBeenCalledTimes(1)
    })

    it('returns when no board path is available', async () => {
        await expect(Board.methods.importBoard.call({
            importing: false, currentSelectedBoard: '', newFilePath: ''
        }, false)).resolves.toBeUndefined()
    })

    it('does not record a cancelled browse', async () => {
        const context = {
            importing: false,
            openBoardFileSelectDialog: () => Promise.resolve(null),
            workspaceStore: {addHistory: vi.fn()},
            getBoardHistory: vi.fn()
        }

        Board.methods.browseForFile.call(context)
        await flushPromises()

        expect(context.workspaceStore.addHistory).not.toHaveBeenCalled()
        expect(context.getBoardHistory).toHaveBeenCalled()
    })

    it('auto-loads the board when history writes fail', async () => {
        const importBoard = vi.fn(() => Promise.resolve())
        const getBoardHistory = vi.fn(() => Promise.resolve())
        const context = {
            getExistBoardPath: () => Promise.resolve('/work/board.xml'),
            workspaceStore: {addHistory: () => Promise.reject('damaged config')},
            getBoardHistory,
            importBoard
        }

        Board.mounted.call(context)
        await flushPromises()

        expect(getBoardHistory).toHaveBeenCalled()
        expect(importBoard).toHaveBeenCalled()
    })

    it('keeps a browsed board usable when history writes fail', async () => {
        const context = {
            importing: false,
            openBoardFileSelectDialog: () => Promise.resolve('/work/board.xml'),
            workspaceStore: {addHistory: () => Promise.reject('damaged config')},
            getBoardHistory: vi.fn(() => Promise.resolve()),
            currentSelectedBoard: ''
        }

        await Board.methods.browseForFile.call(context)

        expect(context.getBoardHistory).toHaveBeenCalled()
        expect(context.currentSelectedBoard).toBe('/work/board.xml')
    })

    it('joins the imported Board name against the working folder', async () => {
        const writeTextAtomic = vi.fn(() => Promise.resolve())
        const boardInfo = {name: 'new.board.xml', content: 'new board'}
        const scenarioJSONSchema = {type: 'object'}
        const context = {
            importing: false,
            currentSelectedBoard: '/external/old.board.xml',
            newFilePath: '',
            WorkingFolder: '/work',
            scenarioStore: {
                loadBoardFromFile: vi.fn(() => Promise.resolve({
                    scenarioJSONSchema,
                    boardInfo
                }))
            },
            $platform: {
                fs: {
                    join: (parent, child) => `${parent}/${child}`,
                    writeTextAtomic,
                    removeFile: vi.fn(() => Promise.resolve())
                }
            },
            workspaceStore: {addHistory: vi.fn(() => Promise.resolve())},
            getBoardHistory: vi.fn(() => Promise.resolve()),
            $emit: vi.fn()
        }

        await Board.methods.importBoard.call(context)

        expect(writeTextAtomic).toHaveBeenCalledWith('/work/new.board.xml', 'new board')
        expect(context.$emit).toHaveBeenCalledWith('boardUpdate', boardInfo, scenarioJSONSchema)
    })

    it('ignores backups that only contain .board.xml in the middle', async () => {
        const context = {
            WorkingFolder: '/work/',
            $platform: {fs: {list: () => Promise.resolve([
                {path: '/work/backup.board.xml.bak'},
                {path: '/work/real.board.xml'}
            ])}}
        }

        await expect(Board.methods.getExistBoardPath.call(context))
            .resolves.toBe('/work/real.board.xml')
    })

    it('reports a folder with no board file and accepts empty history', async () => {
        const context = {
            WorkingFolder: '/work/',
            $platform: {fs: {list: vi.fn(() => Promise.resolve([
                {path: '/work/scenario.xml'}
            ]))}},
            workspaceStore: {loadHistory: vi.fn(() => Promise.resolve([]))},
            currentSelectedBoard: 'unchanged'
        }

        await expect(Board.methods.getExistBoardPath.call(context)).resolves.toBe('')
        await Board.methods.getBoardHistory.call(context)
        expect(context.currentSelectedBoard).toBe('unchanged')
    })
})

describe('Config board summary and VM actions', () => {
    it('keeps empty manufacturer and product names when the board text lacks them', () => {
        const context = {
            board: {name: 'board.xml', content: 'ACRN Board Information\n'},
            currentBoardFile: '',
            currentBoardManu: '',
            CurrentBoardProd: ''
        }

        Config.methods.updateCurrentBoardInfo.call(context)

        expect(context.currentBoardFile).toBe('Current file: board.xml')
        expect(context.currentBoardManu).toBe('')
        expect(context.CurrentBoardProd).toBe('')
    })

    it('accepts an already-imported Scenario object without reloading it', async () => {
        const doc = {hv: {}, vm: []}
        const importScenario = vi.fn()
        const context = {
            scenarioStore: {doc, importScenario},
            showFlag: true
        }

        await Config.methods.scenarioUpdate.call(context, doc)

        expect(importScenario).not.toHaveBeenCalled()
        expect(context.showFlag).toBe(false)
    })

    it('switches tabs and adds VMs without a mounted form', async () => {
        const setActiveVm = vi.fn(() => Promise.resolve())
        const addVm = vi.fn(() => Promise.resolve(3))
        const validateCurrent = vi.fn(() => Promise.resolve(null))
        const context = {
            $refs: {},
            scenarioStore: {setActiveVm, addVm, validateCurrent}
        }

        await Config.methods.switchTab.call(context, 2)
        expect(setActiveVm).toHaveBeenCalledWith(2)
        await Config.methods.addVM.call(context, 'POST_LAUNCHED_VM')
        expect(addVm).toHaveBeenCalledWith('POST_LAUNCHED_VM')
        expect(validateCurrent).toHaveBeenCalled()
    })

    it('ignores deletion when no VM is active or the confirmation is declined', async () => {
        const removeVm = vi.fn()
        await Config.methods.deleteVM.call({
            scenarioStore: {activeVm: null, removeVm}
        })
        await Config.methods.deleteVM.call({
            scenarioStore: {activeVm: {name: 'VM1', load_order: 'POST_LAUNCHED_VM'}, removeVm},
            $platform: {dialog: {confirm: () => Promise.resolve(false)}}
        })
        expect(removeVm).not.toHaveBeenCalled()
    })

    it('renames the VM that the form edits, identified by its ID', () => {
        const renameVm = vi.fn()
        Config.methods.vmNameChange.call({scenarioStore: {renameVm}}, 'VM1x', 'VM1', 2)
        expect(renameVm).toHaveBeenCalledWith('VM1', 'VM1x', 2)
    })

    it('ignores CPU affinity updates for a VM that no longer exists', () => {
        const updateActiveForm = vi.fn()
        Config.methods.updateCpuAffinity.call({
            scenario: {vm: []},
            scenarioStore: {updateActiveForm}
        }, 3)
        expect(updateActiveForm).not.toHaveBeenCalled()
    })

    it('accepts unique VM names and ignores a second save while saving', async () => {
        expect(Config.methods.confirmVmName.call({
            scenario: {vm: [{name: 'VM1'}, {name: 'VM2'}]}
        })).toBe(false)
        expect(Config.methods.confirmVmName.call({
            scenario: {vm: [{name: 'VM1'}, {name: '   '}]}
        })).toContain('non-empty name')
        expect(Config.methods.confirmVmName.call({
            scenario: {vm: [{name: 'VM1'}, {name: ' VM1 '}]}
        })).toContain('Multiple VMs have the same name')
        await expect(Config.methods.saveScenario.call({
            saving: true, totalMsg: 'in progress'
        })).resolves.toBe('in progress')
    })
})

describe('ConfigForm model change branches', () => {
    it('ignores model changes without IDs and records a changed VM name', () => {
        const emit = vi.fn()
        const context = {
            $emit: emit,
            vmNameCache: 'OLD'
        }

        ConfigForm.methods.dataChange.call(context, {newValue: {}, oldValue: {}})
        expect(emit).toHaveBeenCalledWith('scenarioConfigFormDataUpdate', -1, {})

        emit.mockClear()
        const vm = {'@id': 1, name: 'NEW', vm_type: 'RTVM'}
        ConfigForm.methods.dataChange.call(context, {
            newValue: vm, oldValue: {'@id': 1, name: 'OLD', vm_type: 'RTVM'}
        })
        expect(emit).toHaveBeenCalledWith('vmNameChange', 'NEW', 'OLD', 1)
        expect(emit).not.toHaveBeenCalledWith('updateCpuAffinity', expect.anything())
        expect(context.vmNameCache).toBe('NEW')
        expect(emit).toHaveBeenLastCalledWith('scenarioConfigFormDataUpdate', 1, vm)
    })

    it('records the name when the active VM identity changes and for the hypervisor', () => {
        const emit = vi.fn()
        const context = {$emit: emit, vmNameCache: 'OLD'}

        ConfigForm.methods.dataChange.call(context, {
            newValue: {'@id': 2, name: 'SECOND'}, oldValue: {'@id': 1, name: 'FIRST'}
        })
        expect(context.vmNameCache).toBe('SECOND')
        expect(emit).not.toHaveBeenCalledWith(
            'scenarioConfigFormDataUpdate', expect.anything(), expect.anything())

        ConfigForm.methods.dataChange.call(context, {
            newValue: {}, oldValue: {'@id': 1, name: 'FIRST'}
        })
        expect(context.vmNameCache).toBe('SECOND')
    })
})

describe('CAT guard branches', () => {
    it('keeps the first instruction location per cache level', () => {
        const context = {InstructionLocation: {}}
        expect(CAT.methods.showInstruction.call(context, 3, 0)).toBe(true)
        expect(CAT.methods.showInstruction.call(context, 3, 1)).toBe(false)
        expect(CAT.methods.showInstruction.call(context, 4, 2)).toBe(true)
    })

    it('creates missing CAT feature containers and leaves disabled switches alone', () => {
        const store = {
            updateCatInfo: vi.fn(),
            getCatView: vi.fn(() => ({errorMsg: null, regions: [], summary: {}}))
        }
        const context = {
            rootFormData: {FEATURES: {}},
            scenarioStore: store,
            updateCatInfo: vi.fn()
        }

        expect(CAT.methods.formDataProxy.call(context, 'RDT_ENABLED')).toBe('n')
        expect(context.rootFormData.FEATURES.RDT.RDT_ENABLED).toBe('n')
        expect(CAT.methods.formDataProxy.call(context, 'VCAT_ENABLED', 'n', true)).toBe('n')
        expect(CAT.methods.formDataProxy.call(context, 'RDT_ENABLED', 'y', true)).toBe('y')
        expect(CAT.methods.formDataProxy.call(context, 'CDP_ENABLED', 'n', true)).toBe('n')
    })

    it('falls back to an empty CAT view and skips empty cache defaults', () => {
        vi.stubGlobal('alert', vi.fn())
        const context = {
            scenarioStore: {
                correctCatSwitches: vi.fn(),
                getCatView: vi.fn(() => null),
                setClosMask: vi.fn()
            },
            formDataProxy: vi.fn(() => 'n'),
            InstructionLocation: {}
        }
        CAT.methods.updateCatInfo.call(context)
        expect(context.CAT_INFO).toEqual({
            errorMsg: null, regions: [], summary: {},
            switches: {RDT_ENABLED: 'n', CDP_ENABLED: 'n', VCAT_ENABLED: 'n'}
        })

        CAT.methods.setDefaultClosMask.call(context, {
            data: {RTCore: [], Standard: []},
            capacity_mask_length: 8
        })
        expect(context.scenarioStore.setClosMask).not.toHaveBeenCalled()

        CAT.methods.setDefaultClosMask.call(context, {
            data: {RTCore: [{VM: 'VM1'}, {VM: 'VM2'}], Standard: []},
            capacity_mask_length: 2
        })
        expect(context.scenarioStore.setClosMask).not.toHaveBeenCalled()
        expect(alert).toHaveBeenCalled()
    })

    it('keeps a VM that uses virtual CAT off the real-time chunks in the CAT defaults', () => {
        const setClosMask = vi.fn()
        const region = {
            data: {
                RTCore: [{VM: 'RT', VCPU: 0}],
                Standard: [{VM: 'STD', VCPU: 0}],
                VCAT: [{VM: 'VCAT', VCPU: 0}]
            },
            capacity_mask_length: 8
        }

        CAT.methods.setDefaultClosMask.call({setClosMask}, region)

        expect(setClosMask.mock.calls).toEqual([
            [region, region.data.RTCore[0], '0x80'],
            [region, region.data.Standard[0], '0x7f'],
            [region, region.data.VCAT[0], '0x7f']
        ])
    })
})

describe('widget add and remove guards', () => {
    const cases = [
        [Console, 'addVirtioConsole', {use_type: 'Virtio console'}],
        [Input, 'addVirtioInput', {backend_device_file: ''}],
        [Network, 'addVirtioNetwork', {interface_name: ''}],
        [GPU, 'addVirtioGPU', {display_type: ''}],
        [IVSHMEM, 'addIVSHMEM_VMO', {NAME: ''}],
        [VUART, 'addVUARTConnection', {name: 'Connection_0'}]
    ]

    for (const [widget, method, expected] of cases) {
        it(`${widget.name}.${method} initializes a missing list`, () => {
            const context = {defaultVal: null}
            if (widget === GPU || widget === VUART) context.defaultVal = undefined
            if (widget === Network) context.NetworkFrameworkDefault = 'virtio'
            widget.methods[method].call(context, 0)
            expect(Array.isArray(context.defaultVal)).toBe(true)
            expect(context.defaultVal.length).toBeGreaterThan(0)
            expect(context.defaultVal[0]).toMatchObject(expected)
        })
    }

    it('keeps the last GPU display and clamps IVSHMEM shared VMs', () => {
        const displays = [{monitor_id: 0}]
        GPU.methods.removeDisplay.call({}, displays, 0)
        expect(displays).toHaveLength(1)

        const vms = [{VM_NAME: ''}, {VM_NAME: ''}]
        IVSHMEM.methods.removeSharedVM.call({}, vms, 0)
        expect(vms).toHaveLength(2)
    })

    it('resets vUART fields only when the endpoint type changes', () => {
        const obj = {vbdf: '00:08.0', io_port: '0x2F8'}
        const context = {selected: {0: {0: {oldValue: 'legacy'}}}}
        VUART.methods.selectChange.call(context, 0, 'legacy', obj, 0)
        expect(obj.vbdf).toBe('00:08.0')
        VUART.methods.selectChange.call(context, 0, 'pci', obj, 0)
        expect(obj.vbdf).toBe('')
    })

    it('initializes missing CPU affinity containers and keeps the last vCPU', () => {
        const addPCPU = vi.fn()
        const empty = {defaultVal: null, addPCPU}
        cpuAffinity.mounted.call(empty)
        expect(empty.defaultVal).toEqual({pcpu: []})

        const missing = {defaultVal: {}, addPCPU}
        cpuAffinity.mounted.call(missing)
        expect(missing.defaultVal.pcpu).toEqual([])
        expect(addPCPU).toHaveBeenCalledWith(-1)

        const last = {defaultVal: {pcpu: [{pcpu_id: 0}]}}
        cpuAffinity.methods.removePCPU.call(last, 0)
        expect(last.defaultVal.pcpu).toHaveLength(1)
    })
})

describe('scenario template branches', () => {
    it('builds partitioned, hybrid, and rejects unknown templates', () => {
        const alert = vi.fn()
        vi.stubGlobal('alert', alert)
        const emitted = []
        const context = {
            scenarioTemplate: 'partitioned',
            preLaunch: 2,
            mainVM: 1,
            postLaunch: 1,
            $emit: (...args) => emitted.push(args)
        }
        NewScenario.methods.createNewScenario.call(context)
        expect(emitted[0][0]).toBe('update:showModal')
        expect(emitted[1][0]).toBe('newScenario')

        context.scenarioTemplate = 'hybrid'
        NewScenario.methods.createNewScenario.call(context)
        expect(emitted[3][1].vm.filter(vm => vm.load_order === 'PRE_LAUNCHED_VM')).toHaveLength(2)

        context.scenarioTemplate = 'unknown'
        const newScenarioCount = emitted.filter(args => args[0] === 'newScenario').length
        NewScenario.methods.createNewScenario.call(context)
        expect(emitted.filter(args => args[0] === 'newScenario')).toHaveLength(newScenarioCount)
        expect(alert).toHaveBeenCalled()
    })

    it('selects a Scenario when loading without an explicit auto flag', () => {
        const loadScenario = vi.fn()
        const context = {
            scenario: {},
            clickedButton: '',
            showOverwriteMessage: false,
            loadScenario
        }
        Scenario.methods.checkAndLoadScenario.call(context)
        expect(context.clickedButton).toBe('loadScenario')
        expect(loadScenario).toHaveBeenCalledWith(false)

        const existing = {
            scenario: {hv: {}, vm: []},
            clickedButton: '',
            showOverwriteMessage: false,
            loadScenario
        }
        Scenario.methods.checkAndLoadScenario.call(existing)
        expect(existing.showOverwriteMessage).toBe(true)
        expect(loadScenario).toHaveBeenCalledTimes(1)
    })

    it('routes overwrite actions by the originally clicked button', () => {
        const context = {
            clickedButton: 'createScenario',
            showCreateScenario: false,
            loadScenario: vi.fn()
        }
        Scenario.methods.overWriteScenario.call(context)
        expect(context.showCreateScenario).toBe(true)
        expect(context.loadScenario).not.toHaveBeenCalled()

        context.clickedButton = 'loadScenario'
        Scenario.methods.overWriteScenario.call(context, true)
        expect(context.loadScenario).toHaveBeenCalledWith(true)

        context.clickedButton = 'other'
        context.showCreateScenario = false
        Scenario.methods.overWriteScenario.call(context)
        expect(context.showCreateScenario).toBe(false)
    })

    it('finds the last Scenario file and ignores unrelated files', async () => {
        const context = {
            WorkingFolder: '/work/',
            $platform: {fs: {list: () => Promise.resolve([
                {path: '/work/old/scenario.xml'},
                {path: '/work/nuc11tnbi5.board.xml'}
            ])}}
        }
        await expect(Scenario.methods.getExistScenarioPath.call(context))
            .resolves.toBe('/work/old/scenario.xml')

        context.$platform.fs.list = () => Promise.resolve([{path: '/work/board.xml'}])
        await expect(Scenario.methods.getExistScenarioPath.call(context)).resolves.toBe('')
    })

    it('loads existing Scenario history only when it is not empty', async () => {
        const context = {
            workspaceStore: {loadHistory: vi.fn(() => Promise.resolve([]))},
            currentSelectedScenario: 'kept'
        }
        await Scenario.methods.getScenarioHistory.call(context)
        expect(context.currentSelectedScenario).toBe('kept')

        context.workspaceStore.loadHistory = vi.fn(() => Promise.resolve(['/work/scenario.xml']))
        await Scenario.methods.getScenarioHistory.call(context)
        expect(context.currentSelectedScenario).toBe('/work/scenario.xml')
    })

    it('does not add cancelled browse selections to history', async () => {
        const context = {
            $platform: {dialog: {open: () => Promise.resolve(null)}},
            workspaceStore: {addHistory: vi.fn(() => Promise.resolve())},
            getScenarioHistory: vi.fn()
        }
        Scenario.methods.openScenarioFileSelectDialog.call(context)
        await flushPromises()
        expect(context.workspaceStore.addHistory).not.toHaveBeenCalled()

        context.$platform.dialog.open = () => Promise.resolve('/external/scenario.xml')
        Scenario.methods.openScenarioFileSelectDialog.call(context)
        await flushPromises()
        expect(context.workspaceStore.addHistory).toHaveBeenCalledWith(
            'Scenario', '/external/scenario.xml')
        expect(context.getScenarioHistory).toHaveBeenCalled()
    })

    it('auto-loads the Scenario when history writes fail', async () => {
        const loadScenario = vi.fn()
        const context = {
            scenario: {},
            getExistScenarioPath: () => Promise.resolve('/work/scenario.xml'),
            workspaceStore: {
                addHistory: () => Promise.reject('damaged config'),
                loadHistory: vi.fn(() => Promise.resolve([]))
            },
            getScenarioHistory: vi.fn(() => Promise.resolve()),
            loadScenario
        }

        Scenario.mounted.call(context)
        await flushPromises()

        expect(context.getScenarioHistory).toHaveBeenCalled()
        expect(loadScenario).toHaveBeenCalledWith(true)
    })

    it('keeps a browsed Scenario usable when history writes fail', async () => {
        const context = {
            $platform: {dialog: {open: () => Promise.resolve('/external/scenario.xml')}},
            workspaceStore: {addHistory: () => Promise.reject('damaged config')},
            getScenarioHistory: vi.fn(() => Promise.resolve()),
            currentSelectedScenario: ''
        }

        await Scenario.methods.openScenarioFileSelectDialog.call(context)

        expect(context.getScenarioHistory).toHaveBeenCalled()
        expect(context.currentSelectedScenario).toBe('/external/scenario.xml')
    })

    it('skips auto-loading when no Scenario exists in the folder or one is already open', async () => {
        const loadScenario = vi.fn()
        const mounted = Scenario.mounted
        const base = {
            scenario: {},
            getExistScenarioPath: () => Promise.resolve(''),
            workspaceStore: {addHistory: vi.fn(), loadHistory: vi.fn(() => Promise.resolve([]))},
            getScenarioHistory: vi.fn(() => Promise.resolve()),
            loadScenario
        }
        mounted.call(base)
        await flushPromises()
        expect(loadScenario).not.toHaveBeenCalled()

        const open = {
            scenario: {hv: {}, vm: [{'@id': 0}]},
            getExistScenarioPath: () => Promise.resolve('/work/scenario.xml'),
            workspaceStore: {
                addHistory: () => Promise.resolve(),
                loadHistory: () => Promise.resolve([])
            },
            getScenarioHistory: vi.fn(() => Promise.resolve()),
            loadScenario
        }
        mounted.call(open)
        await flushPromises()
        expect(loadScenario).not.toHaveBeenCalled()
    })
})

describe('welcome folder branches', () => {
    it('skips unrelated files and accepts a new empty folder', async () => {
        const removeFile = vi.fn(() => Promise.resolve())
        const context = {
            workspaceStore: {pathSeparator: '/'},
            $platform: {fs: {removeFile}}
        }
        await NewConfiguration.methods.cleanOldFiles.call(context, [
            {path: '/work/notes.txt'}, {path: '/work/scenario.xml'}
        ])
        expect(removeFile).toHaveBeenCalledTimes(1)
        expect(removeFile).toHaveBeenCalledWith('/work/scenario.xml')

        const nextPage = vi.fn()
        const empty = {
            WorkingFolder: '/work/',
            defaultWorkingFolder: '/default/',
            workspaceStore: {
                homeDir: '/home/user',
                pathSeparator: '/',
                addHistory: () => Promise.resolve()
            },
            $platform: {
                fs: {
                    list: () => Promise.resolve([]),
                    approveWorkingFolder: (path) => Promise.resolve(path)
                }
            },
            nextPage
        }
        await NewConfiguration.methods.usingWorkingFolder.call(empty)
        expect(nextPage).toHaveBeenCalledWith('/work/')
    })

    it('cleans Windows folders whose paths use forward slashes', async () => {
        const removeFile = vi.fn(() => Promise.resolve())
        const context = {
            workspaceStore: {pathSeparator: '\\'},
            $platform: {fs: {removeFile}}
        }

        await NewConfiguration.methods.cleanOldFiles.call(context, [
            {path: 'C:/work/scenario.xml'},
            {path: 'C:/work/notes.txt'}
        ])

        expect(removeFile).toHaveBeenCalledTimes(1)
        expect(removeFile).toHaveBeenCalledWith('C:/work/scenario.xml')
    })

    it('ignores a cancelled folder picker', async () => {
        const context = {
            WorkingFolder: 'unchanged',
            workspaceStore: {pathSeparator: '/'},
            $platform: {dialog: {open: () => Promise.resolve(null)}}
        }
        NewConfiguration.methods.openFolder.call(context)
        await flushPromises()
        expect(context.WorkingFolder).toBe('unchanged')
    })

    it('keeps an empty working-folder history and ignores cancelled picks', async () => {
        const context = {
            historyWorkingFolder: [],
            currentSelected: 'kept',
            workspaceStore: {
                loadHistory: vi.fn(() => Promise.resolve([])),
                addHistory: vi.fn(),
                pathSeparator: '/'
            },
            getHistory: vi.fn()
        }
        UseExisting.methods.getHistory.call(context)
        await flushPromises()
        expect(context.currentSelected).toBe('kept')

        context.$platform = {dialog: {open: () => Promise.resolve(null)}}
        UseExisting.methods.openFolder.call(context)
        await flushPromises()
        expect(context.workspaceStore.addHistory).not.toHaveBeenCalled()
        expect(context.getHistory).toHaveBeenCalled()
    })

    it('keeps an existing folder selectable when history writes fail', async () => {
        const context = {
            currentSelected: '',
            workspaceStore: {
                pathSeparator: '/',
                addHistory: vi.fn(() => Promise.reject('damaged config'))
            },
            $platform: {dialog: {open: () => Promise.resolve('/work')}},
            getHistory: vi.fn(() => Promise.resolve())
        }

        await UseExisting.methods.openFolder.call(context)

        expect(context.getHistory).toHaveBeenCalled()
        expect(context.currentSelected).toBe('/work/')
    })
})

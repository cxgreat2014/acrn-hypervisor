// SPDX-License-Identifier: BSD-3-Clause

import { defineStore } from 'pinia'
import { convertScenarioToXML, newVM } from '../domain/scenario'
import { runSavePipeline, STALE_SAVE_MESSAGE } from '../domain/artifacts/pipeline'
import type { SaveReport } from '../domain/artifacts/pipeline'
import { correctSwitches, deriveCatView } from '../domain/cat/derive'
import type {
  CatRegionView,
  CatSchema,
  CatView,
  Policy,
  ScenarioDocument,
} from '../domain/cat/model'
import { buildCacheRegion, setClosMask as updateClosMask } from '../domain/cat/toScenario'
import { renameVm as renameVmReferences } from '../domain/references/rename'
import { assignVmUids, removeVmReferencesByUid, syncVmReferences } from '../domain/references/uid'
import {
  deriveActivePciSchema,
  deriveLoadedPciSchema,
  selectFormSchema,
  usedPciDevices,
} from '../domain/schema/derive'
import type { BoardInfo, LoadBoardResult, ScenarioDoc } from '../engine/types'
import type { ValidationScenario } from '../domain/validation/types'
import { useValidationStore } from './validation'

export type VmId = number
export type FormSchemas = Record<string, any>
export type VmsByLoadOrder = Record<
  'PRE_LAUNCHED_VM' | 'SERVICE_VM' | 'POST_LAUNCHED_VM',
  ScenarioDoc[]
>

/** Structural comparison that ignores runtime uid fields. */
function sameDocumentValue(a: any, b: any): boolean {
  if (a === b) {
    return true
  }
  if (typeof a !== typeof b || a === null || b === null) {
    return false
  }
  if (Array.isArray(a)) {
    return (
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((value, index) => sameDocumentValue(value, b[index]))
    )
  }
  if (typeof a === 'object') {
    const keys = Object.keys(a).filter((key) => key !== 'uid' && key !== 'VM_UID')
    const otherKeys = Object.keys(b).filter((key) => key !== 'uid' && key !== 'VM_UID')
    return (
      keys.length === otherKeys.length && keys.every((key) => sameDocumentValue(a[key], b[key]))
    )
  }
  return false
}

/**
 * VueForm goes on editing the object it emitted. The document keeps its own
 * copy, so that the next emission is compared with the previous state and
 * not with itself.
 */
function ownCopy(data: ScenarioDoc): ScenarioDoc {
  return JSON.parse(JSON.stringify(data))
}

/** Placeholder id for a VM that `addVm` is about to create. */
export const NEW_VM_ID: VmId = -2

export const WORKSPACE_CHANGED_MESSAGE =
  'The workspace changed while the Scenario was being saved. Nothing was written.'

/** Quiet period after an edit before the Scenario is validated again. */
export const REVALIDATION_DELAY_MS = 300

// The pending revalidation is a timer handle, not document state, so it is
// kept outside the (serializable) store state.
let revalidationTimer: ReturnType<typeof setTimeout> | null = null

function cancelRevalidation(): void {
  if (revalidationTimer !== null) {
    clearTimeout(revalidationTimer)
    revalidationTimer = null
  }
}

function emptyVmGroups(): VmsByLoadOrder {
  return {
    PRE_LAUNCHED_VM: [],
    SERVICE_VM: [],
    POST_LAUNCHED_VM: [],
  }
}

export const useScenarioStore = defineStore('scenario', {
  state: () => ({
    board: null as BoardInfo | null,
    schemas: null as FormSchemas | null,
    doc: null as ScenarioDoc | null,
    activeVmId: -1 as VmId,
    dirty: false,
    // Incremented by every document change; drops outdated validations.
    revision: 0,
    // Incremented when a Board/Scenario file load starts, on reset and when
    // the importing component unmounts. A load whose token is no longer
    // current was superseded and drops its result. Edits do not touch it.
    loadToken: 0,
    // Incremented only by real user edits; used to detect a stale save.
    userEditRevision: 0,
    // Real edits made while the save pipeline owned the document. The
    // editor is inert during a save; this is the store-level safety net.
    editsDuringSave: 0,
    // True while the save pipeline owns the document.
    saving: false,
    // Board/Scenario file loads waiting for the engine worker.
    pendingLoads: 0,
    // Stable, non-serialized identity for the next newly created VM.
    nextVmUid: 1,
    // The last non-empty name of each VM by uid; see syncVmReferences.
    vmLastNames: {} as Record<number, string>,
  }),
  getters: {
    activeVm(state): ScenarioDoc | null {
      return state.doc?.vm?.find((vm: ScenarioDoc) => vm['@id'] === state.activeVmId) ?? null
    },
    activeSchema(state): FormSchemas | null {
      if (!state.schemas) {
        return null
      }
      return selectFormSchema(state.schemas, state.activeVmId, state.doc?.vm || []) ?? null
    },
    activeFormData(state): ScenarioDoc {
      if (!state.doc?.hv || !Array.isArray(state.doc.vm)) {
        return {}
      }
      if (state.activeVmId === -1) {
        return state.doc.hv
      }
      return state.doc.vm.find((vm: ScenarioDoc) => vm['@id'] === state.activeVmId) || {}
    },
    vmsByLoadOrder(state): VmsByLoadOrder {
      const groups = emptyVmGroups()
      state.doc?.vm?.forEach((vm: ScenarioDoc) => {
        if (vm.load_order in groups) {
          groups[vm.load_order as keyof VmsByLoadOrder].push(vm)
        }
      })
      return groups
    },
    vmNames(state): string[] {
      return state.doc?.vm?.map((vm: ScenarioDoc) => vm.name) || []
    },
  },
  actions: {
    /** Supersede pending file loads and validations. */
    invalidate(): number {
      this.loadToken++
      return ++this.revision
    },
    reset(): void {
      cancelRevalidation()
      this.board = null
      this.schemas = null
      this.doc = null
      this.activeVmId = -1
      this.dirty = false
      this.userEditRevision = 0
      this.nextVmUid = 1
      this.vmLastNames = {}
      this.loadToken++
      this.revision++
    },
    /** Record a real user edit of the document. */
    recordEdit(): void {
      this.dirty = true
      if (this.saving) {
        this.editsDuringSave++
      } else {
        this.userEditRevision++
      }
      this.revision++
      // The errors on screen describe the document before this edit.
      this.scheduleRevalidation()
    },
    correctCatSwitches(): void {
      if (!this.doc?.hv) {
        return
      }
      // The document is schema-driven JSON (ScenarioDoc). The CAT domain
      // declares the subset it reads and tolerates a missing `vm` list.
      const { corrections } = correctSwitches(this.doc as ScenarioDocument)
      if (!this.doc.hv.FEATURES) {
        this.doc.hv.FEATURES = {}
      }
      if (!this.doc.hv.FEATURES.RDT) {
        this.doc.hv.FEATURES.RDT = {}
      }
      Object.assign(this.doc.hv.FEATURES.RDT, corrections)
    },
    getCatView(): CatView | null {
      if (!this.doc?.hv || !this.board || !this.schemas) {
        return null
      }
      if (this.board.CAT_INFO.length !== 0) {
        this.correctCatSwitches()
      }
      // As in correctCatSwitches: the CAT domain types the subset of the
      // schema-driven document and of the Board form schemas it reads.
      return deriveCatView({
        doc: this.doc as ScenarioDocument,
        board: this.board,
        schema: this.schemas as CatSchema,
      })
    },
    setClosMask(region: CatRegionView, policy: Policy, closMask: string): void {
      if (!this.doc?.hv) {
        return
      }
      const allocation = this.doc.hv.CACHE_REGION?.CACHE_ALLOCATION?.find(
        (candidate: ScenarioDoc) =>
          candidate.CACHE_ID === region.id && candidate.CACHE_LEVEL === region.level
      )
      const existing = allocation?.POLICY?.find(
        (candidate: ScenarioDoc) =>
          candidate.VM === policy.VM &&
          candidate.VCPU === policy.VCPU &&
          candidate.TYPE === policy.TYPE
      )
      if (existing && existing.CLOS_MASK === closMask) {
        return
      }
      this.doc.hv.CACHE_REGION = updateClosMask(this.doc.hv.CACHE_REGION, {
        cacheId: region.id,
        cacheLevel: region.level,
        vm: policy.VM,
        vcpu: policy.VCPU,
        type: policy.TYPE,
        closMask,
      })
      syncVmReferences(this.doc)
      this.recordEdit()
    },
    loadBoard(board: BoardInfo, schemas: FormSchemas): void {
      this.board = board
      this.schemas = schemas
      this.activeVmId = -1
      this.revision++
    },
    load(doc: ScenarioDoc): void {
      // A structurally valid Scenario may omit <vm> entirely.
      if (doc && !Array.isArray(doc.vm)) {
        doc.vm = []
      }
      this.nextVmUid = assignVmUids(doc)
      this.vmLastNames = {}
      syncVmReferences(doc, undefined, this.vmLastNames)
      this.doc = doc
      this.activeVmId = -1
      this.dirty = false
      this.userEditRevision = 0
      this.revision++
      // Errors of the previous document must not appear on this one's tabs.
      cancelRevalidation()
      useValidationStore().clear()
    },
    /**
     * Load and parse a Board file. Returns null only when the load was
     * superseded (another load, a reset, the importing component unmounted
     * or a different file selected); edits made meanwhile do not cancel it.
     */
    async loadBoardFromFile(
      path: string,
      isSelected: () => boolean = () => true
    ): Promise<LoadBoardResult | null> {
      const token = ++this.loadToken
      const superseded = () => token !== this.loadToken || !isSelected()
      this.pendingLoads++
      try {
        const xml = await this.$platform.fs.readText(path)
        if (superseded()) {
          return null
        }
        const structuralErrors = await this.$engine.validateBoardStructure({ xml })
        if (structuralErrors !== '') {
          throw new Error('The file has broken structure.')
        }
        const result = await this.$engine.loadBoard({ xml, path })
        if (superseded()) {
          return null
        }
        return result
      } catch (error) {
        if (superseded()) {
          return null
        }
        throw error
      } finally {
        this.pendingLoads--
      }
    },
    /** Load a Scenario file; null has the same meaning as for Boards. */
    async loadFromFile(
      path: string,
      isSelected: () => boolean = () => true
    ): Promise<ScenarioDoc | null> {
      const token = ++this.loadToken
      const superseded = () => token !== this.loadToken || !isSelected()
      this.pendingLoads++
      try {
        const xml = await this.$platform.fs.readText(path)
        if (superseded()) {
          return null
        }
        const structuralErrors = await this.$engine.validateScenarioStructure({ xml })
        if (structuralErrors !== '') {
          throw new Error(
            'The loaded file does not look like a valid ACRN scenario XML.\n\n' +
              'If that file is used with ACRN 2.x, try upgrading it following the instructions at https://projectacrn.github.io/latest/tutorials/upgrading_configuration.html.\n'
          )
        }
        if (superseded()) {
          return null
        }
        const result = await this.$engine.loadScenario({ xml })
        if (superseded()) {
          return null
        }
        // load() increments `revision`, which drops validations of the
        // previous document.
        this.load(result)
      } catch (error) {
        if (superseded()) {
          return null
        }
        throw error
      } finally {
        this.pendingLoads--
      }
      await this.validateCurrent()
      return this.doc
    },
    async importScenario(doc: ScenarioDoc): Promise<void> {
      this.load(doc)
      await this.validateCurrent()
    },
    /**
     * Refresh the PCI devices a Pre-launched VM may still claim. Returns
     * false when the Board or document changed while the engine worked; the
     * outdated device list is then discarded.
     */
    async updateLoadSchema(requestedVmId?: VmId): Promise<boolean> {
      // Pinia types `this` through `ThisType`, which TypeScript does not
      // apply to parameter initializers, so the default is resolved here.
      const vmId = requestedVmId ?? this.activeVmId
      if (vmId === -1 || !this.doc || !this.board || !this.schemas) {
        return true
      }
      const board = this.board
      const doc = this.doc
      const current = await this.$engine.deriveSchema({
        boardXml: board.content,
        used: usedPciDevices(doc.vm),
      })
      if (board !== this.board || doc !== this.doc) {
        return false
      }
      this.schemas = deriveLoadedPciSchema(this.schemas, current)
      return true
    },
    updateActivePciSchema(): void {
      if (!this.schemas || !this.activeVm || this.activeVm.load_order !== 'PRE_LAUNCHED_VM') {
        return
      }
      const selectedDevices = this.activeVm.pci_devs?.pci_dev || []
      this.schemas = deriveActivePciSchema(this.schemas, selectedDevices)
    },
    async setActiveVm(vmId: VmId): Promise<void> {
      // Derive the schema first so the tab and its PCI choices change in the
      // same update, as they did when the engine answered synchronously.
      if (!(await this.updateLoadSchema(vmId))) {
        return
      }
      this.activeVmId = vmId
      this.updateActivePciSchema()
    },
    updateActiveForm(vmId: VmId, data: ScenarioDoc): void {
      if (!this.doc) {
        return
      }
      if (vmId === -1) {
        if (sameDocumentValue(this.doc.hv, data)) {
          return
        }
        this.doc.hv = ownCopy(data)
        syncVmReferences(this.doc, undefined, this.vmLastNames)
      } else {
        const index = this.doc.vm.findIndex((vm: ScenarioDoc) => vm['@id'] === vmId)
        if (index === -1) {
          return
        }
        const existing = this.doc.vm[index]
        if (!Number.isInteger(existing.uid)) {
          existing.uid = this.nextVmUid++
        }
        // The form schema does not know about the runtime uid, so keep
        // the existing identity when the form returns a fresh object.
        const updated: ScenarioDoc = { ...ownCopy(data), uid: existing.uid }
        // VueForm emits its initial state after populateDefaults and
        // after every form refresh. Such a no-op must not count as a
        // user edit or mark the next save stale.
        if (sameDocumentValue(existing, updated)) {
          return
        }
        const oldName = existing.name
        this.doc.vm.splice(index, 1, updated)
        // References follow the uid, not the name. An empty name is a
        // transient edit state and never deletes or blanks them.
        syncVmReferences(this.doc, { name: oldName, uid: updated.uid }, this.vmLastNames)
        if (updated.vm_type !== 'RTVM') {
          updated.cpu_affinity?.pcpu?.forEach((pcpu: ScenarioDoc) => {
            pcpu.real_time_vcpu = 'n'
          })
        }
      }
      this.updateActivePciSchema()
      this.recordEdit()
    },
    update(vmId: VmId, data: ScenarioDoc): void {
      this.updateActiveForm(vmId, data)
    },
    renameVm(oldName: string, newName: string, vmId?: VmId): void {
      if (!this.doc) {
        return
      }
      let vm: ScenarioDoc | undefined
      if (
        Array.isArray(this.doc.vm) &&
        typeof vmId === 'number' &&
        Number.isInteger(vmId) &&
        vmId >= 0
      ) {
        // The form names the VM it edits. A name lookup is ambiguous while
        // the new name passes through another VM's name (VM2 -> VM1 -> VM1x)
        // and would rename that VM and move its references.
        vm = this.doc.vm.find((candidate: ScenarioDoc) => candidate['@id'] === vmId)
        if (!vm) {
          return
        }
      } else {
        vm =
          this.doc.vm?.find((candidate: ScenarioDoc) => candidate.name === newName) ??
          this.doc.vm?.find((candidate: ScenarioDoc) => candidate.name === oldName) ??
          (this.activeVmId >= 0
            ? this.doc.vm?.find((candidate: ScenarioDoc) => candidate['@id'] === this.activeVmId)
            : undefined)
      }
      let changed = false
      if (vm) {
        if (!Number.isInteger(vm.uid)) {
          vm.uid = this.nextVmUid++
        }
        changed = vm.name !== newName
        vm.name = newName
        syncVmReferences(this.doc, { name: oldName, uid: vm.uid }, this.vmLastNames)
      } else if (oldName && newName && oldName !== newName) {
        // Legacy documents that have no VM list/uid still get the old
        // name-based rewrite.
        renameVmReferences(this.doc, oldName, newName)
        changed = true
      }
      // ConfigForm can emit the same name again while refreshing a form.
      // That is not a user edit and must not make an in-flight save stale.
      if (!changed) {
        return
      }
      this.recordEdit()
    },
    async addVm(loadOrder: string): Promise<VmId> {
      if (!this.doc) {
        return -1
      }
      if (!Array.isArray(this.doc.vm)) {
        this.doc.vm = []
      }
      // A new VM owns no PCI devices, so the device list can be derived
      // before it exists. The VM then appears already selected, in one
      // update, as it did when the engine answered synchronously. Ids are
      // allocated afterwards, so overlapping additions stay unique.
      if (!(await this.updateLoadSchema(NEW_VM_ID))) {
        return -1
      }
      let maxVmId = -1
      let haveService = false
      this.doc.vm.forEach((vm: ScenarioDoc) => {
        const vmId = vm['@id']
        if (vm.name && /^VM(\d+)$/.test(vm.name)) {
          maxVmId = Math.max(maxVmId, Number.parseInt(vm.name.replace(/\D/g, ' '), 10))
        }
        if (vmId > maxVmId) {
          maxVmId = vmId
        }
        if (vm.load_order === 'SERVICE_VM') {
          haveService = true
        }
      })
      if (loadOrder === 'POST_LAUNCHED_VM' && !haveService) {
        maxVmId++
        this.doc.vm.push(newVM(maxVmId, 'SERVICE_VM', this.nextVmUid++))
      }
      maxVmId++
      this.doc.vm.push(newVM(maxVmId, loadOrder, this.nextVmUid++))
      this.dirty = true
      this.userEditRevision++
      this.revision++
      this.activeVmId = maxVmId
      this.updateActivePciSchema()
      return maxVmId
    },
    removeVm(requestedVmId?: VmId): string[] {
      // See updateLoadSchema for why the default is not a parameter default.
      const vmId = requestedVmId ?? this.activeVmId
      if (!this.doc) {
        return []
      }
      const selected = this.doc.vm.find((vm: ScenarioDoc) => vm['@id'] === vmId)
      if (!selected) {
        return []
      }
      const removed = this.doc.vm.filter(
        (vm: ScenarioDoc) =>
          vm['@id'] === vmId ||
          (selected.load_order === 'SERVICE_VM' && vm.load_order === 'POST_LAUNCHED_VM')
      )
      removed.forEach((vm: ScenarioDoc) => {
        removeVmReferencesByUid(this.doc!, vm.uid, vm.name)
      })
      const removedIds = new Set(removed.map((vm: ScenarioDoc) => vm['@id']))
      this.doc.vm = this.doc.vm.filter((vm: ScenarioDoc) => !removedIds.has(vm['@id']))
      this.activeVmId = -1
      this.dirty = true
      this.userEditRevision++
      this.revision++
      this.scheduleRevalidation()
      return removed.map((vm: ScenarioDoc) => vm.name)
    },
    async validateCurrent() {
      if (!this.doc || !this.board) {
        return null
      }
      const revision = ++this.revision
      const doc = this.doc
      const scenarioXml = convertScenarioToXML({
        'acrn-config': JSON.parse(JSON.stringify(doc)),
      })
      return useValidationStore().validate({
        boardXml: this.board.content,
        scenarioXml,
        doc: doc as ValidationScenario,
        isCurrent: () => revision === this.revision,
        onOutdated: () => this.scheduleRevalidation(),
        validateScenario: (boardXml, xml) => this.$engine.validate({ boardXml, scenarioXml: xml }),
      })
    },
    /**
     * Validate the current document once edits pause. Used after every
     * edit, and when a running validation was dropped because the document
     * changed under it; the errors on screen would otherwise stay those of
     * an older state.
     */
    scheduleRevalidation(): void {
      cancelRevalidation()
      revalidationTimer = setTimeout(() => {
        revalidationTimer = null
        if (this.saving) {
          // The save validates the document it writes; try again after it.
          this.scheduleRevalidation()
          return
        }
        this.validateCurrent().catch((error: unknown) => {
          console.warn(`The Scenario could not be validated again: ${error}`)
        })
      }, REVALIDATION_DELAY_MS)
    },
    async save(workingFolder: string, vmNameError: string | false = false): Promise<SaveReport> {
      if (!this.doc || !this.board) {
        throw new Error('No board or scenario has been loaded')
      }
      // The save validates the document it writes, so a validation still
      // waiting for edits to pause would only delay it.
      cancelRevalidation()
      const revision = ++this.revision
      const userEditRevision = this.userEditRevision
      const editsDuringSave = this.editsDuringSave
      const validation = useValidationStore()
      const editedDocument = this.doc
      let saveDocument: ScenarioDoc | null = null
      this.saving = true
      try {
        const report = await runSavePipeline(
          {
            scenario: this.doc,
            activeVmId: this.activeVmId,
            boardXml: this.board.content,
            workingFolder,
            vmNameError,
          },
          {
            scenarioToXml: (scenario) =>
              convertScenarioToXML({
                'acrn-config': JSON.parse(JSON.stringify(scenario)),
              }),
            populateDefaults: (xml) => this.$engine.populateDefaults({ xml }),
            getCacheRegion: () => buildCacheRegion(this.getCatView()),
            writeFile: (path, contents) => this.$platform.fs.writeTextAtomic(path, contents),
            validateScenario: (boardXml, scenarioXml) =>
              this.$engine.validate({ boardXml, scenarioXml }),
            generateConfigSummary: (boardXml, scenarioXml) =>
              this.$engine.generateConfigSummary({ boardXml, scenarioXml }),
            generateLaunchScript: (boardXml, scenarioXml) =>
              this.$engine.generateLaunchScript({ boardXml, scenarioXml }),
            listFiles: (path, recursive) => this.$platform.fs.list(path, recursive),
            removeFile: (path) => this.$platform.fs.removeFile(path),
            onVmIdsAssigned: (activeVmId) => {
              this.activeVmId = activeVmId
            },
            onScenarioPopulated: (scenario) => {
              // The engine answers asynchronously. If the workspace was reset
              // or another Scenario was loaded meanwhile, drop this save
              // before it can replace the new document or write any file.
              if (this.doc !== editedDocument) {
                throw new Error(WORKSPACE_CHANGED_MESSAGE)
              }
              // The XML sent to the engine predates an edit made since the
              // save started. Replacing the document would silently drop
              // that edit, so keep it and fail this save instead.
              if (this.editsDuringSave !== editsDuringSave) {
                throw new Error(STALE_SAVE_MESSAGE)
              }
              // The identities below are found again by VM name. With two
              // VMs of one name, or a VM without a name, that would hand the
              // references of one VM to another. This save is refused for
              // those names anyway, so keep the edited document as it is.
              if (vmNameError) {
                saveDocument = this.doc
                return
              }
              // populateDefaults returns a fresh document graph without
              // runtime uids. Keep the identity of VMs that survived the
              // round trip, then re-attach the reference sidecars. The check
              // above guarantees this is still the document being saved,
              // whose VM list the pipeline has already renumbered.
              const previousUidByName = new Map<string, number>(
                editedDocument.vm
                  .filter((vm: ScenarioDoc) => vm.name && Number.isInteger(vm.uid))
                  .map((vm: ScenarioDoc) => [vm.name, vm.uid])
              )
              const activeUid = editedDocument.vm.find(
                (vm: ScenarioDoc) => vm['@id'] === this.activeVmId
              )?.uid
              this.nextVmUid = assignVmUids(scenario, previousUidByName, this.nextVmUid)
              syncVmReferences(scenario, undefined, this.vmLastNames)
              this.doc = scenario
              if (Number.isInteger(activeUid)) {
                const active = scenario.vm.find((vm: ScenarioDoc) => vm.uid === activeUid)
                if (active) {
                  this.activeVmId = active['@id']
                }
              }
              saveDocument = this.doc
            },
            onValidated: (errors, scenario) => {
              // Form refreshes keep the populated document identity, but
              // a newly loaded workspace must not receive stale errors.
              if (saveDocument !== null && saveDocument === this.doc) {
                validation.apply(errors, scenario as ValidationScenario)
              }
            },
            isStale: () => userEditRevision !== this.userEditRevision,
          }
        )
        if (revision === this.revision) {
          this.dirty = !report.success
        }
        return report
      } finally {
        this.saving = false
      }
    },
  },
})

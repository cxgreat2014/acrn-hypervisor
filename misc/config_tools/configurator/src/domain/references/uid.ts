// SPDX-License-Identifier: BSD-3-Clause

import { VM_NAME_REFERENCES, parseReferencePath } from './graph'
import type { RefRule } from './graph'

type ScenarioDoc = Record<string, any>

/** Sidecar key written next to each VM name reference while editing. */
export const VM_UID_KEY = 'VM_UID'

function forEachReferenceEntry(
  doc: ScenarioDoc,
  rule: RefRule,
  callback: (entry: ScenarioDoc, nameKey: string) => void
): void {
  const segments = parseReferencePath(rule.path)
  const nameKey = segments[segments.length - 1].key

  const walk = (value: any, index: number): void => {
    if (index === segments.length - 1) {
      if (value !== null && typeof value === 'object') {
        callback(value, nameKey)
      }
      return
    }
    const segment = segments[index]
    const child = value?.[segment.key]
    if (segment.collection) {
      if (Array.isArray(child)) {
        child.forEach((entry) => walk(entry, index + 1))
      }
      return
    }
    if (child !== null && typeof child === 'object') {
      walk(child, index + 1)
    }
  }

  walk(doc, 0)
}

/**
 * Give every VM a stable, non-serialized uid. Existing uids are preserved; a
 * VM can inherit its previous uid by name when the engine refreshes the
 * document (populateDefaults returns a new object graph).
 */
export function assignVmUids(
  doc: ScenarioDoc,
  previousUidByName: Map<string, number> = new Map(),
  startUid = 1
): number {
  if (!Array.isArray(doc?.vm)) {
    return startUid
  }
  let nextUid = startUid
  const used = new Set<number>()
  for (const vm of doc.vm) {
    let uid = vm.uid
    if (!Number.isInteger(uid) || used.has(uid)) {
      uid = undefined
    }
    if (uid === undefined && vm.name && previousUidByName.has(vm.name)) {
      uid = previousUidByName.get(vm.name)
      if (used.has(uid)) {
        uid = undefined
      }
    }
    if (uid === undefined) {
      while (used.has(nextUid)) {
        nextUid++
      }
      uid = nextUid++
    }
    vm.uid = uid
    used.add(uid)
    if (uid >= nextUid) {
      nextUid = uid + 1
    }
  }
  return nextUid
}

/**
 * Keep every reference's uid and displayed name in sync with the VM list.
 *
 * - a reference with a valid uid gets the VM's current name;
 * - a reference without a uid adopts one when its name matches a VM, or when
 *   it matches the alias of the VM that was just renamed;
 * - an empty VM name never blanks the stored display name, so a transient
 *   clear cannot destroy the reference.
 *
 * `lastNames` remembers the last non-empty name of each VM by uid. A reference
 * that still shows that name is the VM's own, even when the VM has no name at
 * the moment and another VM has the same name.
 */
export function syncVmReferences(
  doc: ScenarioDoc,
  alias?: { name: string; uid: number },
  lastNames?: Record<number, string>
): void {
  if (!Array.isArray(doc?.vm)) {
    return
  }
  const byUid = new Map<number, ScenarioDoc>()
  const byName = new Map<string, ScenarioDoc>()
  for (const vm of doc.vm) {
    if (Number.isInteger(vm.uid)) {
      byUid.set(vm.uid, vm)
    }
    if (vm.name) {
      byName.set(vm.name, vm)
    }
  }
  // A reference shows the name its VM had when the references were last
  // brought up to date; the VM may have been renamed or cleared since.
  const showsOwnerName = (uid: number, name: unknown): boolean =>
    byUid.has(uid) && (byUid.get(uid)!.name === name || (!!name && lastNames?.[uid] === name))

  for (const rule of VM_NAME_REFERENCES) {
    forEachReferenceEntry(doc, rule, (entry, nameKey) => {
      const currentName = entry[nameKey]
      const named = byName.get(String(currentName))
      let uid = entry[VM_UID_KEY]
      // A reference whose uid already names a VM with its stored name stays
      // put, even while another VM shares that name for a moment (VM2 typed
      // as VM1x passes through VM1) or is being renamed away from it.
      const consistent = Number.isInteger(uid) && showsOwnerName(uid, currentName)
      if (!consistent && alias && alias.name && currentName === alias.name) {
        uid = alias.uid
      } else if (!consistent && named) {
        // A reference widget stores the newly chosen name. If the object still
        // carries an older uid, the name is the newer user intent.
        uid = named.uid
      }
      if (!Number.isInteger(uid) || !byUid.has(uid)) {
        uid = named?.uid
      }
      if (Number.isInteger(uid) && byUid.has(uid)) {
        entry[VM_UID_KEY] = uid
        const vm = byUid.get(uid)!
        if (vm.name) {
          entry[nameKey] = vm.name
        }
      } else if (entry[VM_UID_KEY] !== undefined) {
        delete entry[VM_UID_KEY]
      }
    })
  }
  if (lastNames) {
    for (const vm of doc.vm) {
      if (vm.name && Number.isInteger(vm.uid)) {
        lastNames[vm.uid] = vm.name
      }
    }
  }
}

const DROP_ENTRY = Symbol('drop-entry')
const DROP_CONNECTION = Symbol('drop-connection')

type DropResult = typeof DROP_ENTRY | typeof DROP_CONNECTION | void

function removeReferences(
  value: any,
  segments: ReturnType<typeof parseReferencePath>,
  index: number,
  outerCollection: number,
  matches: (entry: ScenarioDoc) => boolean,
  rule: RefRule
): DropResult {
  if (value === null || typeof value !== 'object') {
    return
  }
  const segment = segments[index]
  const child = value[segment.key]
  if (index === segments.length - 1) {
    if (!matches(value)) {
      return
    }
    return rule.onRemove === 'drop-connection' ? DROP_CONNECTION : DROP_ENTRY
  }
  if (child === null || typeof child !== 'object') {
    return
  }
  if (segment.collection) {
    if (!Array.isArray(child)) {
      return
    }
    let dropConnection = false
    const retained: any[] = []
    for (const entry of child) {
      const result = removeReferences(entry, segments, index + 1, outerCollection, matches, rule)
      if (result === DROP_ENTRY || (result === DROP_CONNECTION && index === outerCollection)) {
        continue
      }
      if (result === DROP_CONNECTION) {
        dropConnection = true
        continue
      }
      retained.push(entry)
    }
    value[segment.key] = retained
    return dropConnection ? DROP_CONNECTION : undefined
  }
  return removeReferences(child, segments, index + 1, outerCollection, matches, rule)
}

/** Remove every reference to a VM identified by uid (or by legacy name). */
export function removeVmReferencesByUid(
  doc: ScenarioDoc,
  vmUid: number | undefined,
  vmName: string
): void {
  for (const rule of VM_NAME_REFERENCES) {
    const segments = parseReferencePath(rule.path)
    const nameKey = segments[segments.length - 1].key
    const outerCollection = segments.findIndex((segment) => segment.collection)
    const matches = (entry: ScenarioDoc): boolean => {
      if (Number.isInteger(vmUid) && entry[VM_UID_KEY] === vmUid) {
        return true
      }
      return !Number.isInteger(entry[VM_UID_KEY]) && entry[nameKey] === vmName
    }
    const regions = rule.pruneWhen === 'fewer-than-2-siblings' ? ivshmemRegions(doc, segments) : []
    const membersBefore = new Map(regions.map((region) => [region, ivshmemMemberCount(region)]))
    removeReferences(doc, segments, 0, outerCollection, matches, rule)
    if (rule.pruneWhen === 'fewer-than-2-siblings') {
      // Only a region the VM was in can have become too small by its removal.
      pruneIvshmemRegions(
        doc,
        segments,
        (region) => ivshmemMemberCount(region) < (membersBefore.get(region) ?? 0)
      )
    }
  }
}

function ivshmemMemberCount(region: any): number {
  return region?.IVSHMEM_VMS?.IVSHMEM_VM?.length ?? 0
}

function ivshmemRegionList(
  doc: ScenarioDoc,
  segments: ReturnType<typeof parseReferencePath>
): { container: any; key: string } | null {
  const outerCollection = segments.findIndex((segment) => segment.collection)
  let container: any = doc
  for (let index = 0; index < outerCollection; index++) {
    container = container?.[segments[index].key]
  }
  const key = segments[outerCollection]?.key
  if (!container || !key || !Array.isArray(container[key])) {
    return null
  }
  return { container, key }
}

function ivshmemRegions(doc: ScenarioDoc, segments: ReturnType<typeof parseReferencePath>): any[] {
  const list = ivshmemRegionList(doc, segments)
  return list ? list.container[list.key] : []
}

function pruneIvshmemRegions(
  doc: ScenarioDoc,
  segments: ReturnType<typeof parseReferencePath>,
  lostMember: (region: any) => boolean
): void {
  const list = ivshmemRegionList(doc, segments)
  if (!list) {
    return
  }
  list.container[list.key] = list.container[list.key].filter(
    (region: any) => !lostMember(region) || ivshmemMemberCount(region) >= 2
  )
}

/**
 * Deep-copy a Scenario for XML serialization, materialize reference names from
 * their uids, and strip every runtime-only uid field.
 */
export function prepareScenarioForXml(data: ScenarioDoc): ScenarioDoc {
  const clone = JSON.parse(JSON.stringify(data))
  const doc = clone?.['acrn-config'] ?? clone
  syncVmReferences(doc)
  stripRuntimeFields(clone)
  return clone
}

function stripRuntimeFields(value: any): void {
  if (value === null || typeof value !== 'object') {
    return
  }
  if (Array.isArray(value)) {
    value.forEach(stripRuntimeFields)
    return
  }
  delete value.uid
  delete value[VM_UID_KEY]
  for (const key of Object.keys(value)) {
    stripRuntimeFields(value[key])
  }
}

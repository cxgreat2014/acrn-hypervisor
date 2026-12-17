// SPDX-License-Identifier: BSD-3-Clause

type ScenarioDoc = Record<string, any>

/**
 * Pattern of VirtioNetworkConfiguration/interface_name in
 * misc/config_tools/schema/VMtypes.xsd (checked by a unit test).
 */
export const INTERFACE_NAME_PATTERN = '[a-zA-Z0-9_\\-]+'

export interface InvalidNetworkInterface {
  vmId: number
  vmName: string
  /** Zero-based position of the device in the VM's network list. */
  index: number
}

/**
 * Check an interface name against the schema pattern. XSD patterns match the
 * whole value while JSON Schema patterns may match a part of it, so the
 * pattern is anchored here as the Scenario validator applies it.
 */
export function isValidInterfaceName(
  value: unknown,
  pattern: string = INTERFACE_NAME_PATTERN
): boolean {
  return value != null && new RegExp(`^(?:${pattern})$`).test(String(value))
}

/**
 * Find the first Virtio network device without a valid interface name. The
 * engine drops an empty name while populating defaults, the schema accepts
 * the device without it, and the launch script generator then fails, so
 * such a Scenario must not be saved.
 */
export function findInvalidNetworkInterface(doc: ScenarioDoc): InvalidNetworkInterface | null {
  const vms: ScenarioDoc[] = Array.isArray(doc?.vm) ? doc.vm : []
  for (const vm of vms) {
    const networks = vm?.virtio_devices?.network
    const devices: ScenarioDoc[] = Array.isArray(networks) ? networks : networks ? [networks] : []
    const index = devices.findIndex(
      (device) => device && !isValidInterfaceName(device.interface_name)
    )
    if (index !== -1) {
      return { vmId: vm['@id'], vmName: vm.name, index }
    }
  }
  return null
}

export function invalidNetworkInterfaceMessage(invalid: InvalidNetworkInterface): string {
  return (
    `Virtio network device ${invalid.index + 1} of VM ${invalid.vmName} needs a network ` +
    'interface name of letters, digits, underscores or dashes. ' +
    'Enter the name or remove the device.'
  )
}

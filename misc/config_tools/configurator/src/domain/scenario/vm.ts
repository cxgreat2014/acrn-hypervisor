// SPDX-License-Identifier: BSD-3-Clause

export function newVM(vmid: number, load_order: string, uid = vmid): Record<string, any> {
  const newVMData: Record<string, any> = {
    '@id': vmid,
    uid: uid,
    load_order: load_order,
    name: `VM${vmid}`,
    cpu_affinity: null,
  }
  if (load_order !== 'SERVICE_VM') {
    newVMData['cpu_affinity'] = {
      pcpu: [
        {
          pcpu_id: null,
          real_time_vcpu: 'n',
        },
      ],
    }
  }
  return newVMData
}

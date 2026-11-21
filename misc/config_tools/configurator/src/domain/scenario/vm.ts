export function newVM(vmid: number, load_order: string): Record<string, any> {
    const newVMData: Record<string, any> = {
        '@id': vmid,
        load_order: load_order,
        name: `VM${vmid}`,
        cpu_affinity: null
    }
    if (load_order !== 'SERVICE_VM') {
        newVMData['cpu_affinity'] = {
            pcpu: [
                {
                    pcpu_id: null,
                    real_time_vcpu: 'n'
                }
            ]
        }
    }
    return newVMData
}

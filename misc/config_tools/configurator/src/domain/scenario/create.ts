import {newVM} from '@/domain/scenario/vm'

export function createNewScenario(pre: number, service: number, post: number): Record<string, any> {
    const newScenario: Record<string, any> = {
        hv: {},
        vm: []
    }
    let vmid = 0
    const vmNums: Record<string, number> = {
        PRE_LAUNCHED_VM: pre,
        SERVICE_VM: service,
        POST_LAUNCHED_VM: post
    }
    for (const key in vmNums) {
        for (let i = 0; i < vmNums[key]; i++) {
            newScenario.vm.push(newVM(vmid, key))
            vmid++;
        }
    }
    return newScenario;
}

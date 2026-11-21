import {describe, expect, it} from 'vitest'
import {createPinia, setActivePinia} from 'pinia'
import {useScenarioStore} from '../../../src/stores/scenario'
import {prepareScenarioForXml} from '../../../src/domain/references/uid'
import {referenceScenario} from './fixtures'

function serialized(scenario) {
    return prepareScenarioForXml({'acrn-config': scenario})['acrn-config']
}

describe('golden VM name reference updates', () => {
    it('renames IVSHMEM and VUART references without pruning regions', () => {
        const scenario = referenceScenario()

        setActivePinia(createPinia())
        const store = useScenarioStore()
        store.load(scenario)
        store.renameVm('old', 'renamed')

        expect(serialized(scenario).hv).toMatchSnapshot()
    })

    it('keeps references when a VM name is transiently cleared', () => {
        const scenario = referenceScenario()
        const before = serialized(JSON.parse(JSON.stringify(scenario)))

        setActivePinia(createPinia())
        const store = useScenarioStore()
        store.load(scenario)
        store.renameVm('old', '')

        expect(serialized(scenario).hv).toEqual(before.hv)
    })
})

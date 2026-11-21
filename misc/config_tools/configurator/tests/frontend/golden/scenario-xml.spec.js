import {describe, expect, it} from 'vitest'
import {convertScenarioToXML} from '@/domain/scenario'
import {complexScenario} from './fixtures'

describe('golden scenario XML', () => {
    it('serializes HV, CAT, IVSHMEM, VUART and every VM load order', () => {
        const scenario = {'acrn-config': complexScenario()}

        expect(convertScenarioToXML(scenario)).toMatchSnapshot()
    })
})

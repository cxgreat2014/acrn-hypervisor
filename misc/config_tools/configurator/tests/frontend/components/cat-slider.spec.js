import {describe, expect, it} from 'vitest'
import HexBlockRangeSelector from '../../../src/features/configuration/editor/fields/CAT/HexBlockRangeSelector.vue'

function sliderContext(modelValue, max = 8) {
    const emitted = []
    const context = {
        lastValue: [0, 1],
        max,
        modelValue,
        $emit: (event, value) => emitted.push([event, value])
    }
    Object.defineProperty(context, 'hexField', {
        get() {
            return HexBlockRangeSelector.computed.hexField.get.call(context)
        },
        set(value) {
            HexBlockRangeSelector.computed.hexField.set.call(context, value)
        }
    })
    return {context, emitted}
}

describe('CAT mask slider', () => {
    it('seeds the last valid range from the current mask', () => {
        const {context} = sliderContext('0x0f')
        HexBlockRangeSelector.created.call(context)
        expect(context.lastValue).toEqual([4, 8])
    })

    it('restores the last valid mask after a zero-width drag', () => {
        const {context, emitted} = sliderContext('0x0f')
        HexBlockRangeSelector.created.call(context)

        context.hexField = [4, 4]

        expect(context.lastValue).toEqual([4, 8])
        expect(emitted).toEqual([['update:modelValue', '0x0f']])
    })

    it('emits a normal drag and remembers it for the next interaction', () => {
        const {context, emitted} = sliderContext('0x0f')
        HexBlockRangeSelector.created.call(context)

        context.hexField = [0, 4]

        expect(context.lastValue).toEqual([0, 4])
        expect(emitted).toEqual([['update:modelValue', '0xf0']])
    })
})

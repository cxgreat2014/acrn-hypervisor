import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import {createPinia, setActivePinia} from 'pinia'
import {useValidationStore} from '../../../src/stores/validation'
import {REVALIDATION_DELAY_MS, useScenarioStore} from '../../../src/stores/scenario'
import {setupTestServices} from '../helpers/services'
import type {ValidationErrors} from '../../../src/domain/validation/types'

function deferred<T>() {
    let resolve!: (value: T) => void
    let reject!: (reason?: unknown) => void
    const promise = new Promise<T>((resolvePromise, rejectPromise) => {
        resolve = resolvePromise
        reject = rejectPromise
    })
    return {promise, resolve, reject}
}

function validationErrors(): ValidationErrors {
    return {
        syntactic_errors: [],
        semantic_errors: [{
            source: 'semantic',
            message: 'invalid name',
            paths: ['/acrn-config/vm[1]/name']
        }]
    }
}

function makeRequest(
    validateScenario: (boardXml: string, scenarioXml: string) => ValidationErrors | Promise<ValidationErrors>,
    isCurrent: () => boolean = () => true
) {
    return {
        boardXml: '<board/>',
        scenarioXml: '<scenario/>',
        doc: {vm: [{'@id': 7}]},
        isCurrent,
        validateScenario
    }
}

beforeEach(() => {
    setActivePinia(createPinia())
})

describe('validation store', () => {
    it('maps and stores current validation results', async () => {
        const store = useValidationStore()
        const result = validationErrors()
        const validateScenario = vi.fn(() => result)

        await expect(store.validate(makeRequest(validateScenario))).resolves.toEqual({
            7: [result.semantic_errors[0]]
        })

        expect(validateScenario).toHaveBeenCalledWith('<board/>', '<scenario/>')
        expect(store.errors).toEqual({7: [result.semantic_errors[0]]})
        expect(store.revision).toBe(1)
    })

    it('discards a successful result after a newer validation revision', async () => {
        const store = useValidationStore()
        const pending = deferred<ValidationErrors>()
        const validateScenario = vi.fn(() => pending.promise)

        const validating = store.validate(makeRequest(validateScenario))
        store.clear()
        pending.resolve(validationErrors())

        await expect(validating).resolves.toBeNull()
        expect(store.errors).toEqual({})
        expect(store.revision).toBe(2)
    })

    it('discards a successful result when its scenario is no longer current', async () => {
        const store = useValidationStore()
        const isCurrent = vi.fn(() => false)

        await expect(store.validate(makeRequest(() => validationErrors(), isCurrent)))
            .resolves.toBeNull()

        expect(isCurrent).toHaveBeenCalledOnce()
        expect(store.errors).toEqual({})
        expect(store.revision).toBe(1)
    })

    it('suppresses a rejection after a newer validation revision', async () => {
        const store = useValidationStore()
        const pending = deferred<ValidationErrors>()

        const validating = store.validate(makeRequest(() => pending.promise))
        store.clear()
        pending.reject(new Error('stale validation failed'))

        await expect(validating).resolves.toBeNull()
        expect(store.errors).toEqual({})
        expect(store.revision).toBe(2)
    })

    it('suppresses a rejection when its scenario is no longer current', async () => {
        const store = useValidationStore()
        const isCurrent = vi.fn(() => false)

        await expect(store.validate(makeRequest(
            () => Promise.reject(new Error('old scenario failed')), isCurrent
        ))).resolves.toBeNull()

        expect(isCurrent).toHaveBeenCalledOnce()
        expect(store.errors).toEqual({})
    })

    it('propagates a current validation failure and preserves existing errors', async () => {
        const store = useValidationStore()
        const existing = [{message: 'existing', paths: []}]
        store.errors = {'-1': existing}
        const failure = new Error('validator unavailable')

        await expect(store.validate(makeRequest(() => Promise.reject(failure))))
            .rejects.toBe(failure)

        expect(store.errors).toEqual({'-1': existing})
        expect(store.revision).toBe(1)
    })
})

describe('validation of the current Scenario', () => {
    afterEach(() => {
        vi.useRealTimers()
    })

    function semanticError(message: string): ValidationErrors {
        return {
            syntactic_errors: [],
            semantic_errors: [{source: 'semantic', message, paths: ['/acrn-config/vm[1]/name']}]
        }
    }

    it('does not show the errors of the previous Scenario after another one is imported', async () => {
        vi.useFakeTimers()
        const {engine} = setupTestServices()
        const scenarioStore = useScenarioStore()
        const validation = useValidationStore()
        scenarioStore.board = {name: 'b', content: '<board/>', CAT_INFO: []}
        engine.validate = vi.fn(() => semanticError('error of scenario A'))
        await scenarioStore.importScenario({hv: {}, vm: [{'@id': 0, name: 'A'}]})
        expect(validation.errors).toEqual({0: [expect.objectContaining({message: 'error of scenario A'})]})

        // Scenario B is still being validated when the user edits it; that
        // result is discarded and must not leave A's errors on B's tabs.
        const pending = deferred<ValidationErrors>()
        engine.validate = vi.fn(() => pending.promise)
        const importing = scenarioStore.importScenario({hv: {}, vm: [{'@id': 0, name: 'B'}]})
        expect(validation.errors).toEqual({})
        scenarioStore.updateActiveForm(-1, {RELEASE: 'y'})
        pending.resolve(semanticError('error of scenario B'))
        await importing

        expect(validation.errors).toEqual({})
    })

    it('validates the edited Scenario again after a result was discarded', async () => {
        vi.useFakeTimers()
        const {engine} = setupTestServices()
        const scenarioStore = useScenarioStore()
        const validation = useValidationStore()
        scenarioStore.board = {name: 'b', content: '<board/>', CAT_INFO: []}
        scenarioStore.load({hv: {RELEASE: 'n'}, vm: [{'@id': 0, name: 'VM0'}]})
        const pending = deferred<ValidationErrors>()
        engine.validate = vi.fn(() => pending.promise)

        const validating = scenarioStore.validateCurrent()
        scenarioStore.updateActiveForm(-1, {RELEASE: 'y'})
        pending.resolve(semanticError('stale result'))
        await expect(validating).resolves.toBeNull()
        expect(validation.errors).toEqual({})

        engine.validate = vi.fn(() => semanticError('current result'))
        await vi.advanceTimersByTimeAsync(REVALIDATION_DELAY_MS)

        expect(engine.validate).toHaveBeenCalledOnce()
        expect(vi.mocked(engine.validate).mock.calls[0][0].scenarioXml).toContain('<RELEASE>y</RELEASE>')
        expect(validation.errors).toEqual({0: [expect.objectContaining({message: 'current result'})]})
    })

    it('waits for a running save before validating again', async () => {
        vi.useFakeTimers()
        const {engine} = setupTestServices()
        const scenarioStore = useScenarioStore()
        scenarioStore.board = {name: 'b', content: '<board/>', CAT_INFO: []}
        scenarioStore.load({hv: {RELEASE: 'n'}, vm: [{'@id': 0, name: 'VM0'}]})
        engine.validate = vi.fn(() => semanticError('result'))

        scenarioStore.scheduleRevalidation()
        scenarioStore.saving = true
        await vi.advanceTimersByTimeAsync(REVALIDATION_DELAY_MS)
        expect(engine.validate).not.toHaveBeenCalled()

        scenarioStore.saving = false
        await vi.advanceTimersByTimeAsync(REVALIDATION_DELAY_MS)
        expect(engine.validate).toHaveBeenCalledOnce()
    })

    it('cancels a pending revalidation when the workspace is reset or reloaded', async () => {
        vi.useFakeTimers()
        const {engine} = setupTestServices()
        const scenarioStore = useScenarioStore()
        scenarioStore.board = {name: 'b', content: '<board/>', CAT_INFO: []}
        scenarioStore.load({hv: {}, vm: []})
        engine.validate = vi.fn(() => semanticError('result'))

        scenarioStore.scheduleRevalidation()
        scenarioStore.load({hv: {}, vm: []})
        scenarioStore.scheduleRevalidation()
        scenarioStore.reset()
        await vi.advanceTimersByTimeAsync(REVALIDATION_DELAY_MS * 2)

        expect(engine.validate).not.toHaveBeenCalled()
    })

    it('reports a failed revalidation without an unhandled rejection', async () => {
        vi.useFakeTimers()
        const {engine} = setupTestServices()
        const scenarioStore = useScenarioStore()
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
        scenarioStore.board = {name: 'b', content: '<board/>', CAT_INFO: []}
        scenarioStore.load({hv: {}, vm: []})
        engine.validate = vi.fn(() => Promise.reject(new Error('worker crashed')))

        scenarioStore.scheduleRevalidation()
        await vi.advanceTimersByTimeAsync(REVALIDATION_DELAY_MS)

        expect(warn).toHaveBeenCalledWith(expect.stringContaining('worker crashed'))
        warn.mockRestore()
    })
})

describe('validation after an edit', () => {
    afterEach(() => {
        vi.useRealTimers()
    })

    const noErrors = (): ValidationErrors => ({syntactic_errors: [], semantic_errors: []})
    const consoleError = (): ValidationErrors => ({
        syntactic_errors: [],
        semantic_errors: [{
            source: 'semantic',
            message: 'Select a hypervisor serial console port',
            paths: ['/acrn-config/hv/DEBUG_OPTIONS/BUILD_TYPE']
        }]
    })

    function loaded() {
        const {engine} = setupTestServices()
        const scenarioStore = useScenarioStore()
        scenarioStore.board = {name: 'b', content: '<board/>', CAT_INFO: []}
        scenarioStore.load({
            hv: {DEBUG_OPTIONS: {BUILD_TYPE: 'debug', SERIAL_CONSOLE: 'None'}},
            vm: [{'@id': 0, name: 'VM0'}]
        })
        return {engine, scenarioStore, validation: useValidationStore()}
    }

    it('drops an error once the edit that fixes it has been validated', async () => {
        vi.useFakeTimers()
        const {engine, scenarioStore, validation} = loaded()
        engine.validate = vi.fn(() => consoleError())
        await scenarioStore.validateCurrent()
        expect(validation.errors).not.toEqual({})

        engine.validate = vi.fn(() => noErrors())
        scenarioStore.updateActiveForm(-1, {
            DEBUG_OPTIONS: {BUILD_TYPE: 'debug', SERIAL_CONSOLE: '/dev/ttyS0'}
        })
        expect(engine.validate).not.toHaveBeenCalled()
        await vi.advanceTimersByTimeAsync(REVALIDATION_DELAY_MS)

        expect(engine.validate).toHaveBeenCalledOnce()
        expect(vi.mocked(engine.validate).mock.calls[0][0].scenarioXml)
            .toContain('<SERIAL_CONSOLE>/dev/ttyS0</SERIAL_CONSOLE>')
        expect(validation.errors).toEqual({})
    })

    // VueForm keeps editing the object it emitted. The store must not adopt
    // that object, or the next edit is compared with itself and is lost.
    it('records a Hypervisor edit made on the object the form emitted before', async () => {
        vi.useFakeTimers()
        const {engine, scenarioStore, validation} = loaded()
        const form = {DEBUG_OPTIONS: {BUILD_TYPE: 'debug', SERIAL_CONSOLE: 'None'}, FEATURES: {}}
        scenarioStore.updateActiveForm(-1, form)
        engine.validate = vi.fn(() => consoleError())
        await vi.advanceTimersByTimeAsync(REVALIDATION_DELAY_MS)
        expect(validation.errors).not.toEqual({})
        const edits = scenarioStore.userEditRevision

        engine.validate = vi.fn(() => noErrors())
        form.DEBUG_OPTIONS.SERIAL_CONSOLE = '/dev/ttyS0'
        scenarioStore.updateActiveForm(-1, form)
        await vi.advanceTimersByTimeAsync(REVALIDATION_DELAY_MS)

        expect(scenarioStore.userEditRevision).toBe(edits + 1)
        expect(scenarioStore.doc.hv.DEBUG_OPTIONS.SERIAL_CONSOLE).toBe('/dev/ttyS0')
        expect(engine.validate).toHaveBeenCalledOnce()
        expect(validation.errors).toEqual({})
    })

    it('records a VM edit made on the object the form emitted before', async () => {
        vi.useFakeTimers()
        const {engine, scenarioStore} = loaded()
        engine.validate = vi.fn(() => noErrors())
        const form = {'@id': 0, name: 'VM0', memory: {size: 1024}}
        scenarioStore.updateActiveForm(0, form)
        await vi.advanceTimersByTimeAsync(REVALIDATION_DELAY_MS)
        const edits = scenarioStore.userEditRevision
        vi.mocked(engine.validate).mockClear()

        form.memory.size = 2048
        scenarioStore.updateActiveForm(0, form)
        await vi.advanceTimersByTimeAsync(REVALIDATION_DELAY_MS)

        expect(scenarioStore.userEditRevision).toBe(edits + 1)
        expect(scenarioStore.doc.vm[0].memory.size).toBe(2048)
        expect(engine.validate).toHaveBeenCalledOnce()
    })

    it('validates once after several quick edits', async () => {
        vi.useFakeTimers()
        const {engine, scenarioStore} = loaded()
        engine.validate = vi.fn(() => noErrors())

        for (const level of ['1', '2', '3']) {
            scenarioStore.updateActiveForm(-1, {DEBUG_OPTIONS: {MEM_LOGLEVEL: level}})
            await vi.advanceTimersByTimeAsync(REVALIDATION_DELAY_MS / 2)
        }
        expect(engine.validate).not.toHaveBeenCalled()
        await vi.advanceTimersByTimeAsync(REVALIDATION_DELAY_MS)

        expect(engine.validate).toHaveBeenCalledOnce()
        expect(vi.mocked(engine.validate).mock.calls[0][0].scenarioXml)
            .toContain('<MEM_LOGLEVEL>3</MEM_LOGLEVEL>')
    })

    it('validates again after a VM is removed', async () => {
        vi.useFakeTimers()
        const {engine, scenarioStore} = loaded()
        engine.validate = vi.fn(() => noErrors())

        scenarioStore.removeVm(0)
        await vi.advanceTimersByTimeAsync(REVALIDATION_DELAY_MS)

        expect(engine.validate).toHaveBeenCalledOnce()
    })

    it('leaves the validation to a save that starts before the delay ends', async () => {
        vi.useFakeTimers()
        const {engine, scenarioStore} = loaded()
        engine.populateDefaults = vi.fn(() => ({
            xml: '<acrn-config/>',
            json: {hv: {}, vm: [{'@id': 0, name: 'VM0'}]}
        }))
        engine.validate = vi.fn(() => noErrors())

        scenarioStore.updateActiveForm(-1, {DEBUG_OPTIONS: {MEM_LOGLEVEL: '1'}})
        await scenarioStore.save('/work/').catch(() => {})
        const duringSave = vi.mocked(engine.validate).mock.calls.length
        await vi.advanceTimersByTimeAsync(REVALIDATION_DELAY_MS * 2)

        expect(vi.mocked(engine.validate).mock.calls.length).toBe(duringSave)
    })
})

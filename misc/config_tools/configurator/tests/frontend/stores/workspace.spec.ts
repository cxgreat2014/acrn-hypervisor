import {beforeEach, describe, expect, it, vi} from 'vitest'
import {createApp} from 'vue'
import {createPinia, setActivePinia} from 'pinia'
import type {EnginePort} from '../../../src/engine/types'
import type {PlatformPorts} from '../../../src/platform/types'
import {createServicePlugin} from '../../../src/stores/services'
import {useWorkspaceStore} from '../../../src/stores/workspace'

function deferred<T>() {
    let resolve!: (value: T) => void
    const promise = new Promise<T>(resolvePromise => {
        resolve = resolvePromise
    })
    return {promise, resolve}
}

let platform: PlatformPorts

beforeEach(() => {
    platform = {
        history: {
            get: vi.fn().mockResolvedValue([]),
            add: vi.fn().mockResolvedValue(undefined),
        },
        getHome: vi.fn().mockResolvedValue('/home/test'),
    } as unknown as PlatformPorts
    const engine = {dispose: vi.fn()} as unknown as EnginePort
    const app = createApp({})
    const pinia = createPinia()
    app.use(pinia)
    pinia.use(createServicePlugin({engine, platform}))
    setActivePinia(pinia)
})

describe('workspace history', () => {
    it('loads history, delegates additions, and reloads the persisted ordering', async () => {
        vi.mocked(platform.history.get)
            .mockResolvedValueOnce(['/old.xml'])
            .mockResolvedValueOnce(['/new.xml', '/old.xml'])
        const store = useWorkspaceStore()

        await expect(store.loadHistory('Scenario')).resolves.toEqual(['/old.xml'])
        expect(store.scenarioHistory).toEqual(['/old.xml'])

        await store.addHistory('Scenario', '/new.xml')

        expect(platform.history.add).toHaveBeenCalledWith('Scenario', '/new.xml')
        expect(store.scenarioHistory).toEqual(['/old.xml'])

        await store.loadHistory('Scenario')
        expect(store.scenarioHistory).toEqual(['/new.xml', '/old.xml'])
    })

    it('keeps the current history when invalidation makes a pending load stale', async () => {
        const pending = deferred<string[]>()
        vi.mocked(platform.history.get).mockReturnValue(pending.promise)
        const store = useWorkspaceStore()
        store.histories.Board = ['/current.xml']

        const loading = store.loadHistory('Board')
        store.invalidate('Board')
        pending.resolve(['/stale.xml'])

        await expect(loading).resolves.toBeNull()
        expect(platform.history.get).toHaveBeenCalledWith('Board')
        expect(store.boardHistory).toEqual(['/current.xml'])
        expect(store.revisions.Board).toBe(2)
        expect(store.revisions.Scenario).toBe(0)
        expect(store.revisions.WorkingFolder).toBe(0)
    })
})

describe('workspace initialization', () => {
    it('waits for the home directory before applying Windows path state', async () => {
        const pending = deferred<string>()
        vi.mocked(platform.getHome).mockReturnValue(pending.promise)
        const store = useWorkspaceStore()

        const initializing = store.initialize()
        expect(platform.getHome).toHaveBeenCalledTimes(1)
        expect(store.homeDir).toBe('')
        expect(store.pathSeparator).toBe('/')

        pending.resolve('C:\\Users\\test')
        await initializing

        expect(store.homeDir).toBe('C:\\Users\\test')
        expect(store.pathSeparator).toBe('\\')
        expect(store.revisions).toEqual({WorkingFolder: 0, Board: 0, Scenario: 0})
    })

    it('applies the POSIX separator without changing history revisions', async () => {
        const store = useWorkspaceStore()

        await store.initialize()

        expect(store.homeDir).toBe('/home/test')
        expect(store.pathSeparator).toBe('/')
        expect(store.revisions).toEqual({WorkingFolder: 0, Board: 0, Scenario: 0})
    })
})

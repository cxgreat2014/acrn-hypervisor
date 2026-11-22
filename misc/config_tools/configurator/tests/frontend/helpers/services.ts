import {createApp} from 'vue'
import {createPinia, setActivePinia, type Pinia} from 'pinia'
import {vi} from 'vitest'
import type {EnginePort} from '../../../src/engine/types'
import {joinPath} from '../../../src/platform/path'
import type {PlatformPorts} from '../../../src/platform/types'
import {createServicePlugin} from '../../../src/stores/services'

export function createFakeEngine(overrides: Partial<EnginePort> = {}): EnginePort {
    return {
        loadBoard: vi.fn(),
        loadScenario: vi.fn(() => ({hv: {}, vm: []})),
        validateBoardStructure: vi.fn(() => ''),
        validateScenarioStructure: vi.fn(() => ''),
        populateDefaults: vi.fn(),
        validate: vi.fn(() => ({syntactic_errors: [], semantic_errors: []})),
        deriveSchema: vi.fn(() => []),
        generateConfigSummary: vi.fn(() => ''),
        generateLaunchScript: vi.fn(() => ({})),
        dispose: vi.fn(() => Promise.resolve()),
        ...overrides,
    }
}

export function createFakePlatform(overrides: Partial<PlatformPorts> = {}): PlatformPorts {
    return {
        fs: {
            readText: vi.fn(() => Promise.resolve('')),
            writeTextAtomic: vi.fn(() => Promise.resolve()),
            list: vi.fn(() => Promise.resolve([])),
            removeFile: vi.fn(() => Promise.resolve()),
            approveWorkingFolder: vi.fn((path: string) => Promise.resolve(path)),
            openWorkingFolder: vi.fn(() => Promise.resolve()),
            join: vi.fn((...parts: string[]) => joinPath(...parts)),
        },
        dialog: {
            open: vi.fn(() => Promise.resolve(null)),
            confirm: vi.fn(() => Promise.resolve(true)),
        },
        history: {
            get: vi.fn(() => Promise.resolve([])),
            add: vi.fn(() => Promise.resolve()),
        },
        window: {
            minimize: vi.fn(() => Promise.resolve()),
            toggleMaximize: vi.fn(() => Promise.resolve()),
            close: vi.fn(() => Promise.resolve()),
            openDevtools: vi.fn(() => Promise.resolve()),
        },
        getHome: vi.fn(() => Promise.resolve('/home/test')),
        supportsDevtools: true,
        ...overrides,
    }
}

export function setupTestServices({engine = createFakeEngine(), platform = createFakePlatform()} = {}) {
    const app = createApp({})
    const pinia: Pinia = createPinia()
    pinia.use(createServicePlugin({engine, platform}))
    app.use(pinia)
    setActivePinia(pinia)
    return {app, pinia, engine, platform}
}

export function serviceGlobals(
    {pinia, engine, platform}: ReturnType<typeof setupTestServices>,
    options: Record<string, any> = {},
) {
    const {plugins = [], mocks = {}, ...rest} = options
    return {
        ...rest,
        plugins: [...plugins, pinia],
        mocks: {$engine: engine, $platform: platform, ...mocks},
    }
}

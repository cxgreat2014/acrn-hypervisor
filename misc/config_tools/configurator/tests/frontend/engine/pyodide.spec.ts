import {afterEach, describe, expect, it, vi} from 'vitest';
import {ENGINE_DISPOSED_MESSAGE, PyodideClient, PyodideEngine} from '../../../src/engine/pyodide/client';
import type {EngineWorker} from '../../../src/engine/pyodide/client';
import {ENGINE_DISPATCH_MODULE, startEngineHost} from '../../../src/engine/pyodide/host';
import type {EngineHostScope, PyodideRuntime} from '../../../src/engine/pyodide/host';
import {toEngineError} from '../../../src/engine/pyodide/protocol';
import type {EngineMethod, EngineWorkerMessage} from '../../../src/engine/pyodide/protocol';
import {EngineError} from '../../../src/engine/types';

const SCHEMA = '{"type":"object"}';

type ResponseHandler = (method: EngineMethod, payload: Record<string, any>) => string;

/**
 * Connect a client to the real worker host through an in-process message
 * channel. Messages cross the boundary with structuredClone, like a Worker.
 */
function connectWorker(bootstrap: () => Promise<PyodideRuntime>) {
    const scope: EngineHostScope = {
        postMessage: vi.fn((message) => {
            const data = structuredClone(message);
            queueMicrotask(() => worker.onmessage?.({data} as MessageEvent));
        }),
        onmessage: null,
    };
    const worker: EngineWorker = {
        postMessage: vi.fn((message: EngineWorkerMessage) => {
            scope.onmessage?.({data: message} as MessageEvent);
        }),
        terminate: vi.fn(),
        onmessage: null,
        onerror: null,
    };
    const workerFactory = vi.fn(() => {
        startEngineHost(scope, bootstrap);
        return worker;
    });
    return {scope, worker, workerFactory};
}

function createEngine(handler: ResponseHandler) {
    const dispatch = vi.fn((method: string, payload: string) =>
        handler(method as EngineMethod, JSON.parse(payload)));
    const pyimport = vi.fn(() => ({dispatch}));
    const runtime: PyodideRuntime = {pyimport};
    const bootstrap = vi.fn(() => Promise.resolve(runtime));
    const {scope, worker, workerFactory} = connectWorker(bootstrap);
    const scenarioJsonSchemaProvider = vi.fn(() => SCHEMA);
    const client = new PyodideClient(workerFactory, scenarioJsonSchemaProvider);
    const engine = new PyodideEngine(client);
    return {
        bootstrap,
        client,
        dispatch,
        engine,
        pyimport,
        scenarioJsonSchemaProvider,
        scope,
        worker,
        workerFactory,
    };
}

describe('PyodideEngine operations', () => {
    it('loads a board with its path and generated schema', async () => {
        const boardResult = {
            scenarioJSONSchema: {type: 'object'},
            boardInfo: {
                name: 'board.xml',
                content: '<board/>',
                CAT_INFO: [],
                BIOS_INFO: 'bios',
                BASE_BOARD_INFO: 'base',
            },
        };
        const {dispatch, engine, pyimport, scenarioJsonSchemaProvider} = createEngine(() =>
            JSON.stringify(boardResult));

        const pending = engine.loadBoard({xml: '<board/>', path: '/work/board.xml'});

        expect(pending).toBeInstanceOf(Promise);
        await expect(pending).resolves.toEqual(boardResult);
        expect(scenarioJsonSchemaProvider).toHaveBeenCalledOnce();
        expect(pyimport).toHaveBeenCalledWith(ENGINE_DISPATCH_MODULE);
        expect(dispatch).toHaveBeenCalledWith('loadBoard', JSON.stringify({
            board: '<board/>',
            path: '/work/board.xml',
            scenarioJsonSchema: SCHEMA,
        }));
    });

    it('unwraps a loaded scenario document and injects the schema', async () => {
        const scenario = {hv: {RELEASE: 'n'}, vm: []};
        const {dispatch, engine} = createEngine(() => JSON.stringify({'acrn-config': scenario}));

        await expect(engine.loadScenario({xml: '<scenario/>'})).resolves.toEqual(scenario);
        expect(dispatch).toHaveBeenCalledWith('loadScenario', JSON.stringify({
            scenario: '<scenario/>',
            scenarioJsonSchema: SCHEMA,
        }));
    });

    it('returns board structure validation text unchanged', async () => {
        const {dispatch, engine, scenarioJsonSchemaProvider} = createEngine(() => 'broken board\n');

        await expect(engine.validateBoardStructure({xml: '<board/>'})).resolves.toBe('broken board\n');
        expect(scenarioJsonSchemaProvider).not.toHaveBeenCalled();
        expect(dispatch).toHaveBeenCalledWith('validateBoardStructure', JSON.stringify({
            board: '<board/>',
        }));
    });

    it('returns scenario structure validation text unchanged', async () => {
        const {dispatch, engine, scenarioJsonSchemaProvider} = createEngine(() => 'broken scenario\n');

        await expect(engine.validateScenarioStructure({xml: '<scenario/>'}))
            .resolves.toBe('broken scenario\n');
        expect(scenarioJsonSchemaProvider).not.toHaveBeenCalled();
        expect(dispatch).toHaveBeenCalledWith('validateScenarioStructure', JSON.stringify({
            scenario: '<scenario/>',
        }));
    });

    it('preserves the populated XML and wrapped JSON document', async () => {
        const populated = {
            xml: '<scenario><hv/></scenario>',
            json: {'acrn-config': {hv: {RELEASE: 'n'}, vm: []}},
            warnings: ['legacy metadata remains visible'],
        };
        const {dispatch, engine} = createEngine(() => JSON.stringify(populated));

        const result = await engine.populateDefaults({xml: '<scenario/>'});

        expect(result).toEqual(populated);
        expect(result.xml).toBe(populated.xml);
        expect(result.json['acrn-config']).toEqual(populated.json['acrn-config']);
        expect(dispatch).toHaveBeenCalledWith('populateDefaultValues', JSON.stringify({
            scenario: '<scenario/>',
            scenarioJsonSchema: SCHEMA,
        }));
    });

    it('preserves legacy validation keys and issue objects without normalization', async () => {
        const validation = {
            syntactic_errors: [{message: 'bad value', paths: ['/hv/RELEASE']}],
            semantic_errors: [{message: 'duplicate', paths: ['/vm/name'], code: 'duplicate'}],
            warnings: ['legacy warning'],
        };
        const {dispatch, engine, scenarioJsonSchemaProvider} = createEngine(() =>
            JSON.stringify(validation));

        const result = await engine.validate({boardXml: '<board/>', scenarioXml: '<scenario/>'});

        expect(result).toEqual(validation);
        expect(result).not.toHaveProperty('syntactic');
        expect(result).not.toHaveProperty('semantic');
        expect(scenarioJsonSchemaProvider).not.toHaveBeenCalled();
        expect(dispatch).toHaveBeenCalledWith('validateScenario', JSON.stringify({
            board: '<board/>',
            scenario: '<scenario/>',
        }));
    });

    it('parses the derived schema as a string array', async () => {
        const {dispatch, engine} = createEngine(() => JSON.stringify(['00:01.0', '00:02.0']));

        await expect(engine.deriveSchema({boardXml: '<board/>', used: ['00:01.0']}))
            .resolves.toEqual(['00:01.0', '00:02.0']);
        expect(dispatch).toHaveBeenCalledWith('updateSchema', JSON.stringify({
            board: '<board/>',
            scenario: ['00:01.0'],
        }));
    });

    it('returns config summary bytes as text without JSON decoding', async () => {
        const summary = 'Scenario configuration\n=======================\n';
        const {dispatch, engine} = createEngine(() => summary);

        await expect(engine.generateConfigSummary({
            boardXml: '<board/>',
            scenarioXml: '<scenario/>',
        })).resolves.toBe(summary);
        expect(dispatch).toHaveBeenCalledWith('generateConfigSummary', JSON.stringify({
            board: '<board/>',
            scenario: '<scenario/>',
        }));
    });

    it('returns generated launch scripts with their exact contents', async () => {
        const scripts = {
            'launch_user_vm_id1.sh': '#!/bin/bash\n\nlaunch_vm 1\n',
            'launch_user_vm_id2.sh': '#!/bin/bash\n\nlaunch_vm 2\n',
        };
        const {dispatch, engine} = createEngine(() => JSON.stringify(scripts));

        await expect(engine.generateLaunchScript({
            boardXml: '<board/>',
            scenarioXml: '<scenario/>',
        })).resolves.toEqual(scripts);
        expect(dispatch).toHaveBeenCalledWith('generateLaunchScript', JSON.stringify({
            board: '<board/>',
            scenario: '<scenario/>',
        }));
    });

    it('accepts an already unwrapped scenario for compatibility with the dispatcher', async () => {
        const scenario = {hv: {RELEASE: 'y'}, vm: []};
        const {engine} = createEngine(() => JSON.stringify(scenario));

        await expect(engine.loadScenario({xml: '<scenario/>'})).resolves.toEqual(scenario);
    });

    it('runs requests one at a time in the order they were posted', async () => {
        const order: string[] = [];
        const {engine} = createEngine((method) => {
            order.push(method);
            return method === 'validateScenario'
                ? JSON.stringify({syntactic_errors: [], semantic_errors: []})
                : 'text';
        });

        const results = await Promise.all([
            engine.validateBoardStructure({xml: '<board/>'}),
            engine.validate({boardXml: '<board/>', scenarioXml: '<scenario/>'}),
            engine.generateConfigSummary({boardXml: '<board/>', scenarioXml: '<scenario/>'}),
        ]);

        expect(order).toEqual(['validateBoardStructure', 'validateScenario', 'generateConfigSummary']);
        expect(results[0]).toBe('text');
        expect(results[2]).toBe('text');
    });
});

describe('PyodideClient worker lifecycle', () => {
    it('resolves ready after the worker bootstrap without dispatching Python work', async () => {
        const {bootstrap, client, dispatch, worker} = createEngine(() => 'unused');

        await expect(client.ready).resolves.toBeUndefined();
        expect(bootstrap).toHaveBeenCalledOnce();
        expect(dispatch).not.toHaveBeenCalled();
        expect(worker.postMessage).not.toHaveBeenCalled();
    });

    it('rejects ready and every request when the worker bootstrap fails', async () => {
        const failure = new Error('pyodide.asm.wasm could not be fetched');
        const {workerFactory} = connectWorker(() => Promise.reject(failure));
        const client = new PyodideClient(workerFactory, () => SCHEMA);

        await expect(client.ready).rejects.toThrow('pyodide.asm.wasm could not be fetched');
        await expect(client.request('validateScenario', {})).rejects.toMatchObject({
            name: 'EngineError',
            kind: 'validation',
            message: failure.message,
        });
    });

    it('fails waiting requests when the worker reports an error event', async () => {
        const worker: EngineWorker = {
            postMessage: vi.fn(),
            terminate: vi.fn(),
            onmessage: null,
            onerror: null,
        };
        const client = new PyodideClient(() => worker, () => SCHEMA);
        const request = client.request('loadBoard', {board: '<board/>'});

        worker.onerror?.({message: 'out of memory'} as ErrorEvent);

        await expect(client.ready).rejects.toThrow('The configuration engine worker failed: out of memory');
        await expect(request).rejects.toMatchObject({
            name: 'EngineError',
            kind: 'runtime',
            method: 'loadBoard',
            message: 'The configuration engine worker failed: out of memory',
        });
    });

    it('ignores replies for requests that are no longer waiting', async () => {
        const worker: EngineWorker = {
            postMessage: vi.fn(),
            terminate: vi.fn(),
            onmessage: null,
            onerror: null,
        };
        const client = new PyodideClient(() => worker, () => SCHEMA);

        expect(() => worker.onmessage?.({data: {id: 42, ok: true, result: 'late'}} as MessageEvent))
            .not.toThrow();
        worker.onmessage?.({data: {id: 0, ok: true, result: 'ready'}} as MessageEvent);
        await expect(client.ready).resolves.toBeUndefined();
    });

    it('terminates the worker and rejects waiting and later requests on dispose', async () => {
        const worker: EngineWorker = {
            postMessage: vi.fn(),
            terminate: vi.fn(),
            onmessage: null,
            onerror: null,
        };
        const client = new PyodideClient(() => worker, () => SCHEMA);
        const engine = new PyodideEngine(client);
        const bootstrap = expect(client.ready).rejects.toThrow(ENGINE_DISPOSED_MESSAGE);
        const waiting = engine.validate({boardXml: '<board/>', scenarioXml: '<scenario/>'});

        const disposal = engine.dispose();

        expect(disposal).toBeInstanceOf(Promise);
        await expect(disposal).resolves.toBeUndefined();
        expect(worker.terminate).toHaveBeenCalledOnce();
        await expect(waiting).rejects.toMatchObject({
            name: 'EngineError',
            method: 'validateScenario',
            message: ENGINE_DISPOSED_MESSAGE,
        });
        await expect(engine.generateConfigSummary({boardXml: '', scenarioXml: ''})).rejects
            .toMatchObject({kind: 'runtime', message: ENGINE_DISPOSED_MESSAGE});
        expect(worker.postMessage).toHaveBeenCalledOnce();
        await bootstrap;
    });
});

describe('PyodideClient response and error handling', () => {
    const failures: Array<[EngineMethod, unknown, string]> = [
        ['loadBoard', new Error('board failed'), 'runtime'],
        ['loadScenario', new Error('scenario failed'), 'runtime'],
        ['validateBoardStructure', new Error('invalid board'), 'structure'],
        ['validateScenarioStructure', new Error('invalid scenario'), 'structure'],
        ['populateDefaultValues', new Error('defaults failed'), 'runtime'],
        ['validateScenario', new Error('validation failed'), 'validation'],
        ['updateSchema', new Error('schema failed'), 'runtime'],
        ['generateConfigSummary', new Error('summary failed'), 'runtime'],
        ['generateLaunchScript', new Error('launch failed'), 'runtime'],
    ];

    it.each(failures)('converts %s failures to EngineError', async (method, failure, kind) => {
        const {client} = createEngine(() => {
            throw failure;
        });

        const error = await client.request(method, {}).catch((caught) => caught);

        expect(error).toBeInstanceOf(EngineError);
        expect(error).toMatchObject({
            name: 'EngineError',
            kind,
            method,
            message: (failure as Error).message,
        });
        // The cause crossed the worker boundary as a structured clone.
        expect(error.cause).toBeInstanceOf(Error);
        expect(error.cause).not.toBe(failure);
        expect(error.cause.message).toBe((failure as Error).message);
    });

    it('classifies Python I/O failures and preserves their messages', async () => {
        const failure = new Error('OSError: permission denied');
        const {client} = createEngine(() => {
            throw failure;
        });

        await expect(client.request('loadBoard', {})).rejects.toMatchObject({
            name: 'EngineError',
            kind: 'io',
            method: 'loadBoard',
            message: failure.message,
            cause: expect.objectContaining({message: failure.message}),
        });
    });

    it('converts non-Error failures to observable messages', async () => {
        const {client} = createEngine(() => {
            throw 'dispatcher unavailable';
        });

        await expect(client.request('generateLaunchScript', {})).rejects.toMatchObject({
            name: 'EngineError',
            kind: 'runtime',
            method: 'generateLaunchScript',
            message: 'dispatcher unavailable',
            cause: 'dispatcher unavailable',
        });
    });

    it('wraps malformed JSON with the original parse failure as its cause', async () => {
        const {client} = createEngine(() => '{not json');

        await expect(client.request('loadScenario', {scenario: '<scenario/>'})).rejects.toMatchObject({
            name: 'EngineError',
            kind: 'runtime',
            method: 'loadScenario',
            cause: expect.any(SyntaxError),
        });
    });

    it('preserves an existing EngineError instead of wrapping it again', () => {
        const failure = new EngineError('validation', 'original failure', 'validateScenario');

        expect(toEngineError(failure, 'loadBoard')).toBe(failure);
    });

    it('converts schema provider failures before posting to the worker', async () => {
        const failure = new Error('Generated schema is unavailable');
        const {workerFactory, worker} = connectWorker(() => Promise.resolve({pyimport: vi.fn()}));
        const client = new PyodideClient(workerFactory, () => {
            throw failure;
        });

        await expect(client.request('loadScenario', {scenario: '<scenario/>'})).rejects.toMatchObject({
            name: 'EngineError',
            kind: 'runtime',
            method: 'loadScenario',
            cause: failure,
        });
        expect(worker.postMessage).not.toHaveBeenCalled();
    });

    it('uses an explicitly supplied schema instead of requesting another one', async () => {
        const explicitSchema = '{"type":"object","additionalProperties":false}';
        const {client, dispatch, scenarioJsonSchemaProvider} = createEngine(() => '{}');

        await client.request('loadScenario', {
            scenario: '<scenario/>',
            scenarioJsonSchema: explicitSchema,
        });

        expect(scenarioJsonSchemaProvider).not.toHaveBeenCalled();
        expect(dispatch).toHaveBeenCalledWith('loadScenario', JSON.stringify({
            scenario: '<scenario/>',
            scenarioJsonSchema: explicitSchema,
        }));
    });
});

describe('engine worker host', () => {
    afterEach(() => {
        delete (globalThis as Record<string, unknown>).__coverage__;
    });

    it('answers a coverage request on the supplied port', async () => {
        const {scope} = createEngine(() => '');
        const sentinel = {'src/engine/pyodide/host.ts': {path: 'host.ts'}};
        (globalThis as Record<string, unknown>).__coverage__ = sentinel;
        const port = {postMessage: vi.fn()} as unknown as MessagePort;

        scope.onmessage?.({data: {type: 'coverage', port}} as MessageEvent);

        expect(port.postMessage).toHaveBeenCalledWith(sentinel);
    });

    it('throws on an unknown message type so the page sees a worker error', () => {
        const {scope} = createEngine(() => '');

        expect(() => scope.onmessage?.({data: {type: 'unknown'}} as MessageEvent)).toThrow(TypeError);
    });
});

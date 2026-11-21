import {describe, expect, it, vi} from 'vitest';
import {PyodideClient, PyodideEngine} from '../../../src/engine/pyodide/client';
import type {PyodideRuntime} from '../../../src/engine/pyodide/client';
import type {EngineMethod} from '../../../src/engine/pyodide/protocol';
import {EngineError} from '../../../src/engine/types';

const SCHEMA = '{"type":"object"}';

type ResponseHandler = (method: EngineMethod, payload: Record<string, any>) => string;

function createEngine(handler: ResponseHandler) {
    const dispatch = vi.fn((method: string, payload: string) =>
        handler(method as EngineMethod, JSON.parse(payload)));
    const pyimport = vi.fn(() => ({dispatch}));
    const runtime: PyodideRuntime = {pyimport};
    const runtimeProvider = vi.fn(() => runtime);
    const scenarioJsonSchemaProvider = vi.fn(() => SCHEMA);
    const client = new PyodideClient(runtimeProvider, scenarioJsonSchemaProvider);
    const engine = new PyodideEngine(client);
    return {
        client,
        dispatch,
        engine,
        pyimport,
        runtimeProvider,
        scenarioJsonSchemaProvider,
    };
}

describe('PyodideEngine operations', () => {
    it('loads a board synchronously with its path and generated schema', () => {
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

        const result = engine.loadBoard({xml: '<board/>', path: '/work/board.xml'});

        expect(result).toEqual(boardResult);
        expect(result).not.toBeInstanceOf(Promise);
        expect(scenarioJsonSchemaProvider).toHaveBeenCalledOnce();
        expect(pyimport).toHaveBeenCalledWith('acrn_configurator_engine.dispatch');
        expect(dispatch).toHaveBeenCalledWith('loadBoard', JSON.stringify({
            board: '<board/>',
            path: '/work/board.xml',
            scenarioJsonSchema: SCHEMA,
        }));
    });

    it('unwraps a loaded scenario document and injects the schema', () => {
        const scenario = {hv: {RELEASE: 'n'}, vm: []};
        const {dispatch, engine} = createEngine(() => JSON.stringify({'acrn-config': scenario}));

        const result = engine.loadScenario({xml: '<scenario/>'});

        expect(result).toEqual(scenario);
        expect(result).not.toBeInstanceOf(Promise);
        expect(dispatch).toHaveBeenCalledWith('loadScenario', JSON.stringify({
            scenario: '<scenario/>',
            scenarioJsonSchema: SCHEMA,
        }));
    });

    it('returns board structure validation text unchanged', () => {
        const {dispatch, engine, scenarioJsonSchemaProvider} = createEngine(() => 'broken board\n');

        const result = engine.validateBoardStructure({xml: '<board/>'});

        expect(result).toBe('broken board\n');
        expect(scenarioJsonSchemaProvider).not.toHaveBeenCalled();
        expect(dispatch).toHaveBeenCalledWith('validateBoardStructure', JSON.stringify({
            board: '<board/>',
        }));
    });

    it('returns scenario structure validation text unchanged', () => {
        const {dispatch, engine, scenarioJsonSchemaProvider} = createEngine(() => 'broken scenario\n');

        const result = engine.validateScenarioStructure({xml: '<scenario/>'});

        expect(result).toBe('broken scenario\n');
        expect(scenarioJsonSchemaProvider).not.toHaveBeenCalled();
        expect(dispatch).toHaveBeenCalledWith('validateScenarioStructure', JSON.stringify({
            scenario: '<scenario/>',
        }));
    });

    it('preserves the populated XML and wrapped JSON document', () => {
        const populated = {
            xml: '<scenario><hv/></scenario>',
            json: {'acrn-config': {hv: {RELEASE: 'n'}, vm: []}},
            warnings: ['legacy metadata remains visible'],
        };
        const {dispatch, engine} = createEngine(() => JSON.stringify(populated));

        const result = engine.populateDefaults({xml: '<scenario/>'});

        expect(result).toEqual(populated);
        expect(result.xml).toBe(populated.xml);
        expect(result.json['acrn-config']).toEqual(populated.json['acrn-config']);
        expect(dispatch).toHaveBeenCalledWith('populateDefaultValues', JSON.stringify({
            scenario: '<scenario/>',
            scenarioJsonSchema: SCHEMA,
        }));
    });

    it('preserves legacy validation keys and issue objects without normalization', () => {
        const validation = {
            syntactic_errors: [{message: 'bad value', paths: ['/hv/RELEASE']}],
            semantic_errors: [{message: 'duplicate', paths: ['/vm/name'], code: 'duplicate'}],
            warnings: ['legacy warning'],
        };
        const {dispatch, engine, scenarioJsonSchemaProvider} = createEngine(() =>
            JSON.stringify(validation));

        const result = engine.validate({boardXml: '<board/>', scenarioXml: '<scenario/>'});

        expect(result).toEqual(validation);
        expect(result).not.toHaveProperty('syntactic');
        expect(result).not.toHaveProperty('semantic');
        expect(scenarioJsonSchemaProvider).not.toHaveBeenCalled();
        expect(dispatch).toHaveBeenCalledWith('validateScenario', JSON.stringify({
            board: '<board/>',
            scenario: '<scenario/>',
        }));
    });

    it('parses the derived schema as a string array', () => {
        const {dispatch, engine} = createEngine(() => JSON.stringify(['00:01.0', '00:02.0']));

        const result = engine.deriveSchema({boardXml: '<board/>', used: ['00:01.0']});

        expect(result).toEqual(['00:01.0', '00:02.0']);
        expect(dispatch).toHaveBeenCalledWith('updateSchema', JSON.stringify({
            board: '<board/>',
            scenario: ['00:01.0'],
        }));
    });

    it('returns config summary bytes as text without JSON decoding', () => {
        const summary = 'Scenario configuration\n=======================\n';
        const {dispatch, engine} = createEngine(() => summary);

        const result = engine.generateConfigSummary({
            boardXml: '<board/>',
            scenarioXml: '<scenario/>',
        });

        expect(result).toBe(summary);
        expect(dispatch).toHaveBeenCalledWith('generateConfigSummary', JSON.stringify({
            board: '<board/>',
            scenario: '<scenario/>',
        }));
    });

    it('returns generated launch scripts with their exact contents', () => {
        const scripts = {
            'launch_user_vm_id1.sh': '#!/bin/bash\n\nlaunch_vm 1\n',
            'launch_user_vm_id2.sh': '#!/bin/bash\n\nlaunch_vm 2\n',
        };
        const {dispatch, engine} = createEngine(() => JSON.stringify(scripts));

        const result = engine.generateLaunchScript({
            boardXml: '<board/>',
            scenarioXml: '<scenario/>',
        });

        expect(result).toEqual(scripts);
        expect(dispatch).toHaveBeenCalledWith('generateLaunchScript', JSON.stringify({
            board: '<board/>',
            scenario: '<scenario/>',
        }));
    });

    it('accepts an already unwrapped scenario for compatibility with the dispatcher', () => {
        const scenario = {hv: {RELEASE: 'y'}, vm: []};
        const {engine} = createEngine(() => JSON.stringify(scenario));

        expect(engine.loadScenario({xml: '<scenario/>'})).toEqual(scenario);
    });

    it('keeps disposal asynchronous without dispatching Python work', async () => {
        const {dispatch, engine} = createEngine(() => 'unused');

        const disposal = engine.dispose();

        expect(disposal).toBeInstanceOf(Promise);
        await expect(disposal).resolves.toBeUndefined();
        expect(dispatch).not.toHaveBeenCalled();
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

    it.each(failures)('converts %s failures to EngineError', (method, failure, kind) => {
        const {client} = createEngine(() => {
            throw failure;
        });

        try {
            client.request(method, {});
            expect.unreachable('The request should have failed');
        } catch (error) {
            expect(error).toBeInstanceOf(EngineError);
            expect(error).toMatchObject({
                name: 'EngineError',
                kind,
                method,
                message: failure instanceof Error ? failure.message : String(failure),
                cause: failure,
            });
        }
    });

    it('classifies Python I/O failures and preserves their causes', () => {
        const failure = new Error('OSError: permission denied');
        const {client} = createEngine(() => {
            throw failure;
        });

        expect(() => client.request('loadBoard', {})).toThrow(expect.objectContaining({
            name: 'EngineError',
            kind: 'io',
            method: 'loadBoard',
            message: failure.message,
            cause: failure,
        }));
    });

    it('converts non-Error failures to observable messages', () => {
        const {client} = createEngine(() => {
            throw 'dispatcher unavailable';
        });

        expect(() => client.request('generateLaunchScript', {})).toThrow(expect.objectContaining({
            name: 'EngineError',
            kind: 'runtime',
            method: 'generateLaunchScript',
            message: 'dispatcher unavailable',
            cause: 'dispatcher unavailable',
        }));
    });

    it('wraps malformed JSON with the original parse failure as its cause', () => {
        const {client} = createEngine(() => '{not json');

        expect(() => client.request('loadScenario', {scenario: '<scenario/>'})).toThrow(
            expect.objectContaining({
                name: 'EngineError',
                kind: 'runtime',
                method: 'loadScenario',
                cause: expect.any(SyntaxError),
            }),
        );
    });

    it('preserves an existing EngineError instead of wrapping it again', () => {
        const failure = new EngineError('validation', 'original failure', 'validateScenario');
        const {client} = createEngine(() => {
            throw failure;
        });
        let caught: unknown;

        try {
            client.request('validateScenario', {});
        } catch (error) {
            caught = error;
        }

        expect(caught).toBe(failure);
    });

    it('converts schema provider failures before accessing the runtime', () => {
        const failure = new Error('Generated schema is unavailable');
        const runtimeProvider = vi.fn(() => ({pyimport: vi.fn()}));
        const client = new PyodideClient(runtimeProvider, () => {
            throw failure;
        });

        expect(() => client.request('loadScenario', {scenario: '<scenario/>'})).toThrow(
            expect.objectContaining({
                name: 'EngineError',
                kind: 'runtime',
                method: 'loadScenario',
                cause: failure,
            }),
        );
        expect(runtimeProvider).not.toHaveBeenCalled();
    });

    it('uses an explicitly supplied schema instead of requesting another one', () => {
        const explicitSchema = '{"type":"object","additionalProperties":false}';
        const {client, dispatch, scenarioJsonSchemaProvider} = createEngine(() => '{}');

        client.request('loadScenario', {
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

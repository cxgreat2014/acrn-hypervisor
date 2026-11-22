import {describe, expect, it, vi} from 'vitest';

vi.mock('../../../src/engine/pyodide/host', () => ({startEngineHost: vi.fn()}));
vi.mock('../../../src/engine/pyodide/bootstrap', () => ({default: vi.fn()}));

describe('engine worker entry', () => {
    it('serves the engine host on the worker global scope with the Pyodide bootstrap', async () => {
        await import('../../../src/engine/pyodide/worker');
        const {startEngineHost} = await import('../../../src/engine/pyodide/host');
        const {default: bootstrapPyodide} = await import('../../../src/engine/pyodide/bootstrap');

        expect(startEngineHost).toHaveBeenCalledOnce();
        expect(startEngineHost).toHaveBeenCalledWith(self, bootstrapPyodide);
    });
});

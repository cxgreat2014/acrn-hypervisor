import {readFileSync} from 'node:fs';
import {describe, expect, it} from 'vitest';

const source = readFileSync('src/engine/pyodide/bootstrap.ts', 'utf8');

describe('Pyodide bootstrap browser loading', () => {
    it('uses a Vite-ignored runtime import for the public ES module', () => {
        expect(source).toMatch(
            /const\s*\{\s*loadPyodide\s*\}\s*=\s*await import\(\/\* @vite-ignore \*\/\s*'\/third-party\/pyodide\/pyodide\.mjs'\)/,
        );
        expect(source).not.toMatch(/^import\s+\{loadPyodide\}/m);
        expect(source).toContain("indexURL: '/third-party/pyodide/'");
    });

    it('retains parent-first private wheel installation without dependency resolution', () => {
        const parentInstall = source.indexOf('/third-party/acrn_config_tools-3.0-py3-none-any.whl');
        const engineInstall = source.indexOf('/third-party/acrn_configurator_engine-0.1.0-py3-none-any.whl');

        expect(parentInstall).toBeGreaterThanOrEqual(0);
        expect(engineInstall).toBeGreaterThan(parentInstall);
        expect(source.match(/deps=False/g)).toHaveLength(2);
        expect(source).toContain('if "deps" not in inspect.signature(micropip.install).parameters:');
    });

    it('returns the initialized runtime without installing browser globals', () => {
        expect(source).toContain('bootstrapPyodide(): Promise<PyodideRuntime>');
        expect(source).toMatch(/return\s+pyodide\b/);
        expect(source).not.toContain('window.pyodide');
        expect(source).not.toContain('__dynamic__load__scenario__from__pyodide__');
        expect(source).not.toContain('configureScenarioJsonSchema');
        expect(source).not.toContain('generated/scenario.json');
    });
});

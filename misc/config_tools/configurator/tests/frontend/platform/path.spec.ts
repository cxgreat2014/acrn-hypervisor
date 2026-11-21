import {describe, expect, it} from 'vitest';
import {
    ensureTrailingSeparator,
    expandHomePath,
    getPathSeparator,
    joinPath,
} from '../../../src/platform/path';

describe('platform path helpers', () => {
    it('joins POSIX and Windows paths without changing their separator style', () => {
        expect(joinPath('/work', 'scenario.xml')).toBe('/work/scenario.xml');
        expect(joinPath('/work/', '/scenario.xml')).toBe('/work/scenario.xml');
        expect(joinPath('C:\\work', 'scenario.xml')).toBe('C:\\work\\scenario.xml');
        expect(joinPath('C:\\work\\', '\\nested\\', '\\scenario.xml'))
            .toBe('C:\\work\\nested\\scenario.xml');
        expect(joinPath('/', 'scenario.xml')).toBe('/scenario.xml');
    });

    it('ignores empty parts and preserves trailing-separator behavior', () => {
        expect(joinPath()).toBe('');
        expect(joinPath('', '')).toBe('');
        expect(joinPath('', '/work/', '', '/scenario.xml')).toBe('/work/scenario.xml');
        expect(joinPath('/work', 'nested/', 'scenario.xml')).toBe('/work/nested/scenario.xml');
    });

    it('uses the existing home-directory separator choice', () => {
        expect(getPathSeparator('/home/test')).toBe('/');
        expect(getPathSeparator('C:\\Users\\test')).toBe('\\');
        expect(getPathSeparator('')).toBe('/');
    });

    it('expands home-relative paths without duplicate separators', () => {
        expect(expandHomePath('~/acrn-work', '/home/test')).toBe('/home/test/acrn-work');
        expect(expandHomePath('~\\acrn-work', 'C:\\Users\\test'))
            .toBe('C:\\Users\\test\\acrn-work');
        expect(expandHomePath('/work', '/home/test')).toBe('/work');
        expect(expandHomePath('~', '/home/test')).toBe('/home/test');
    });

    it('adds only a missing trailing separator', () => {
        expect(ensureTrailingSeparator('/work', '/')).toBe('/work/');
        expect(ensureTrailingSeparator('/work/', '/')).toBe('/work/');
        expect(ensureTrailingSeparator('C:\\work', '\\')).toBe('C:\\work\\');
        expect(ensureTrailingSeparator('C:\\work\\', '\\')).toBe('C:\\work\\');
        expect(ensureTrailingSeparator('', '/')).toBe('/');
    });
});

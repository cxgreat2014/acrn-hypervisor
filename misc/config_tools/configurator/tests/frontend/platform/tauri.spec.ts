import {beforeEach, describe, expect, it, vi} from 'vitest';
import {invoke} from '@tauri-apps/api/core';
import * as dialog from '@tauri-apps/plugin-dialog';
import {createTauriPlatform} from '../../../src/platform/tauri';
import {PlatformError} from '../../../src/platform/types';

const appWindow = vi.hoisted(() => ({
    minimize: vi.fn(),
    maximize: vi.fn(),
    unmaximize: vi.fn(),
    close: vi.fn(),
    isMaximized: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({invoke: vi.fn()}));
vi.mock('@tauri-apps/api/webviewWindow', () => ({
    getCurrentWebviewWindow: () => appWindow,
}));
vi.mock('@tauri-apps/plugin-dialog', () => ({open: vi.fn(), confirm: vi.fn()}));

describe('Tauri platform ports', () => {
    beforeEach(() => {
        vi.resetAllMocks();
    });

    it('maps filesystem operations to the scoped commands', async () => {
        (invoke as any).mockResolvedValueOnce('board xml');
        (invoke as any).mockResolvedValueOnce(undefined);
        (invoke as any).mockResolvedValueOnce([{path: '/work/scenario.xml', children: null}]);
        (invoke as any).mockResolvedValueOnce('/work/nested');
        (invoke as any).mockResolvedValue(undefined);
        const platform = createTauriPlatform();

        await expect(platform.fs.readText('/work/board.xml')).resolves.toBe('board xml');
        await platform.fs.writeTextAtomic('/work/scenario.xml', 'scenario xml');
        await expect(platform.fs.list('/work', false)).resolves.toEqual([
            {path: '/work/scenario.xml', children: null},
        ]);
        await expect(platform.fs.approveWorkingFolder('/work/nested'))
            .resolves.toBe('/work/nested');
        await platform.fs.openWorkingFolder('/work/nested');
        await platform.fs.removeFile('/work/old.xml');

        expect(invoke).toHaveBeenNthCalledWith(1, 'acrn_read', {filePath: '/work/board.xml'});
        expect(invoke).toHaveBeenNthCalledWith(2, 'acrn_write', {
            filePath: '/work/scenario.xml', contents: 'scenario xml',
        });
        expect(invoke).toHaveBeenNthCalledWith(3, 'acrn_read_dir', {path: '/work'});
        expect(invoke).toHaveBeenNthCalledWith(4, 'approve_workspace', {path: '/work/nested'});
        expect(invoke).toHaveBeenNthCalledWith(5, 'open_workspace', {path: '/work/nested'});
        expect(invoke).toHaveBeenNthCalledWith(6, 'acrn_remove_file', {path: '/work/old.xml'});
    });

    it('lists a directory non-recursively when no flag is supplied', async () => {
        (invoke as any).mockResolvedValueOnce([{path: '/work/board.xml', children: null}]);
        const platform = createTauriPlatform();

        await expect(platform.fs.list('/work')).resolves.toEqual([
            {path: '/work/board.xml', children: null},
        ]);
        expect(invoke).toHaveBeenCalledWith('acrn_read_dir', {path: '/work'});
    });

    it('preserves history, scoped dialogs, and home-directory behavior', async () => {
        (invoke as any).mockResolvedValueOnce('["/work/"]');
        (invoke as any).mockResolvedValueOnce(undefined);
        (invoke as any).mockResolvedValueOnce('/home/test');
        (invoke as any).mockResolvedValueOnce('/work/');
        (invoke as any).mockResolvedValueOnce('/work/board.xml');
        (dialog.confirm as any).mockResolvedValue(true);
        const platform = createTauriPlatform();

        await expect(platform.history.get('WorkingFolder')).resolves.toEqual(['/work/']);
        await platform.history.add('WorkingFolder', '/work/');
        await expect(platform.getHome()).resolves.toBe('/home/test');
        await expect(platform.dialog.open({directory: true})).resolves.toBe('/work/');
        await expect(platform.dialog.open({
            directory: false,
            title: 'Open Board XML',
            filters: [{name: 'Board XML', extensions: ['xml']}],
        })).resolves.toBe('/work/board.xml');
        await expect(platform.dialog.confirm('Continue?', {title: 'Configurator'})).resolves.toBe(true);

        expect(invoke).toHaveBeenCalledWith('get_history', {historyType: 'WorkingFolder'});
        expect(invoke).toHaveBeenCalledWith('add_history', {
            historyType: 'WorkingFolder', historyPath: '/work/',
        });
        expect(invoke).toHaveBeenCalledWith('get_home');
        expect(invoke).toHaveBeenCalledWith('pick_workspace');
        expect(invoke).toHaveBeenCalledWith('pick_import_file', {
            title: 'Open Board XML', extensions: ['xml'],
        });
        expect(dialog.confirm).toHaveBeenCalledWith('Continue?', {title: 'Configurator'});
    });

    it('normalizes structured command errors without changing their text', async () => {
        (invoke as any).mockRejectedValueOnce({
            code: 'outside_workspace',
            message: 'Refusing to read a file outside the approved scopes.',
        });

        const error = await createTauriPlatform().fs.readText('/outside.xml').catch((e) => e);

        expect(error).toBeInstanceOf(PlatformError);
        expect(error).not.toBeInstanceOf(Error);
        expect(error.code).toBe('outside_workspace');
        expect(error.message).toBe('Refusing to read a file outside the approved scopes.');
        expect(`${error}`).toBe('Refusing to read a file outside the approved scopes.');
        expect(String(error)).toBe(error.message);
    });

    it('normalizes plain-string Tauri rejections as unknown errors', async () => {
        (invoke as any).mockRejectedValueOnce('Command acrn_missing not found');

        const error = await createTauriPlatform().history.add('Board', '/work/board.xml')
            .catch((e) => e);

        expect(error).toBeInstanceOf(PlatformError);
        expect(error.code).toBe('unknown');
        expect(error.message).toBe('Command acrn_missing not found');
        expect(`${error}`).toBe('Command acrn_missing not found');
    });

    it('returns an empty history for a non-string backend response', async () => {
        (invoke as any).mockResolvedValue(undefined);
        await expect(createTauriPlatform().history.get('Board')).resolves.toEqual([]);
    });

    it('delegates minimization, closing, and developer tools to the native window', async () => {
        const platform = createTauriPlatform();

        await platform.window.minimize();
        await platform.window.close();
        await platform.window.openDevtools();

        expect(appWindow.minimize).toHaveBeenCalledTimes(1);
        expect(appWindow.close).toHaveBeenCalledTimes(1);
        expect(invoke).toHaveBeenCalledWith('open_devtools', {});
    });

    it('maximizes when the window is not maximized yet', async () => {
        appWindow.isMaximized.mockResolvedValue(false);

        await createTauriPlatform().window.toggleMaximize();

        expect(appWindow.maximize).toHaveBeenCalledTimes(1);
        expect(appWindow.unmaximize).not.toHaveBeenCalled();
    });

    it('restores the window when it is already maximized', async () => {
        appWindow.isMaximized.mockResolvedValue(true);

        await createTauriPlatform().window.toggleMaximize();

        expect(appWindow.unmaximize).toHaveBeenCalledTimes(1);
        expect(appWindow.maximize).not.toHaveBeenCalled();
    });

    it('uses the shared path joining contract', () => {
        expect(createTauriPlatform().fs.join('/work', 'nested', 'scenario.xml'))
            .toBe('/work/nested/scenario.xml');
    });
});

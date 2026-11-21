import {afterEach, describe, expect, it, vi} from 'vitest';
import {installWebMock} from '../../../src/platform/webMock';

const originalConfirm = window.confirm;

describe('installed browser platform mock', () => {
    afterEach(() => {
        vi.restoreAllMocks();
        window.confirm = originalConfirm;
    });

    it('installs the default platform and preserves browser confirmation results', async () => {
        const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
        const platform = installWebMock();

        const confirmation = window.confirm('Continue in the browser?');
        expect(confirm).toHaveBeenCalledWith('Continue in the browser?');
        await expect(Promise.resolve(confirmation)).resolves.toBe(true);
        await expect(platform.dialog.confirm('Continue through the port?')).resolves.toBe(true);
        await expect(platform.getHome()).resolves.toBe('C:\\Users\\Axel');
        await expect(platform.fs.list('/missing')).rejects.toThrow('Directory does not exist');
    });

    it('shares the supplied files between the returned platform and history', async () => {
        const platform = installWebMock({
            files: {'/work/board.xml': 'board'},
            history: {Board: ['/work/old.board.xml']},
        });

        await expect(platform.fs.readText('/work/board.xml')).resolves.toBe('board');
        await platform.history.add('Board', '/work/board.xml');
        await expect(platform.history.get('Board'))
            .resolves.toEqual(['/work/board.xml', '/work/old.board.xml']);
    });
});

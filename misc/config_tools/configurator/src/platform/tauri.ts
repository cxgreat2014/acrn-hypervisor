import {invoke} from "@tauri-apps/api/core";
import {getCurrentWebviewWindow} from "@tauri-apps/api/webviewWindow";
import * as dialog from "@tauri-apps/plugin-dialog";
import type {ConfirmDialogOptions, OpenDialogOptions} from "@tauri-apps/plugin-dialog";
import {joinPath} from "./path";
import type {
    DialogPort,
    DialogResult,
    DirEntry,
    FsPort,
    HistoryPort,
    HistoryType,
    PlatformPorts,
    WindowPort,
} from "./types";

export class TauriFs implements FsPort {
    readText(path: string): Promise<string> {
        return invoke<string>('acrn_read', {filePath: path});
    }

    async writeTextAtomic(path: string, content: string): Promise<void> {
        await invoke('acrn_write', {filePath: path, contents: content});
    }

    list(path: string, recursive = false): Promise<DirEntry[]> {
        return invoke<DirEntry[]>('acrn_read_dir', {path, recursive});
    }

    async removeFile(path: string): Promise<void> {
        await invoke('acrn_remove_file', {path});
    }

    async createDir(path: string, recursive = true): Promise<void> {
        await invoke('acrn_create_dir', {path, recursive});
    }

    join(...parts: string[]): string {
        return joinPath(...parts);
    }
}

export class TauriDialog implements DialogPort {
    open(options: OpenDialogOptions): Promise<DialogResult> {
        return dialog.open(options) as Promise<DialogResult>;
    }

    confirm(message: string, options?: string | ConfirmDialogOptions): Promise<boolean> {
        return dialog.confirm(message, options);
    }
}

export class TauriHistory implements HistoryPort {
    async get(type: HistoryType): Promise<string[]> {
        const historyJsonText = await invoke<string>('get_history', {historyType: type});
        return typeof historyJsonText === 'string' ? JSON.parse(historyJsonText) : [];
    }

    async add(type: HistoryType, path: string): Promise<void> {
        await invoke('add_history', {historyType: type, historyPath: path});
    }
}

export class TauriWindow implements WindowPort {
    private readonly appWindow = getCurrentWebviewWindow();

    async minimize(): Promise<void> {
        await this.appWindow.minimize();
    }

    async toggleMaximize(): Promise<void> {
        if (await this.appWindow.isMaximized()) {
            await this.appWindow.unmaximize();
        } else {
            await this.appWindow.maximize();
        }
    }

    async close(): Promise<void> {
        await this.appWindow.close();
    }

    async openDevtools(): Promise<void> {
        await invoke('open_devtools', {});
    }
}

export function createTauriPlatform(): PlatformPorts {
    return {
        fs: new TauriFs(),
        dialog: new TauriDialog(),
        history: new TauriHistory(),
        window: new TauriWindow(),
        getHome: () => invoke<string>('get_home'),
        // The Rust side only compiles the devtools command in debug builds.
        supportsDevtools: import.meta.env.DEV,
    };
}

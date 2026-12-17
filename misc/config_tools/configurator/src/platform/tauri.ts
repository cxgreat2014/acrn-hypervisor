// SPDX-License-Identifier: BSD-3-Clause

import { invoke as tauriInvoke } from '@tauri-apps/api/core'
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow'
import * as dialog from '@tauri-apps/plugin-dialog'
import type { ConfirmDialogOptions, OpenDialogOptions } from '@tauri-apps/plugin-dialog'
import { joinPath } from './path'
import { PlatformError } from './types'
import type {
  DialogPort,
  DialogResult,
  DirEntry,
  FsPort,
  HistoryPort,
  HistoryType,
  PlatformErrorCode,
  PlatformPorts,
  WindowPort,
} from './types'

/**
 * Invoke a Rust command and normalize its rejection into a PlatformError.
 * Commands reject with a serialized `CommandError` (`{code, message}`); Tauri
 * itself rejects with a plain string, for example for an unknown command.
 */
async function invoke<T>(...request: Parameters<typeof tauriInvoke>): Promise<T> {
  try {
    return await tauriInvoke<T>(...request)
  } catch (error) {
    if (typeof error === 'string') {
      throw new PlatformError('unknown', error)
    }
    const { code, message } = error as { code: PlatformErrorCode; message: string }
    throw new PlatformError(code, message)
  }
}

export class TauriFs implements FsPort {
  readText(path: string): Promise<string> {
    return invoke<string>('acrn_read', { filePath: path })
  }

  async writeTextAtomic(path: string, content: string): Promise<void> {
    await invoke('acrn_write', { filePath: path, contents: content })
  }

  list(path: string, _recursive = false): Promise<DirEntry[]> {
    return invoke<DirEntry[]>('acrn_read_dir', { path })
  }

  async removeFile(path: string): Promise<void> {
    await invoke('acrn_remove_file', { path })
  }

  async approveWorkingFolder(path: string): Promise<string> {
    return invoke<string>('approve_workspace', { path })
  }

  async openWorkingFolder(path: string): Promise<void> {
    await invoke('open_workspace', { path })
  }

  join(...parts: string[]): string {
    return joinPath(...parts)
  }
}

export class TauriDialog implements DialogPort {
  open(options: OpenDialogOptions): Promise<DialogResult> {
    if (options.directory) {
      return invoke<string | null>('pick_workspace')
    }
    const extensions = options.filters?.flatMap((filter) => filter.extensions) ?? ['xml']
    return invoke<string | null>('pick_import_file', {
      title: options.title ?? null,
      extensions,
    })
  }

  confirm(message: string, options?: string | ConfirmDialogOptions): Promise<boolean> {
    return dialog.confirm(message, options)
  }
}

export class TauriHistory implements HistoryPort {
  async get(type: HistoryType): Promise<string[]> {
    const historyJsonText = await invoke<string>('get_history', { historyType: type })
    return typeof historyJsonText === 'string' ? JSON.parse(historyJsonText) : []
  }

  async add(type: HistoryType, path: string): Promise<void> {
    await invoke('add_history', { historyType: type, historyPath: path })
  }
}

export class TauriWindow implements WindowPort {
  private readonly appWindow = getCurrentWebviewWindow()

  async minimize(): Promise<void> {
    await this.appWindow.minimize()
  }

  async toggleMaximize(): Promise<void> {
    if (await this.appWindow.isMaximized()) {
      await this.appWindow.unmaximize()
    } else {
      await this.appWindow.maximize()
    }
  }

  async close(): Promise<void> {
    await this.appWindow.close()
  }

  async openDevtools(): Promise<void> {
    await invoke('open_devtools', {})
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
  }
}

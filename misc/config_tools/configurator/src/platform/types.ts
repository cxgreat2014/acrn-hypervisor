// SPDX-License-Identifier: BSD-3-Clause

import type { ConfirmDialogOptions, OpenDialogOptions } from '@tauri-apps/plugin-dialog'

export interface DirEntry {
  path: string
  children?: DirEntry[] | null
}

/**
 * Stable codes of the Rust `CommandError` (`src-tauri/src/error.rs`).
 * `unknown` marks rejections that Tauri itself reports as plain strings, such
 * as an unregistered command or a capability denial.
 */
export type PlatformErrorCode =
  | 'outside_workspace'
  | 'invalid_artifact_name'
  | 'invalid_path'
  | 'not_a_directory'
  | 'not_a_file'
  | 'not_approved'
  | 'not_found'
  | 'permission_denied'
  | 'io'
  | 'config_corrupt'
  | 'config_unavailable'
  | 'config_write_disabled'
  | 'lock_poisoned'
  | 'e2e_disabled'
  | 'unknown'

/**
 * A failed platform command. It deliberately does not extend `Error`: the UI
 * interpolates rejections with `${error}` and only appends save-step details
 * for `Error` instances, so `toString()` returns the bare message and the text
 * shown to users stays exactly what the backend reported.
 */
export class PlatformError {
  constructor(
    readonly code: PlatformErrorCode,
    readonly message: string
  ) {}

  toString(): string {
    return this.message
  }
}

export type HistoryType = 'WorkingFolder' | 'Board' | 'Scenario'
export type HistoryTypes = HistoryType

export interface FsPort {
  readText(path: string): Promise<string>
  writeTextAtomic(path: string, content: string): Promise<void>
  list(path: string, recursive?: boolean): Promise<DirEntry[]>
  removeFile(path: string): Promise<void>
  /** Approve (and create if needed) a working folder chosen by the user. */
  approveWorkingFolder(path: string): Promise<string>
  /** Grant an already-known working folder from the Rust-owned history. */
  openWorkingFolder(path: string): Promise<void>
  join(...parts: string[]): string
}

export type DialogResult = string | string[] | null

export interface DialogPort {
  open(options: OpenDialogOptions): Promise<DialogResult>
  confirm(message: string, options?: string | ConfirmDialogOptions): Promise<boolean>
}

export interface HistoryPort {
  get(type: HistoryType): Promise<string[]>
  add(type: HistoryType, path: string): Promise<void>
}

export interface WindowPort {
  minimize(): Promise<void>
  toggleMaximize(): Promise<void>
  close(): Promise<void>
  openDevtools(): Promise<void>
}

export interface PlatformPorts {
  fs: FsPort
  dialog: DialogPort
  history: HistoryPort
  window: WindowPort
  getHome(): Promise<string>
  /** True when developer tools are compiled into this build. */
  supportsDevtools: boolean
}

export interface WebMockInitialState {
  files?: Record<string, string>
  history?: Partial<Record<HistoryType, string[]>>
  home?: string
}

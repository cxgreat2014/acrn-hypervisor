import type { ConfirmDialogOptions, OpenDialogOptions } from '@tauri-apps/plugin-dialog'

export interface DirEntry {
  path: string
  children?: DirEntry[] | null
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

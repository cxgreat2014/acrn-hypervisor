// SPDX-License-Identifier: BSD-3-Clause

import { EngineError } from '../types'
import type { EngineErrorKind } from '../types'

export const ENGINE_RESPONSE_FORMATS = {
  loadBoard: 'json',
  loadScenario: 'json',
  validateBoardStructure: 'text',
  validateScenarioStructure: 'text',
  validateScenario: 'json',
  generateLaunchScript: 'json',
  populateDefaultValues: 'json',
  generateConfigSummary: 'text',
  updateSchema: 'json',
} as const

export type EngineMethod = keyof typeof ENGINE_RESPONSE_FORMATS
export type EnginePayload = Record<string, any>

export const SCHEMA_METHODS = new Set<EngineMethod>([
  'loadBoard',
  'loadScenario',
  'populateDefaultValues',
])

export function decodeEngineResponse<T>(result: string, format: 'json' | 'text'): T {
  return (format === 'json' ? JSON.parse(result) : result) as T
}

export function toEngineError(error: unknown, method: string): EngineError {
  if (error instanceof EngineError) {
    return error
  }

  const message = error instanceof Error ? error.message : String(error)
  let kind: EngineErrorKind = 'runtime'
  if (/\b(IOError|OSError|FileNotFoundError|PermissionError)\b/.test(message)) {
    kind = 'io'
  } else if (method === 'validateScenario') {
    kind = 'validation'
  } else if (method === 'validateBoardStructure' || method === 'validateScenarioStructure') {
    kind = 'structure'
  }
  return new EngineError(kind, message, method, error)
}

/** Response id the worker uses to report the end of its Pyodide bootstrap. */
export const ENGINE_READY_ID = 0

/** One engine call. `payload` is the JSON text passed to Python `dispatch`. */
export interface EngineDispatchMessage {
  type: 'dispatch'
  id: number
  method: EngineMethod
  payload: string
}

/**
 * Diagnostic request answered on `port` with the worker Istanbul counters.
 * Production builds are not instrumented and reply with `undefined`.
 */
export interface EngineCoverageMessage {
  type: 'coverage'
  port: MessagePort
}

export type EngineWorkerMessage = EngineDispatchMessage | EngineCoverageMessage

/** Successful worker reply: `result` is the raw dispatcher text. */
export interface EngineWorkerSuccess {
  id: number
  ok: true
  result: string
}

/**
 * Failed worker reply: `error` is the thrown value after structured cloning
 * (an Error keeps its message).
 */
export interface EngineWorkerFailure {
  id: number
  ok: false
  error: unknown
}

/** Worker reply, discriminated by `ok`. */
export type EngineWorkerResponse = EngineWorkerSuccess | EngineWorkerFailure

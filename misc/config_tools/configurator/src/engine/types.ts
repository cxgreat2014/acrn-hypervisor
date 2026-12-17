// SPDX-License-Identifier: BSD-3-Clause

export type ScenarioDoc = Record<string, any>

export interface XmlRequest {
  xml: string
}

export interface LoadBoardRequest extends XmlRequest {
  path: string
}

export interface ValidationRequest {
  boardXml: string
  scenarioXml: string
}

export interface DeriveSchemaRequest {
  boardXml: string
  used: string[]
}

export interface ArtifactRequest {
  boardXml: string
  scenarioXml: string
}

export interface BoardInfo {
  name: string
  content: string
  CAT_INFO: any[]
  BIOS_INFO: string
  BASE_BOARD_INFO: string
  [key: string]: any
}

export interface LoadBoardResult {
  scenarioJSONSchema: Record<string, any>
  boardInfo: BoardInfo
}

export interface PopulateDefaultsResult {
  xml: string
  json: {
    'acrn-config': ScenarioDoc
    [key: string]: any
  }
  [key: string]: any
}

export interface Issue {
  paths: string[]
  message: string
  code?: string
  source?: string
  [key: string]: any
}

export interface ValidationReport {
  syntactic_errors: Issue[]
  semantic_errors: Issue[]
  [key: string]: any
}

export type EngineErrorKind = 'structure' | 'validation' | 'runtime' | 'io'

export class EngineError extends Error {
  readonly kind: EngineErrorKind
  readonly method?: string
  readonly cause?: unknown

  constructor(kind: EngineErrorKind, message: string, method?: string, cause?: unknown) {
    super(message)
    this.name = 'EngineError'
    this.kind = kind
    this.method = method
    this.cause = cause
    Object.setPrototypeOf(this, new.target.prototype)
  }
}

/**
 * Application-facing engine operations. Every call is answered by the engine
 * worker; Promises settle in request order and reject with `EngineError`.
 */
export interface EnginePort {
  loadBoard(req: LoadBoardRequest): Promise<LoadBoardResult>
  loadScenario(req: XmlRequest): Promise<ScenarioDoc>
  validateBoardStructure(req: XmlRequest): Promise<string>
  validateScenarioStructure(req: XmlRequest): Promise<string>
  populateDefaults(req: XmlRequest): Promise<PopulateDefaultsResult>
  validate(req: ValidationRequest): Promise<ValidationReport>
  deriveSchema(req: DeriveSchemaRequest): Promise<string[]>
  generateConfigSummary(req: ArtifactRequest): Promise<string>
  generateLaunchScript(req: ArtifactRequest): Promise<Record<string, string>>
  /** Terminate the worker; waiting and later calls reject. */
  dispose(): Promise<void>
}

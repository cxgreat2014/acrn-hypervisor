// SPDX-License-Identifier: BSD-3-Clause

import type {
  ArtifactRequest,
  DeriveSchemaRequest,
  EnginePort,
  LoadBoardRequest,
  LoadBoardResult,
  PopulateDefaultsResult,
  ScenarioDoc,
  ValidationReport,
  ValidationRequest,
  XmlRequest,
} from '../types'
import {
  decodeEngineResponse,
  ENGINE_READY_ID,
  ENGINE_RESPONSE_FORMATS,
  SCHEMA_METHODS,
  toEngineError,
} from './protocol'
import type {
  EngineDispatchMessage,
  EngineMethod,
  EnginePayload,
  EngineWorkerMessage,
  EngineWorkerResponse,
} from './protocol'

/** The part of a dedicated `Worker` the client uses. */
export interface EngineWorker {
  postMessage(message: EngineWorkerMessage): void
  terminate(): void
  onmessage: ((event: MessageEvent<EngineWorkerResponse>) => void) | null
  onerror: ((event: ErrorEvent) => void) | null
}

export type EngineWorkerFactory = () => EngineWorker
export type ScenarioJsonSchemaProvider = () => string

type Settle = (response: EngineWorkerResponse) => void

export const ENGINE_DISPOSED_MESSAGE = 'The configuration engine has been disposed.'

/**
 * Page-side adapter for the engine worker. Each request gets an id; the
 * returned Promise settles when the worker replies with that id. The worker
 * executes requests one at a time in the order they were posted.
 */
export class PyodideClient {
  private readonly worker: EngineWorker
  private readonly scenarioJsonSchemaProvider: ScenarioJsonSchemaProvider
  private readonly pending = new Map<number, Settle>()
  private nextId = ENGINE_READY_ID + 1
  private send: (message: EngineDispatchMessage) => void
  /** Resolves once Pyodide and both private wheels are loaded in the worker. */
  readonly ready: Promise<void>

  constructor(
    workerFactory: EngineWorkerFactory,
    scenarioJsonSchemaProvider: ScenarioJsonSchemaProvider
  ) {
    this.scenarioJsonSchemaProvider = scenarioJsonSchemaProvider
    this.worker = workerFactory()
    this.ready = this.expect(ENGINE_READY_ID).then(() => undefined)
    this.send = (message) => this.worker.postMessage(message)
    this.worker.onmessage = (event) => this.settle(event.data)
    // A worker that fails to load or crashes never answers. Fail every
    // waiting request so callers and the bootstrap do not hang.
    this.worker.onerror = (event) =>
      this.failAll(new Error(`The configuration engine worker failed: ${event.message}`))
  }

  private withSchema(method: EngineMethod, payload: EnginePayload): EnginePayload {
    if (!SCHEMA_METHODS.has(method) || payload.scenarioJsonSchema !== undefined) {
      return payload
    }
    return { ...payload, scenarioJsonSchema: this.scenarioJsonSchemaProvider() }
  }

  private expect(id: number): Promise<string> {
    return new Promise((resolve, reject) => {
      this.pending.set(id, (response) =>
        response.ok ? resolve(response.result) : reject(response.error)
      )
    })
  }

  private settle(response: EngineWorkerResponse): void {
    const settle = this.pending.get(response.id)
    this.pending.delete(response.id)
    settle?.(response)
  }

  private failAll(error: Error): void {
    const waiting = Array.from(this.pending.values())
    this.pending.clear()
    waiting.forEach((settle) => settle({ id: ENGINE_READY_ID, ok: false, error }))
  }

  async request<T>(method: EngineMethod, payload: EnginePayload): Promise<T> {
    try {
      const requestPayload = this.withSchema(method, payload)
      const id = this.nextId++
      const response = this.expect(id)
      this.send({ type: 'dispatch', id, method, payload: JSON.stringify(requestPayload) })
      return decodeEngineResponse<T>(await response, ENGINE_RESPONSE_FORMATS[method])
    } catch (error) {
      throw toEngineError(error, method)
    }
  }

  /** Terminate the worker. Waiting and later requests reject. */
  dispose(): void {
    this.worker.terminate()
    const disposed = new Error(ENGINE_DISPOSED_MESSAGE)
    this.send = (message) => this.settle({ id: message.id, ok: false, error: disposed })
    this.failAll(disposed)
  }
}

export class PyodideEngine implements EnginePort {
  private readonly client: PyodideClient

  constructor(client: PyodideClient) {
    this.client = client
  }

  loadBoard(req: LoadBoardRequest): Promise<LoadBoardResult> {
    return this.client.request('loadBoard', { board: req.xml, path: req.path })
  }

  async loadScenario(req: XmlRequest): Promise<ScenarioDoc> {
    const result = await this.client.request<Record<string, ScenarioDoc>>('loadScenario', {
      scenario: req.xml,
    })
    return result['acrn-config'] ?? result
  }

  validateBoardStructure(req: XmlRequest): Promise<string> {
    return this.client.request('validateBoardStructure', { board: req.xml })
  }

  validateScenarioStructure(req: XmlRequest): Promise<string> {
    return this.client.request('validateScenarioStructure', { scenario: req.xml })
  }

  populateDefaults(req: XmlRequest): Promise<PopulateDefaultsResult> {
    return this.client.request('populateDefaultValues', { scenario: req.xml })
  }

  validate(req: ValidationRequest): Promise<ValidationReport> {
    return this.client.request('validateScenario', {
      board: req.boardXml,
      scenario: req.scenarioXml,
    })
  }

  deriveSchema(req: DeriveSchemaRequest): Promise<string[]> {
    return this.client.request('updateSchema', { board: req.boardXml, scenario: req.used })
  }

  generateConfigSummary(req: ArtifactRequest): Promise<string> {
    return this.client.request('generateConfigSummary', {
      board: req.boardXml,
      scenario: req.scenarioXml,
    })
  }

  generateLaunchScript(req: ArtifactRequest): Promise<Record<string, string>> {
    return this.client.request('generateLaunchScript', {
      board: req.boardXml,
      scenario: req.scenarioXml,
    })
  }

  async dispose(): Promise<void> {
    this.client.dispose()
  }
}

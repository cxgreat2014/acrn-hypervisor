// SPDX-License-Identifier: BSD-3-Clause

import { ENGINE_READY_ID } from './protocol'
import type {
  EngineCoverageMessage,
  EngineDispatchMessage,
  EngineWorkerMessage,
  EngineWorkerResponse,
} from './protocol'

export interface PyodideDispatcher {
  dispatch(method: string, payload: string): string
}

export interface PyodideRuntime {
  pyimport(name: string): PyodideDispatcher
}

/** The part of `DedicatedWorkerGlobalScope` the engine host uses. */
export interface EngineHostScope {
  postMessage(message: EngineWorkerResponse): void
  onmessage: ((event: MessageEvent<EngineWorkerMessage>) => void) | null
}

export const ENGINE_DISPATCH_MODULE = 'acrn_configurator_engine.dispatch'

/**
 * Serve engine requests inside the dedicated worker.
 *
 * Bootstrap starts immediately and its outcome is reported with
 * `ENGINE_READY_ID`. Every dispatch waits for that bootstrap and then calls
 * Python synchronously, so requests run one at a time in arrival order.
 * Failures are posted back as thrown; the page classifies them.
 */
export function startEngineHost(
  scope: EngineHostScope,
  bootstrap: () => Promise<PyodideRuntime>
): void {
  const runtime = bootstrap()
  const reply = (id: number, work: Promise<string>): Promise<void> =>
    work.then(
      (result) => scope.postMessage({ id, ok: true, result }),
      (error) => scope.postMessage({ id, ok: false, error })
    )
  const handlers = {
    dispatch: (message: EngineDispatchMessage) =>
      reply(
        message.id,
        runtime.then((pyodide) =>
          pyodide.pyimport(ENGINE_DISPATCH_MODULE).dispatch(message.method, message.payload)
        )
      ),
    coverage: (message: EngineCoverageMessage) =>
      message.port.postMessage((globalThis as Record<string, unknown>).__coverage__),
  }

  reply(
    ENGINE_READY_ID,
    runtime.then(() => 'ready')
  )
  scope.onmessage = (event) => {
    // An unknown message type throws here, which surfaces as an `error`
    // event on the page's Worker object instead of being silently ignored.
    handlers[event.data.type](event.data as never)
  }
}

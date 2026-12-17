// SPDX-License-Identifier: BSD-3-Clause

// Dedicated module worker entry. `main.js` creates it with
// `new Worker(new URL(...), { type: 'module' })`; Pyodide runs only here.
import bootstrapPyodide from './bootstrap'
import { startEngineHost } from './host'
import type { EngineHostScope } from './host'

startEngineHost(self as unknown as EngineHostScope, bootstrapPyodide)

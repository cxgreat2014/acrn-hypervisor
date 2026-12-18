# Configurator Engine Protocol

This document describes the implemented protocol in:

- `src/engine/types.ts`
- `src/engine/pyodide/{client,protocol,host,worker,bootstrap}.ts`
- `engine/python/src/acrn_configurator_engine/dispatch.py` and its nine
  registered operations

Pyodide runs in a dedicated module Web Worker. The page talks to it through a
small request/response message protocol; there is no compatibility facade.

## 1. Invocation Model

### 1.1 Three Layers

| Layer | Runs in | Purpose |
| --- | --- | --- |
| `EnginePort` / `PyodideEngine` | Page | Application-facing DTO interface. Nine operational methods return Promises of DTOs; `dispose()` terminates the worker |
| `PyodideClient` | Page | Wire-protocol adapter. Injects schemas, serializes payloads, posts numbered requests to the worker, decodes each method's string result, and classifies failures as `EngineError` |
| Engine host (`host.ts`, entry `worker.ts`) | Worker | Bootstraps Pyodide, then calls the Python dispatcher once per request in arrival order and posts the raw result or the thrown value back |

Stores and features receive `EnginePort` through the Pinia service plugin. There
is no `PythonObject` or `Configurator` facade and no positional `json` /
`plaintext` API. For each request the worker runs the equivalent of:

```ts
const dispatcher = runtime.pyimport('acrn_configurator_engine.dispatch')
const resultText = dispatcher.dispatch(method, payloadJsonText)
```

`runtime` is the value returned by `bootstrapPyodide()` inside the worker; it is
never visible to the page and is not stored in `window.pyodide`. Python's
`dispatch(method, payload)` accepts a JSON string or an already parsed `dict`,
but the client always sends a JSON string. The result is not a `{result, error}`
envelope. Each method returns text or serialized JSON according to
`ENGINE_RESPONSE_FORMATS`; the page decodes it.

### 1.2 Worker Creation

`main.js` creates the worker with the Vite-recognized form

```js
new Worker(new URL('./engine/pyodide/worker.ts', import.meta.url), {
  type: 'module',
  name: 'acrn-configurator-engine',
})
```

and passes that factory to `PyodideClient`. Vite bundles `worker.ts` as an ES
module (`worker.format: 'es'`) and rewrites the URL relative to the page, so it
resolves under `tauri://localhost` (Linux), `http://tauri.localhost` (Windows
WebView2), `vite dev`, and a static web server alike. The worker is same-origin;
the Content Security Policy already allows it with `worker-src 'self' blob:`, and
Pyodide's WebAssembly compiles under `script-src 'wasm-unsafe-eval'` without
`'unsafe-eval'`.

Inside the worker, `bootstrapPyodide()` imports `/third-party/pyodide/pyodide.mjs`
and installs the wheels from `/third-party/` (section 6). These root-relative URLs
resolve against the worker's own same-origin URL.

### 1.3 Message Protocol

Page to worker (`EngineWorkerMessage`):

```ts
{ type: 'dispatch', id: number, method: EngineMethod, payload: string }
{ type: 'coverage', port: MessagePort }
```

Worker to page (`EngineWorkerResponse`):

```ts
{ id: number, ok: true, result: string }
{ id: number, ok: false, error: unknown }
```

- The worker starts bootstrapping as soon as it loads and reports the outcome
  with the reserved id `ENGINE_READY_ID` (0). `PyodideClient.ready` resolves or
  rejects with it; `main.js` awaits it before mounting the application, so a
  bootstrap failure still stops startup.
- Request ids start at 1 and increase per client. A reply settles exactly one
  waiting Promise; a reply whose id is no longer waiting is ignored.
- `error` is the value the worker caught, transferred by structured cloning. An
  `Error` (including Pyodide's `PythonError`) arrives as an `Error` with the same
  `message`; strings arrive unchanged. Classification happens on the page
  (section 4).
- `coverage` is a diagnostic used only by the E2E harness: the worker replies on
  `port` with its Istanbul counters (`undefined` in production builds, which are
  not instrumented). The worker has its own global scope, so its counters are not
  part of `window.__coverage__`.
- Any other message `type` makes the worker throw. The page receives that, a
  failed worker script load, or a crash as an `error` event on the `Worker`; the
  client then fails every waiting request with
  `Error('The configuration engine worker failed: ...')`. A method request
  rejects with it classified as usual; `ready` rejects with that `Error` itself.
  The worker keeps serving later requests if it is still alive.

### 1.4 Ordering, Concurrency, and Cancellation

The worker runs one Python call at a time. Each dispatch waits for bootstrap and
then calls Python synchronously, so requests execute strictly in the order they
were posted and their Promises settle in that order. Python work never runs on
the page thread; the page keeps rendering and handling input while a request is
in flight.

There is no request-level abort message. A Python call cannot be interrupted
inside the worker without `SharedArrayBuffer` (which needs cross-origin
isolation the custom protocol does not provide), and terminating and recreating
the worker would cost a full Pyodide bootstrap — several seconds, longer than
any single engine call. Callers therefore cancel by discarding results:

- store revisions drop results of loads and validations that were superseded
  (section 5.1 of the architecture guide);
- `updateLoadSchema` / `setActiveVm` discard a derived PCI list when the Board or
  document changed while it was computed;
- the save pipeline abandons a save whose workspace was reset or replaced before
  defaults were populated, without writing anything.

`dispose()` is the only teardown. It calls `Worker.terminate()`, rejects every
waiting request (and `ready`, if still pending) with
`Error('The configuration engine has been disposed.')`, and makes later requests
reject immediately without posting.

## 2. Wire Protocol

### 2.1 Methods, Payloads, and Raw Results

In this table, `scenarioJsonSchema` is a JSON **string** automatically injected
by `PyodideClient`; all other XML fields are also strings.

| method | Payload fields | Raw dispatcher result | Description |
| --- | --- | --- | --- |
| `loadBoard` | `board`, `path`, `scenarioJsonSchema` | JSON object | Generates dynamic form schemas and extracts Board/CAT information |
| `loadScenario` | `scenario`, `scenarioJsonSchema` | JSON object | Converts XML to a dictionary and corrects array and integer fields using the schema |
| `validateBoardStructure` | `board` | text | Joins multiple structural errors with two newlines; internal exceptions also become text |
| `validateScenarioStructure` | `scenario` | text | Empty text means success; internal exceptions also become text |
| `validateScenario` | `board`, `scenario` | JSON object | Returns separate syntactic and semantic error groups |
| `generateLaunchScript` | `board`, `scenario` | JSON object | Keys are script filenames and values are complete script text |
| `populateDefaultValues` | `scenario`, `scenarioJsonSchema` | JSON object | Returns XML and JSON representations after default population |
| `generateConfigSummary` | `board`, `scenario` | text | Returns complete `config_summary.rst` content |
| `updateSchema` | `board`, `scenario` | JSON array | Here `scenario` is a `string[]` of PCI devices in use, not XML; returns unassigned devices |

`updateSchema` is decoded as JSON like the other JSON methods. There is no
legacy plaintext variant in the current TypeScript API.

### 2.2 Schema Injection

Only these methods belong to `SCHEMA_METHODS`:

```text
loadBoard · loadScenario · populateDefaultValues
```

When one of these payloads does not define `scenarioJsonSchema`, the client
calls the required provider supplied to the `PyodideClient` constructor. The
provider in `main.js` returns the serialized schema captured during startup.
Injection and JSON serialization happen on the page before the request is
posted, so a provider failure rejects without contacting the worker. There is
no `configureScenarioJsonSchema` fallback and no
`window.__dynamic__load__scenario__from__pyodide__()` callback. The other six
methods do not automatically receive a schema.

The supported generated frontend input is `generated/scenario.json`, produced
by `scenario_config/jsonschema/converter.py` and imported directly by `main.js`.
No schema copy under `build/assets/` is a supported generator output or
alternative protocol input.

### 2.3 Raw Response Shapes

These shapes are the Python/wire representations before the limited DTO mapping
described in section 3:

```ts
// loadBoard
{
    scenarioJSONSchema: Record<string, any>,
    boardInfo: {
        name: string,
        content: string,
        CAT_INFO: any[],
        BIOS_INFO: string,
        BASE_BOARD_INFO: string,
        // Additional fields may pass through.
    }
}

// loadScenario
{ 'acrn-config': ScenarioDoc }

// populateDefaultValues
{ xml: string, json: { 'acrn-config': ScenarioDoc } }

// validateScenario
{
    syntactic_errors: Array<Record<string, any>>,
    semantic_errors: Array<Record<string, any>>
}

// generateLaunchScript
Record<string, string>

// updateSchema
string[]
```

The two structural-validation methods return plain text. Python validators and
generators do not share a JSON error DTO.

## 3. EnginePort and DTOs

### 3.1 Public Interface

`EnginePort` exposes all nine operations directly:

```ts
interface EnginePort {
    loadBoard(req: LoadBoardRequest): Promise<LoadBoardResult>
    loadScenario(req: XmlRequest): Promise<ScenarioDoc>
    validateBoardStructure(req: XmlRequest): Promise<string>
    validateScenarioStructure(req: XmlRequest): Promise<string>
    populateDefaults(req: XmlRequest): Promise<PopulateDefaultsResult>
    validate(req: ValidationRequest): Promise<ValidationReport>
    deriveSchema(req: DeriveSchemaRequest): Promise<string[]>
    generateConfigSummary(req: ArtifactRequest): Promise<string>
    generateLaunchScript(req: ArtifactRequest): Promise<Record<string, string>>
    dispose(): Promise<void>
}
```

The request types are:

```ts
interface XmlRequest { xml: string }
interface LoadBoardRequest extends XmlRequest { path: string }
interface ValidationRequest { boardXml: string; scenarioXml: string }
interface DeriveSchemaRequest { boardXml: string; used: string[] }
interface ArtifactRequest { boardXml: string; scenarioXml: string }
```

### 3.2 DTO Definitions

```ts
type ScenarioDoc = Record<string, any>

interface BoardInfo {
    name: string
    content: string
    CAT_INFO: any[]
    BIOS_INFO: string
    BASE_BOARD_INFO: string
    [key: string]: any
}

interface LoadBoardResult {
    scenarioJSONSchema: Record<string, any>
    boardInfo: BoardInfo
}

interface PopulateDefaultsResult {
    xml: string
    json: {
        'acrn-config': ScenarioDoc
        [key: string]: any
    }
    [key: string]: any
}

interface Issue {
    paths: string[]
    message: string
    code?: string
    source?: string
    [key: string]: any
}

interface ValidationReport {
    syntactic_errors: Issue[]
    semantic_errors: Issue[]
    [key: string]: any
}
```

These types intentionally retain `any` and index signatures where Python
provides extensible dictionaries. They are adaptation boundaries, not generated
XML Schema types. `ValidationReport` uses the same snake-case groups and issue
`paths` consumed by `domain/validation/mapErrors.ts`; there is no second
camel-case validation DTO.

### 3.3 Method Mapping

| EnginePort method | Wire method | DTO handling |
| --- | --- | --- |
| `loadBoard({xml, path})` | `loadBoard` | Maps `xml` to `board` and resolves to `LoadBoardResult` directly |
| `loadScenario({xml})` | `loadScenario` | Resolves to `result['acrn-config']`, falling back to the entire result when that key is absent |
| `validateBoardStructure({xml})` | `validateBoardStructure` | Maps `xml` to `board` and resolves to text |
| `validateScenarioStructure({xml})` | `validateScenarioStructure` | Maps `xml` to `scenario` and resolves to text |
| `populateDefaults({xml})` | `populateDefaultValues` | Maps `xml` to `scenario` and resolves to the complete `{xml, json}` object |
| `validate({boardXml, scenarioXml})` | `validateScenario` | Maps to `board` / `scenario` and resolves to `syntactic_errors` / `semantic_errors` without renaming or normalizing issues |
| `deriveSchema({boardXml, used})` | `updateSchema` | Maps `used` to wire field `scenario` and resolves to `string[]` |
| `generateConfigSummary({boardXml, scenarioXml})` | `generateConfigSummary` | Maps to `board` / `scenario` and resolves to summary text |
| `generateLaunchScript({boardXml, scenarioXml})` | `generateLaunchScript` | Maps to `board` / `scenario` and resolves to `Record<string, string>` |
| `dispose()` | None | Terminates the worker (section 1.4) |

## 4. Error Contract

### 4.1 EngineError

```ts
type EngineErrorKind = 'structure' | 'validation' | 'runtime' | 'io'

class EngineError extends Error {
    readonly kind: EngineErrorKind
    readonly method?: string
    readonly cause?: unknown
}
```

Every method request rejects with an `EngineError` (`ready` is the exception;
see the worker failure above). `name` is always
`EngineError`. `method` records the wire method of the request, and `cause`
retains the failure as received on the page: the structured clone of the
worker-side exception, a page-side exception (schema provider, JSON decoding),
or the worker-failure/disposal `Error`. If `toEngineError` receives an
`EngineError`, it returns that object unchanged.

### 4.2 Classification Rules

The page infers classification from method name and exception message in this
priority order:

| kind | Condition |
| --- | --- |
| `io` | The message matches standalone `IOError`, `OSError`, `FileNotFoundError`, or `PermissionError` |
| `validation` | Not `io`, and the method is `validateScenario` |
| `structure` | Neither condition above applies, and the method is `validateBoardStructure` or `validateScenarioStructure` |
| `runtime` | All other exceptions, including JSON parsing, unknown methods, missing fields, ordinary Python exceptions, worker failures, and disposal |

These are TypeScript classifications, not structured error codes returned by
Python. Because structured cloning keeps an exception's `message`, the same
Python exception is classified exactly as it was before the worker boundary
existed. Configuration errors normally appear in arrays within a successful
`validateScenario` result. Exceptions caught inside structural-validation
functions become nonempty text. Callers therefore handle rejected Promises as
well as successful results containing errors.

## 5. Python Dispatch Registry

At module load, `acrn_configurator_engine.dispatch` imports the nine
implementations and registers payload adapters in `METHOD_REGISTRY`:

| Registered name | Implementation called by the adapter |
| --- | --- |
| `loadBoard` | `load_board.main(board, path, scenarioJsonSchema)` |
| `loadScenario` | `load_scenario.main(scenario, scenarioJsonSchema)` |
| `validateBoardStructure` | `validate_board_structure.main(board)` |
| `validateScenarioStructure` | `validate_scenario_structure.main(scenario)` |
| `validateScenario` | `validate_scenario.main(board, scenario)` |
| `generateLaunchScript` | `generate_launch_script.main(board, scenario)` |
| `populateDefaultValues` | `populate_default_values.main(scenario, scenarioJsonSchema)` |
| `generateConfigSummary` | `generate_config_summary.main(board, scenario)` |
| `updateSchema` | `update_schema.main(board, scenario)` |

The dispatcher has only these rules:

1. Parse a string payload with `json.loads`;
2. Throw `TypeError('Engine payload must be a JSON object.')` when the result is
   not a `dict`;
3. Throw `ValueError('Unknown engine method: ...')` for an unregistered method;
4. Return the registered handler's result without serializing it again or
   catching implementation exceptions.

Dynamic-enum sorting in `load_board.py` uses the `SORT_KEY_FUNCTIONS` allowlist
instead of `eval`. Schemas enter Python through payloads, so Python modules do
not import a JavaScript schema getter.

## 6. Lifecycle, Bootstrap, and Python Distributions

`bootstrapPyodide()` runs inside the worker. It loads the runtime from
`/third-party/pyodide/`, loads the Pyodide packages `micropip`, `lxml`, and
`beautifulsoup4`, and then installs the xmltodict 0.12.0, elementpath 4.8.0,
defusedxml 0.7.1, and xmlschema 3.4.5 wheels from `/third-party/` with
`deps=False`, so no request reaches an external package index. It returns the
initialized runtime to the engine host; nothing is assigned to a global.

The two Configurator Python distributions are built and staged independently:

1. `acrn_config_tools-3.0-py3-none-any.whl`, built from `misc/config_tools`;
2. `acrn_configurator_engine-0.1.0-py3-none-any.whl`, built from
   `engine/python` and imported as `acrn_configurator_engine.dispatch`.

`scripts/third_party_manager.py install` stages both wheels under
`public/third-party/`. Bootstrap installs the parent first and engine second
from local `/third-party/` URLs with `deps=False` for both private-wheel
`micropip` calls. Neither private wheel is resolved from a public package index.
The engine distribution declares its own package metadata and dependency on
`acrn-config-tools==3.0`; independent distribution does not mean the engine is
functionally independent of that parent library.

Before application mount, `main.js` selects the Tauri/WebMock platform, creates
the `PyodideClient` (which starts the worker), awaits `client.ready`, wraps the
client in `PyodideEngine`, installs it through `createServicePlugin`, and
initializes the workspace store. The worker lives as long as the page unless
`dispose()` terminates it.

## 7. Adding or Changing a Method

1. Decide and test the wire payload and raw return format first.
2. Implement the Python operation and its `dispatch.py` adapter. Required fields
   use explicit indexing so missing fields follow the existing exception path.
3. Add the method to `ENGINE_RESPONSE_FORMATS` and, only when needed,
   `SCHEMA_METHODS`. The worker host needs no change: it forwards every
   `dispatch` message to Python.
4. Add request/response DTOs and a Promise-returning method to `EnginePort` and
   map them in `PyodideEngine`. Do not make features parse private Python result
   structures.
5. Extend `tests/frontend/engine/pyodide.spec.ts` (it connects the client to the
   real host through an in-process structured-clone channel), Python engine
   tests, and any necessary integration/E2E tests.

Do not introduce a positional compatibility API, browser-global runtime, or
JavaScript callback imported by Python, and do not call Pyodide on the page
thread.

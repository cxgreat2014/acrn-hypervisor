# Configurator Engine Protocol

This document describes the implemented protocol in:

- `src/engine/types.ts`
- `src/engine/pyodide/{client,protocol,bootstrap}.ts`
- `engine/python/src/acrn_configurator_engine/dispatch.py` and its nine
  registered operations

It does not describe a Worker RPC or a compatibility facade.

## 1. Invocation Model

### 1.1 Two Layers

| Layer | Purpose | Current behavior |
| --- | --- | --- |
| `EnginePort` / `PyodideEngine` | Application-facing DTO interface | Nine operational methods return DTOs synchronously; `dispose()` is an asynchronous no-op |
| `PyodideClient` | Wire-protocol adapter | Injects schemas, serializes payloads, invokes the Python dispatcher, and parses each method's string result synchronously |

Stores and features receive `EnginePort` through the Pinia service plugin. There
is no `PythonObject` or `Configurator` facade and no positional `json` /
`plaintext` API. The underlying call is equivalent to:

```ts
const dispatcher = runtime.pyimport('acrn_configurator_engine.dispatch')
const resultText = dispatcher.dispatch(method, JSON.stringify(payload))
```

`runtime` comes from the provider passed to `PyodideClient` by `main.js`; it is
not read from `window.pyodide`. Python's `dispatch(method, payload)` accepts a
JSON string or an already parsed `dict`, but the TypeScript client always sends
a JSON string. The result is not a `{result, error}` envelope. Each method
returns text or serialized JSON according to `ENGINE_RESPONSE_FORMATS`.

The protocol has no request ID, cancellation marker, timeout, version
negotiation, or structured error response. Store revisions only prevent stale
results from being applied; they do not interrupt Python execution.

### 1.2 Synchronous Execution

`PyodideClient.request<T>()` returns `T`, not `Promise<T>`. It directly executes
`pyimport(...).dispatch(...)` and either returns the decoded value or throws an
`EngineError`. All nine `PyodideEngine` operational methods are likewise
synchronous.

Store actions and the save pipeline may be `async` because they await native
filesystem operations or other asynchronous port methods. That does not move
Python work off the page thread. `generateConfigSummary` and
`generateLaunchScript` are separate engine calls; the save pipeline invokes the
latter only after validation and summary generation succeed.

`dispose(): Promise<void>` is the only asynchronous engine method. It currently
performs no teardown because the runtime has page lifetime.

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
There is no `configureScenarioJsonSchema` fallback and no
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
    loadBoard(req: LoadBoardRequest): LoadBoardResult
    loadScenario(req: XmlRequest): ScenarioDoc
    validateBoardStructure(req: XmlRequest): string
    validateScenarioStructure(req: XmlRequest): string
    populateDefaults(req: XmlRequest): PopulateDefaultsResult
    validate(req: ValidationRequest): ValidationReport
    deriveSchema(req: DeriveSchemaRequest): string[]
    generateConfigSummary(req: ArtifactRequest): string
    generateLaunchScript(req: ArtifactRequest): Record<string, string>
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
| `loadBoard({xml, path})` | `loadBoard` | Maps `xml` to `board` and returns `LoadBoardResult` directly |
| `loadScenario({xml})` | `loadScenario` | Returns `result['acrn-config']`, falling back to the entire result when that key is absent |
| `validateBoardStructure({xml})` | `validateBoardStructure` | Maps `xml` to `board` and returns text |
| `validateScenarioStructure({xml})` | `validateScenarioStructure` | Maps `xml` to `scenario` and returns text |
| `populateDefaults({xml})` | `populateDefaultValues` | Maps `xml` to `scenario` and returns the complete `{xml, json}` object |
| `validate({boardXml, scenarioXml})` | `validateScenario` | Maps to `board` / `scenario` and returns `syntactic_errors` / `semantic_errors` without renaming or normalizing issues |
| `deriveSchema({boardXml, used})` | `updateSchema` | Maps `used` to wire field `scenario` and returns `string[]` |
| `generateConfigSummary({boardXml, scenarioXml})` | `generateConfigSummary` | Maps to `board` / `scenario` and returns summary text |
| `generateLaunchScript({boardXml, scenarioXml})` | `generateLaunchScript` | Maps to `board` / `scenario` and returns `Record<string, string>` |
| `dispose()` | None | No-op; page lifecycle owns Pyodide |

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

`name` is always `EngineError`. `method` records the wire method that raised the
exception, and `cause` retains the original exception. If `toEngineError`
receives an `EngineError`, it returns that object unchanged.

### 4.2 Classification Rules

TypeScript infers classification from method name and exception text in this
priority order:

| kind | Condition |
| --- | --- |
| `io` | The message matches standalone `IOError`, `OSError`, `FileNotFoundError`, or `PermissionError` |
| `validation` | Not `io`, and the method is `validateScenario` |
| `structure` | Neither condition above applies, and the method is `validateBoardStructure` or `validateScenarioStructure` |
| `runtime` | All other exceptions, including JSON parsing, unknown methods, missing fields, and ordinary Python exceptions |

These are TypeScript classifications, not structured error codes returned by
Python. Configuration errors normally appear in arrays within a successful
`validateScenario` result. Exceptions caught inside structural-validation
functions become nonempty text. Because calls are synchronous, callers handle
thrown exceptions as well as successful results containing errors; they do not
wait for rejected engine Promises.

## 5. Python Dispatch Registry

At module load, `acrn_configurator_engine.dispatch` imports the nine
implementations and registers payload adapters in `METHOD_REGISTRY`:

| Registered name | Implementation called by the adapter |
| --- | --- |
| `loadBoard` | `loadBoard.main(board, path, scenarioJsonSchema)` |
| `loadScenario` | `loadScenario.main(scenario, scenarioJsonSchema)` |
| `validateBoardStructure` | `validateBoardStructure.main(board)` |
| `validateScenarioStructure` | `validateScenarioStructure.main(scenario)` |
| `validateScenario` | `validateScenario.main(board, scenario)` |
| `generateLaunchScript` | `generateLaunchScript.main(board, scenario)` |
| `populateDefaultValues` | `populateDefaultValues.main(scenario, scenarioJsonSchema)` |
| `generateConfigSummary` | `generateConfigSummary.main(board, scenario)` |
| `updateSchema` | `updateSchema.main(board, scenario)` |

The dispatcher has only these rules:

1. Parse a string payload with `json.loads`;
2. Throw `TypeError('Engine payload must be a JSON object.')` when the result is
   not a `dict`;
3. Throw `ValueError('Unknown engine method: ...')` for an unregistered method;
4. Return the registered handler's result without serializing it again or
   catching implementation exceptions.

Dynamic-enum sorting in `loadBoard.py` uses the `SORT_KEY_FUNCTIONS` allowlist
instead of `eval`. Schemas enter Python through payloads, so Python modules do
not import a JavaScript schema getter.

## 6. Lifecycle, Bootstrap, and Python Distributions

`bootstrapPyodide()` loads the runtime from `/third-party/pyodide/`, installs
`micropip`, `lxml`, and `beautifulsoup4`, and then installs xmltodict,
elementpath, defusedxml, and xmlschema. It returns the initialized runtime to
`main.js`; it does not assign `window.pyodide`.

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

Before application mount, `main.js` selects the Tauri/WebMock platform, awaits
bootstrap, constructs the client and engine, installs them through
`createServicePlugin`, and initializes the workspace store. `dispose()` does not
unload packages, release the runtime, or cancel work.

## 7. Adding or Changing a Method

1. Decide and test the wire payload and raw return format first.
2. Implement the Python operation and its `dispatch.py` adapter. Required fields
   use explicit indexing so missing fields follow the existing exception path.
3. Add the method to `ENGINE_RESPONSE_FORMATS` and, only when needed,
   `SCHEMA_METHODS`.
4. Add synchronous request/response DTOs to `EnginePort` and map them in
   `PyodideEngine`. Do not make features parse private Python result structures.
5. Extend `tests/frontend/engine/pyodide.spec.ts`, Python engine tests, and any
   necessary integration/E2E tests.

Do not introduce a positional compatibility API, browser-global runtime, or
JavaScript callback imported by Python. A future Worker protocol must be
specified separately; the current synchronous DTO contract must not be described
as asynchronous RPC.

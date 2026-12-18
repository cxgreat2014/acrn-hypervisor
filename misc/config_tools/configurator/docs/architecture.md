# ACRN Configurator Architecture

This document describes the modularized implementation on the
`refine_configurator` branch. For the completed design history and remaining
engineering work, see the [refactoring plan](./refactoring-plan.md). For the
exact engine calls and DTOs, see the [engine protocol](./engine-protocol.md).

## 1. Single Application and Layering

The Configurator is one Vue 3 + Pyodide + Tauri 2 application rooted at
`misc/config_tools/configurator/`. The former `packages/configurator/`
application directory is gone. Yarn workspaces remain only for the vendored
form-library packages under `third_party/vue-json-schema-form/`; they are not
separate Configurator applications.

```text
features/ and components/    Pages, dialogs, forms, fields, and shared chrome
              │              Render Pinia state and invoke store actions or
              │              injected platform services
              ▼
stores/                     scenario · validation · workspace (Pinia)
              │              Orchestrate editing, validation, and persistence
              ▼
domain/                     Scenario, CAT, references, schema, validation,
              │              and save-pipeline rules
              ▼
engine/ + platform/         EnginePort / PyodideEngine; filesystem, dialog,
              │             history, window, and path ports
              ▼ (Web Worker messages)   ▼
engine/python/ (Python,     Tauri commands → AppState / config / fsutil
in the engine worker)
```

The old `Configurator` and `PythonObject` facades, `window.configurator`, the
JavaScript schema getter used by Python, `window.pyodide`, `window.systemInfo`,
and `window.isDev` are not part of this architecture. Do not add new callers for
them. Runtime and native capabilities enter through explicit services instead.

## 2. Current Directory Layout

```text
misc/config_tools/configurator/
├── index.html                 # Single Vite application entry
├── package.json               # App scripts and dependencies
├── src/
│   ├── main.js                # Composition root; no business rules
│   ├── App.vue / router.js    # Root component and feature routes
│   ├── features/
│   │   ├── welcome/           # New and existing working-folder flows
│   │   └── configuration/
│   │       ├── Config.vue     # Configuration page and save presentation
│   │       ├── board/         # Board selection and import
│   │       ├── scenario/      # Scenario create/import and save dialog
│   │       └── editor/        # ConfigForm, TabBox, and fields/
│   ├── components/common/     # Banner, ControlBar, Footer, BusyOverlay
│   ├── stores/
│   │   ├── services.ts        # Pinia plugin for $engine and $platform
│   │   ├── scenario.ts        # Board/Scenario, editing, CAT, validation, save
│   │   ├── validation.ts      # Mapped errors and stale-response control
│   │   └── workspace.ts       # Home path and three history types
│   ├── domain/
│   │   ├── scenario/          # Scenario creation, VM factory, XML conversion
│   │   ├── cat/               # View derivation, switch correction, masks,
│   │   │                      # and CACHE_REGION write-back
│   │   ├── references/        # VM-name reference rules and propagation
│   │   ├── schema/            # HV/VM selection and dynamic PCI enums
│   │   ├── validation/        # Engine issue paths to VM/field mapping
│   │   └── artifacts/         # Renumbering, defaults, save pipeline, cleanup
│   ├── engine/
│   │   ├── types.ts           # Asynchronous EnginePort, DTOs, EngineError
│   │   └── pyodide/           # Page client and wire protocol; worker entry,
│   │                          # engine host, and Pyodide bootstrap
│   ├── platform/
│   │   ├── types.ts           # Fs/Dialog/History/Window/Platform ports
│   │   ├── path.ts            # Shared path and home-directory helpers
│   │   ├── tauri.ts           # Tauri invoke, dialog, and window adapters
│   │   └── webMock.ts         # Browser filesystem, history, and IPC mock
│   └── lib/json2xml.js        # XML serialization utility
├── generated/scenario.json    # Supported generated frontend JSON Schema
├── engine/python/
│   ├── pyproject.toml         # Independent acrn-configurator-engine 0.1.0
│   ├── src/acrn_configurator_engine/
│   │                          # Nine implementations and dispatch registry
│   └── tests/                 # Native engine and golden-artifact tests
├── scripts/third_party_manager.py
│                              # Vendored assets and local-wheel staging
├── third_party/               # Vendored upstream sources; not build output
├── public/third-party/        # Generated assets served at /third-party/
└── src-tauri/src/
    ├── main.rs                # Builder, managed AppState, command registry
    ├── commands/              # fs, history, workspace
    ├── state.rs               # AppState (config, filesystem scopes, E2E dialog)
    ├── scopes.rs              # FsScopes: approved workspaces and granted files
    ├── config.rs              # UserConfig and corrupt-config protection
    ├── fsutil.rs              # Atomic replacement and directory traversal
    └── error.rs               # CommandError {code, message}; CommandResult<T>
```

`ConfigForm.vue` is the wrapper around `@lljj/vue3-form-naive`; custom fields
live in `src/features/configuration/editor/fields/`. There is no `app/`,
`views/`, `forms/`, `stores/session.ts`, or generated
`types/generated/scenario.d.ts` tree. The only configured source alias is
`@/*` → `src/*`; most imports remain relative.

## 3. Composition Root and Service Injection

`src/main.js` performs startup in this order:

1. Select `createTauriPlatform()` when `window.__TAURI_INTERNALS__` is present;
   otherwise initialize `installWebMock()` with `webMockData.json`.
2. Serialize `generated/scenario.json` and construct a `PyodideClient` with a
   worker factory (`new Worker(new URL('./engine/pyodide/worker.ts',
   import.meta.url), {type: 'module'})`) and a schema provider closure. The
   worker bootstraps Pyodide; `main.js` awaits `client.ready` and wraps the
   client in `PyodideEngine`. Pyodide never runs on the page thread and is not
   installed as a browser global.
3. Bootstrap failures (including a worker that cannot load) reject
   `client.ready`, so the application does not mount without an engine.
4. Register a router guard: entering the `Config` route first calls
   `platform.fs.openWorkingFolder` with the route's working folder and
   returns to `Welcome` when the backend rejects it, so a route parameter
   alone never opens a folder that was not approved.
5. Create Pinia and install `createServicePlugin({engine, platform})`.
6. Install Pinia, BootstrapVue3, naive-ui, and the router on the Vue app.
7. Await `useWorkspaceStore(pinia).initialize()` and mount the app.

The service plugin uses `markRaw` for the engine and platform objects on Pinia
stores. It exposes the same objects as `$engine` and `$platform` on stores and
component properties. Stores and features therefore depend on `EnginePort` and
`PlatformPorts`, not concrete Pyodide or Tauri adapters. Tests use the same
plugin with fake ports.

The supported schema generator output is `generated/scenario.json`, and
`main.js` imports that file directly. No schema copy under `build/assets/` is a
supported input or required build step.

## 4. Dependency Rules

| Layer | May depend on | Must not depend on / notes |
| --- | --- | --- |
| `domain/` | TypeScript and pure utility libraries | No Vue, Pinia, Tauri, Pyodide, form library, features, stores, or concrete engine/platform adapters; asynchronous engine work enters only as injected functions (for example the save-pipeline dependencies) |
| `engine/` | DTOs, Pyodide runtime (worker side only), protocol helpers | No Scenario editing state, DOM access, or save policy; the page side never imports Pyodide |
| `platform/` | Port types, Tauri APIs, browser mocks, path helpers | No CAT/VM/schema business rules; Tauri and WebMock implement the same ports |
| `stores/` | Domain functions and injected engine/platform ports | Orchestrate state without duplicating domain algorithms; check revisions before applying asynchronous results |
| `features/`, `components/` | Stores, domain helpers, props/emit, form libraries, injected platform ports | Keep presentation and interaction stable; do not import concrete Pyodide/Tauri adapters |
| Python `engine/python/src/acrn_configurator_engine/` | `acrn_config_tools` and XML/JSON libraries | Receives schemas in request payloads; does not import JavaScript globals |
| Rust | `commands` → `state` / `config` / `scopes` / `fsutil`; fallible modules → `error` | Shared configuration read-modify-write operations use the managed mutex; fallible functions return `CommandResult<T>` |

ESLint enforces the important domain and adapter boundaries with
`no-restricted-imports` and `import/no-restricted-paths`. Run `yarn lint` after
changing imports.

“Pure function” in `domain/` means no UI, runtime, or filesystem access. Some
functions deliberately mutate the supplied `ScenarioDoc`, including
`renameVm`, `removeVm`, and `assignVmIds`; callers must not assume immutable
snapshots.

## 5. State and Core Data Flows

### 5.1 Scenario Store

`useScenarioStore` owns:

- `board`: `BoardInfo`, including original Board XML, filename, and CAT/BIOS/Base
  Board information;
- `schemas`: Basic/Advanced schemas organized by `HV`, `PreLaunchedVM`,
  `ServiceVM`, and `PostLaunchedVM`;
- `doc`: the current `{hv, vm[]}`; VM selection uses internal `@id`, while names
  are used for display, references, and artifacts;
- `activeVmId`: `-1` for the HV;
- `dirty` and `revision`: edit state and a monotonically increasing version
  of the document; a validation result is applied only if `revision` did not
  change while it ran;
- `loadToken`: incremented when a Board/Scenario file load starts, on `reset`
  and when the Board or Scenario component unmounts (`invalidate`). A load
  drops its result only when its token is no longer current, so editing a
  field while a file loads does not cancel the import;
- `userEditRevision` and `editsDuringSave`: real user edits (no-op form
  refreshes are filtered out) before and during a save, used to stop a save
  whose snapshot no longer matches the document.

The main getters are `activeVm`, `activeSchema`, `activeFormData`,
`vmsByLoadOrder`, and `vmNames`. Schema selection and dynamic PCI enums are
derived in `domain/schema/`; the store obtains currently available PCI devices
through `$engine.deriveSchema`.

The scenario and validation stores use independent revisions, and workspace
history types have separate revisions. These guards discard stale asynchronous
filesystem, engine, or store results. They are how callers cancel engine work:
the worker still finishes a superseded Python call, but its result is dropped
(see [engine protocol](./engine-protocol.md) section 1.4). The worker's own
request ids only match replies to requests.

`pendingLoads` counts Board/Scenario file loads in flight and drives the
loading overlay.

### 5.2 Loading and Editing

1. Board loading goes through `scenarioStore.loadBoardFromFile`: asynchronous
   filesystem read, structural validation and `loadBoard` in the engine worker,
   then revision checks before the feature copies the Board and updates state.
2. Scenario loading goes through `scenarioStore.loadFromFile`, which performs
   structural validation, `loadScenario`, `load`, and initial validation. Newly
   created and imported documents enter through `load` / `importScenario`.
   `load` clears the validation errors of the previous document. If the user
   edits the document while it is being validated, the outdated result is
   dropped and the store validates the current document again once edits
   pause for `REVALIDATION_DELAY_MS` (after a running save, which validates
   the document it writes).
3. Form changes call `updateActiveForm`. The store replaces HV/VM data by `@id`,
   repairs VM-name references, applies the RTVM `real_time_vcpu` correction, and
   updates the active PCI schema.
   Switching tabs (`setActiveVm`) and adding a VM (`addVm`) are asynchronous:
   the store first asks the engine for the unassigned PCI devices and then
   changes the active VM and its schema together. If the Board or document is
   replaced meanwhile, the derived list and the switch are discarded.
4. Deleting a VM first removes references to every deleted name. Deleting the
   Service VM also deletes its Post-launched VMs, preserving existing behavior.

### 5.3 CAT

`doc.hv.CACHE_REGION` is the editing data source. The former `CATDB` and `Proxy`
side-channel have been removed.

- `deriveCatView` derives `regions`, `summary`, and `errorMsg` from Board CAT
  capabilities, schemas, CPU affinity, and the Scenario;
- `correctSwitches` returns RDT/CDP/VCAT switch corrections, and the store
  explicitly writes them to the document;
- `setClosMask` writes one mask through immutable allocation/policy updates,
  marks the document dirty and increments `revision`;
- `hexToRange` / `rangeToHex` retain legacy truncation, padding, and
  noncontiguous-bit compression behavior, locked by snapshot tests;
- saving still calls `buildCacheRegion(this.getCatView())` to normalize
  `CACHE_REGION` before default population;
- `CAT.vue` explicitly rebuilds its read-only view through `updateCatInfo()` and
  watches `scenarioStore.revision`. Switch values key the native checkboxes so
  WebKit recreates them after a prevented default click;
- native confirmation goes through `$platform.dialog.confirm`. Operation
  sequence checks prevent delayed callbacks from writing to an unmounted form.

Use explicit view models, watchers, or keys for reactivity. Do not introduce
semantically empty reads such as `void this.someRevision`.

### 5.4 Save Pipeline

`runSavePipeline` always follows this order:

```text
assignVmIds → populateDefaults → writeScenario → validate
  → configSummary / launchScripts → pruneStaleScripts
```

It returns a `SaveReport` with seven `StepReport` entries, the final Scenario and
XML, launch scripts, validation errors, the current VM ID, and `success`.
`Config.vue` converts that report into the existing dialog text.

The following behavior must be preserved:

- VMs are renumbered in Pre-launched, Service, Post-launched order while
  retaining the current object selection;
- `scenario.xml` is written first, and editable state remains when validation
  fails;
- duplicate VM names or syntactic/semantic errors prevent summary/script updates
  and stale-script cleanup;
- `config_summary.rst` and launch scripts are written only after validation
  succeeds;
- stale `launch*.sh` files are deleted only after all replacement writes succeed;
- with no Post-launched VM, launch-script generation is skipped but stale-script
  cleanup still runs;
- after a step fails, subsequent steps remain `skipped`, with the cause in
  `error` and the failed step's `detail`.

Engine steps (`populateDefaults`, `validate`, summary, and launch-script
generation) are awaited one after another in this order; nothing runs in
parallel. If the workspace is reset or another Scenario is loaded before
defaults are populated, the store abandons the save at `populateDefaults`
without writing any file or replacing the new document. If the document was
edited after the save started and before defaults are populated, the save fails
at the same step with "The Scenario changed while it was being saved", keeps the
edited document and writes nothing. A VM added or removed later fails the save
at the next step that writes a file. Other edits made after that point are not
detected by the store; the editor is inert while a save runs, so the user
interface cannot make them.

While a save runs, `Config.vue` shows a blocking `BusyOverlay`
(`.engine-busy-overlay`, `role="status"`) that stops pointer input to the page
while it keeps rendering; Board/Scenario loads show the same overlay in a
passive, click-through form (`.engine-busy-overlay-passive`). The overlay is
appended after the existing Config markup, so existing selectors and rendering
order are unchanged. The editor container is also `inert` during a save, so
keyboard focus (Tab) cannot reach the form either; it stays dimmed
(`.config-editor-saving`) and `aria-busy`.

## 6. Platform and Native Backend

`PlatformPorts` contains:

- `FsPort`: text read, atomic write, directory list, file deletion, approval
  and opening of a working folder, and path joining;
- `DialogPort`: open and asynchronous confirm;
- `HistoryPort`: read and append WorkingFolder/Board/Scenario history;
- `WindowPort`: minimize, maximize, close, and developer tools;
- `getHome`: retrieve the home directory.

`platform/path.ts` supplies path joining, separator detection, home expansion,
and trailing-separator helpers without importing Tauri. The Tauri adapter uses
native IPC and plugins; WebMock supplies browser equivalents.

The backend manages `AppState {config, fs_scopes}` once at startup; builds with
the `e2e` Cargo feature add an `e2e_dialog` field for the scripted dialogs.
History read-modify-write operations occur under one lock. Filesystem commands
are constrained by a session-only `FsScopes`:

- `workspaces`: user-approved working folders. Their direct children can be
  read, written and removed.
- `files`: exact read-only files chosen through the native file picker or found
  in the Board/Scenario history.

A working folder can be anywhere on the filesystem. It is granted by the native
folder picker, by a typed path followed by a native confirmation, or by the
Rust-owned recent-folder history. Route parameters and arbitrary frontend
strings never grant access on their own: `add_history` records a canonical
path only when this session already grants it (an approved working folder, or
a Board or Scenario file readable through the scopes) or when the history
already holds it, so the history cannot be used to add a grant. A filesystem
root is never a working folder, and `approve_workspace` grants nothing if the
folder no longer resolves to the path its confirmation showed. Working-folder
history entries carry one trailing separator and are deduplicated by the path
they name. Writes and removals are limited to
`scenario.xml`, `config_summary.rst`, `launch*.sh` and `*.board.xml` directly
inside an approved workspace. `acrn_create_dir` no longer exists; missing
working folders are created by `approve_workspace` after confirmation.

`fsutil::write_file` uses a same-directory temporary file, `sync_all`, and atomic
replacement while preserving permissions. Windows uses `MoveFileExW`, and
failures clean up temporary files.

The IPC surface is limited to the scoped filesystem commands (`acrn_read`,
`acrn_write`, `acrn_read_dir`, `acrn_remove_file`), the workspace and dialog
commands (`pick_workspace`, `approve_workspace`, `open_workspace`,
`pick_import_file`), the history commands (`get_history`, `add_history`), `get_home`, and
`open_devtools`. The capability grants only the dialog plugin's
`message` permission; file and folder pickers are the Rust commands above. Release builds compile without developer tools
(`open_devtools` stays registered but does nothing) and apply the Content
Security Policy declared in `src-tauri/tauri.conf.json`. The `e2e_*` commands
and `force_reset`, which clears the history for the WebDriver suite, are
compiled only with the `e2e` Cargo feature (`yarn build:e2e`) and are inert
unless the application is also started with `ACRN_CONFIGURATOR_E2E=1`. Such a
run also reads its config directory from `ACRN_CONFIGURATOR_CONFIG_DIR` when
that is set, so the Windows suite never touches the user's roaming profile;
release builds always use the platform config directory.

### 6.1 Command Error Contract

Every fallible command returns `CommandResult<T> = Result<T, CommandError>`
(`src-tauri/src/error.rs`). `CommandError` serializes as
`{"code": "<snake_case>", "message": "<text>"}`. The `message` is the exact
text the command reported before the structured migration, and `Display`
prints only that message, so logs and UI text are unchanged. The codes are a
stable contract; add a variant instead of renaming one.

| Code | Raised when |
|------|-------------|
| `outside_workspace` | A read, write, listing, `open_workspace` or `add_history` path is outside every approved working folder, granted file, or recent entry |
| `invalid_artifact_name` | A write or removal names a file other than `scenario.xml`, `config_summary.rst`, `launch*.sh` or `*.board.xml` |
| `invalid_path` | A working-folder path is empty, relative, a filesystem root or unresolvable, or changed while it was being approved; a destination has no file name; `add_history` gets a path that is neither a file nor a directory |
| `not_a_directory` / `not_a_file` | The path exists but has the wrong type |
| `not_approved` | The user declined the native working-folder confirmation |
| `not_found` / `permission_denied` / `io` | An operating-system I/O error, classified by `io::ErrorKind`; the message is the OS error text |
| `config_corrupt` / `config_unavailable` | `config.json` is not valid JSON, or no config/home directory exists (logged at startup only) |
| `config_write_disabled` | History writes are refused to preserve an unreadable `config.json` |
| `lock_poisoned` | A shared `AppState` lock was poisoned by a panicking command |
| `e2e_disabled` | An `e2e_*` command or `force_reset` was called without `ACRN_CONFIGURATOR_E2E=1` |

`src/platform/tauri.ts` routes every `invoke` through one wrapper that rejects
with a `PlatformError` (`src/platform/types.ts`) carrying `code` and `message`.
Tauri's own plain-string rejections, such as an unregistered command or a
capability denial, become `PlatformError` with code `unknown`.
`PlatformError` intentionally does not extend `Error`: its `toString()` returns
the bare message, so `${error}` alerts and save-step details display the same
text as before. Callers may branch on `error.code`; no UI code does so yet.
The web mock (`src/platform/webMock.ts`) still rejects with ordinary `Error`
objects.

## 7. Extension Guides

### 7.1 Add a VM Reference Rule

Use this process for fields that store VM names, must follow renames, and must
be cleaned up when a VM is deleted.

1. Add a rule to `VM_NAME_REFERENCES` in `src/domain/references/graph.ts`:

   ```ts
   {
       path: 'hv.SOME_CONTAINER.SOME_LIST[].SOME_ITEM[].VM_NAME',
       onRemove: 'drop-entry'
   }
   ```

   `[]` marks array segments, and the leaf contains the name. Existing
   `onRemove` values are `drop-entry` and `drop-connection`.
   `pruneWhen: 'fewer-than-2-siblings'` is specific to IVSHMEM cleanup; inspect
   and extend `rename.ts` before applying it to another structure.
2. Add rename, deletion, missing-reference, and array-item tests to
   `tests/frontend/domain/references.spec.ts`. Inspect
   `tests/frontend/golden/vm-references.spec.js` when snapshots are affected;
   do not change legacy semantics merely because another behavior seems better.
3. No new rename branch is needed in `Config.vue`: `updateActiveForm` and
   `scenarioStore.removeVm` already invoke the reference functions.
4. For non-string references, cross-VM IDs, or different deletion semantics,
   extend `RefRule` and traversal before adding a rule.
5. Launch-script filenames are not managed by this table; save regeneration and
   `pruneStaleLaunchScripts` keep them consistent.

Run the relevant domain/golden tests, the full Vitest suite, and native E2E for
UI-visible changes. Do not modify XML schemas or artifact formats to accommodate
a reference rule.

### 7.2 Add a Custom Form Field

1. Create the `.vue` file under
   `src/features/configuration/editor/fields/`.
2. Spread `fieldProps` according to the existing field contract. Use the form
   library's `rootSchema`, `schema`, `uiSchema`, `rootFormData`, and
   `curNodePath`; read with `vueUtils.getPathVal` and write with `setPathVal`.
   `rootFormData` is the form library's editing copy, so do not assume in-place
   nested Pinia mutations refresh an already mounted form.
3. Use Pinia `mapStores(useScenarioStore)` for cross-VM names, current schemas,
   or CAT actions. Put independently testable derivations in `domain/`.
4. Import the field in `features/configuration/editor/ConfigForm.vue` and set
   `ui:field` at the appropriate path in `uiSchema`, following the existing
   `virtio_devices` and `FEATURES.IVSHMEM` registrations.
5. Preserve template hierarchy, rendering order, class/id values, and
   interactions. In particular, retain E2E selectors such as `.cpu_affinity`,
   `.VUART_SETTING`, `.IVSH_REGION`, `.virtio_*`, and `.slider-handle`.
6. Add component tests for initialization, item addition/removal, empty values,
   and write-back. Assert both actual control state and store data. Add
   domain/golden and E2E coverage when references or saved artifacts change.

### 7.3 Add an Engine Method

Follow the [engine protocol](./engine-protocol.md) and implement every layer:

1. Add the Python implementation under
   `engine/python/src/acrn_configurator_engine/`. Use `convert_result` for JSON
   results and return text results directly as strings.
2. Add a payload adapter in `dispatch.py` and register it in `METHOD_REGISTRY`.
   Explicitly index required fields; retain existing missing-field and
   unknown-method exception behavior.
3. Register the raw return format in `ENGINE_RESPONSE_FORMATS` in
   `src/engine/pyodide/protocol.ts`. Add the method to `SCHEMA_METHODS` only if
   it requires `scenarioJsonSchema`.
4. Add request/response DTOs and a Promise-returning method to `EnginePort` in
   `src/engine/types.ts`, then map the raw result in `PyodideEngine`. Features
   and stores must consume DTOs rather than private Python structures.
5. Extend `tests/frontend/engine/pyodide.spec.ts`, which connects the client
   to the real worker host through an in-process structured-clone channel with a
   fake dispatcher, for method name, payload, schema injection, parsing, and
   error classification. Add Python tests and integration/E2E coverage as
   appropriate.

All nine operational engine calls run in the engine worker, one at a time in
request order, and return Promises. Callers must `await` them and check their
revision guards before applying a result.

## 8. Verification and Outputs

Run commands from `misc/config_tools/configurator` after completing the README
Python test setup:

```bash
yarn lint
yarn typecheck
yarn format:check
yarn test
yarn test:component
python -m unittest discover -s engine/python/tests -p "test_*.py"
python -m unittest discover -s tests/python -p "test_*.py"
cargo test --manifest-path src-tauri/Cargo.toml
cargo fmt --check --manifest-path src-tauri/Cargo.toml
```

`yarn dev` / `yarn build` are the standard Tauri development/release lifecycles;
`yarn dev:web` / `yarn build:web` run Vite alone. Browser output goes to `dist/`,
and native bundles go to `src-tauri/target/release/bundle/`. A clean native build
must first generate XML Schema resources and `generated/scenario.json`, build
the parent and engine wheels, and stage third-party assets.

Native and browser E2E diagnostics go to `test-results/e2e/`. Unit and E2E
inputs go to `coverage/vitest/`, `coverage/e2e/native-<n>.json` (one for each
native shard; a serial run writes `native.json`), and
`coverage/e2e/browser.json`. Each E2E capture merges the page's
`window.__coverage__` with the engine worker's counters, which the worker
returns for a `coverage` message (`tests/e2e/engineCoverage.js`); the worker
bundle is instrumented through Vite's `worker.plugins`. `scripts/e2e-coverage.cjs` remaps both E2E inputs
once with their embedded source maps into `coverage/e2e/merged.json`, then
writes `coverage/e2e/report/` and a native-only `coverage/e2e/native-report/`.
The combined gate consumes that merged map, writes `coverage/merged/`, and
reports to `coverage/report/`. See the README for the instrumented-build and
`test:coverage` commands.

Changes to the real UI, native IPC, or save flow require a non-instrumented
build (`yarn build:e2e && yarn build:web`) and `yarn test:e2e`, which runs the
native shards and the browser suite in parallel on private displays (see
`scripts/README.md`); use `yarn test:coverage` for the combined coverage
gate. Preserve `scenario.xml`, `config_summary.rst`, and `launch_*.sh` bytes, XML schemas, DOM selectors, and
interactions.

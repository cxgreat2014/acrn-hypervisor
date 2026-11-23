# ACRN Configurator Refactoring Design and Implementation Plan

- Branch: `refine_configurator`
- Baseline: `fix/configurator-tauri2-maintenance` (Tauri 2 migration completed)
- Scope: `misc/config_tools/configurator/` (Vue 3 frontend, Pyodide engine,
  Tauri 2 Rust backend)
- Status: P0–P6 and the single-application modularization implemented; the
  optional P5 performance work is not implemented. The combined Vitest + E2E
  coverage gate and, since 2026-11-23, the standalone E2E gate pass (section 8)

This document records the design, completed implementation phases, and remaining
work. Current development instructions live in [architecture.md](./architecture.md),
[engine-protocol.md](./engine-protocol.md), and the [README](../README.md).
Sections explicitly marked as history describe removed paths and APIs only to
explain the refactor; they are not current usage instructions.

## Implementation Status Overview (2026-11-21)

| Phase | Current status | Main deviations / incomplete items |
| --- | --- | --- |
| P0 safety net | Implemented | Behavior snapshots and save-pipeline tests exist; the engine suite compares every downstream artifact of all 23 bundled samples byte for byte, and native E2E saves `generic_board` shared and hybrid through the UI and compares them with the same goldens |
| P1 platform and engine ports | Implemented | Stores and features use injected ports directly; all nine engine DTO operations are synchronous and still block the page thread |
| P2 domain logic extraction | Implemented | CAT still normalizes and writes back `CACHE_REGION` once before saving |
| P3 Pinia and state management | Implemented | Single app root, feature directories, explicit service injection, lint, formatting, and `vue-tsc` are in place; `strict` is `true` for TypeScript sources (`checkJs` stays `false`), and session/generated-type goals were deliberately not added (section 6) |
| P4 Rust modularization | Core implemented | Managed `AppState`, modules, and locks are in place; errors remain `String`, without thiserror or `{code, message}` |
| P5 performance and experience | Not implemented | No Worker/CSP spike, cancellation, queue/cache, naive-ui consolidation, or undo/redo |
| Architecture and protocol docs | Implemented | Current docs describe the single app root, direct services, synchronous DTOs, actual commands, and remaining integration limitations |
| P6 native E2E and coverage | Implemented | 83 native + 12 browser E2E tests pass; standalone E2E coverage is 97.52/96.30/98.08/97.56 and combined Vitest + E2E coverage 99.44/97.37/99.20/99.43, both above the unchanged 95% gates (2026-11-23, section 8) |

## 1. Historical Pre-P0 Diagnosis (Completed History)

This section records the state that motivated P0–P4. The paths, globals,
facades, and singleton patterns below have been removed or superseded. Do
not use them as current module references or extension instructions.

Code size: approximately 4,000 lines in frontend `src/` (37 files), 600 lines in the Rust backend, and 12 Python modules on the Pyodide side.

| Problem | Evidence | Consequence |
| --- | --- | --- |
| God component owns all business logic | `src/pages/Config.vue`: `saveScenario` (save pipeline), `vmNameChange` (cross-VM reference repair), `translateErrors` (error mapping), `updateLoadSchema` (schema derivation), `assignVMID` (VM renumbering) | Difficult to unit test; every change requires full regression |
| `window` used as dependency injection | `Config.vue` mounted installs `getSchemaData` / `getCurrentFormSchemaData` / `getCurrentScenarioData` / `getBoardData`; `src/lib/acrn.ts` installs `window.configurator`; `src/pyodide.js` installs `__dynamic__load__scenario__from__pyodide__` for Python callbacks | Implicit timing coupling; tests can only mock globals |
| Domain layer depends upward on UI library | CAT classes in `src/lib/acrn.ts` import `vueUtils` from `@lljj/vue3-form-naive` for path reads/writes | Domain logic cannot run independently of the form library |
| Two sources of truth + Proxy side effects | CAT maintains both `CATDB` and `scenario.hv.CACHE_REGION`, with implicit write-back through `Proxy.set`; merging occurs only during save | Unpredictable intermediate state; no reliable dirty checking or undo |
| Synchronous Python calls block | `PythonObject.api()` directly calls `pyimport(...).main(...)` synchronously | UI freezes during validation/generation; no cancellation or concurrency |
| Engine interface based on string conventions | `api('loadBoard', 'json', ...)` dynamically imports and manually calls `JSON.parse` | No typed contract; errors are raw strings |
| No Rust state management; single file | Every command recreates `Configurator::new()` and rereads disk; global `WORKING_FOLDER` duplicates a struct field; all errors are `String` | Read/write races, duplicated semantics, and string-only frontend errors |
| Missing engineering standards | `tsconfig.json` has `strict:false` and legacy `jsx:react`; only one `.ts` file; no ESLint/Prettier; both bootstrap-vue-3 and naive-ui; no Pinia | Type safety is ineffective and styles drift |
| Nonstandard path handling | Frontend uses `this.WorkingFolder + 'scenario.xml'`, depending on a trailing separator; Python uses a `path.replace('\\','/')` workaround | Fragile cross-platform behavior |

### Mandatory Constraints

1. **Byte-identical artifacts**: `scenario.xml`, `config_summary.rst`, and `launch_*.sh` are inputs to downstream ACRN builds.
2. **Existing tests must remain green**: baseline is 8 test files / 36 passing tests.
3. **Save semantics must not change**: write `scenario.xml` first; on validation failure, retain the editable working state and do not generate downstream artifacts; generate `config_summary.rst` and launch scripts only after validation succeeds; remove surplus `launch_*.sh` files; generate no launch scripts when there are no Post-launched VMs.
4. **Do not modify the XML schema or artifact formats**, rewrite UI interaction flows, or replace frameworks.
5. **Keep DOM structure and class/id values stable**: `tests/e2e/configurator.e2e.js` is tightly coupled to existing selectors (`.aTab`, `.cpu_affinity`, `.VUART_SETTING`, `.IVSH_REGION`, `.virtio_console` / `.virtio_network` / `.virtio_input` / `.virtio_gpu`, `.slider-handle`, `#newScenarioModal`, `.modal.show`, and others). Refactoring may move logic and module boundaries, but must not change template structure, class names, IDs, or component rendering order. Any necessary adjustment requires corresponding E2E selector updates and an explanation.
6. **Coverage thresholds**: `test:e2e:coverage` builds instrumented native and browser bundles, runs both E2E suites, merges their source-mapped data, and enforces at least 95% statements/branches/functions/lines for the E2E data alone. `test:coverage` then combines Vitest with the already source-mapped E2E map, requiring at least 95% over `src/**`. `scripts/e2e-coverage.cjs` remaps browser-bundle coordinates once with the source maps embedded in the E2E data; `scripts/coverage.cjs` consumes the merged map without remapping again. No uncovered file is excluded.

---

## 2. Design Principles

1. **Schema as the only source of truth**: `schema/*.xsd` → JSON Schema → TS types / Python models.
2. **Unidirectional data flow**: UI → Store Action → pure domain function → Store State → UI. Engine and filesystem are replaceable ports (interfaces).
3. **Pure functions first**: CAT derivation, schema derivation, error mapping, and rename propagation all become `(input) => output`.
4. **Stable artifacts**: use golden-file comparisons to lock output during refactoring.
5. **Avoid excessive decomposition**: the frontend is small enough for **layers within one package**; do not split it into multiple npm packages or introduce micro-frontends, event buses, or CQRS.

---

## 3. Implemented Architecture

The original target called for `app/`, `views/`, `forms/`, path-specific aliases,
and a session store. The implemented modularization deliberately retains one
small application and uses the actual directories below instead:

```text
src/
  main.js                  # Composition root: platform, engine, Pinia services
  App.vue / router.js      # Root component and routes
  features/
    welcome/               # New/existing configuration flows
    configuration/         # Config, board, scenario, editor, and fields
  components/common/       # Shared application chrome
  domain/
    scenario/              # Creation, VM factory, XML conversion
    references/            # Cross-VM reference integrity
    cat/                   # View derivation, masks, CACHE_REGION conversion
    schema/                # Schema selection and dynamic PCI enums
    validation/            # Error mapping
    artifacts/             # Save pipeline and stale-script cleanup
  engine/
    types.ts               # Synchronous EnginePort + DTOs + EngineError
    pyodide/               # client.ts, bootstrap.ts, protocol.ts
  platform/
    types.ts               # Fs/Dialog/History/Window/Platform ports
    path.ts                # Shared path helpers
    tauri.ts  webMock.ts
  stores/
    services.ts            # $engine / $platform Pinia plugin
    workspace.ts scenario.ts validation.ts
```

`generated/scenario.json` is the supported generated frontend schema. The old
`packages/configurator/` application, `src/lib/acrn.ts`, `src/pyodide.js`, and
legacy `build/assets/scenario.json` input are not current architecture.
`main.js` imports the generated file directly; fresh-checkout verification is
recorded under Remaining Work.

**Hard dependency rule**: `domain` must not import higher-level modules
(`features` / `components` / `stores` / `engine` / `platform`), Vue, Tauri APIs,
Pyodide, or form libraries. Stores and features use injected ports rather than
concrete adapters. ESLint checks these boundaries.

## 4. Implemented Core Contracts

### 4.1 Scenario Store

```ts
interface ScenarioState {
  board: BoardInfo | null        // Includes CAT_INFO and original XML
  schemas: FormSchemas | null    // JSON Schemas returned by the engine
  doc: ScenarioDoc | null        // {hv, vm[]}, the mutable editing document
  activeVmId: VmId               // -1 for HV
  dirty: boolean
  revision: number               // Monotonic stale-response guard
}
```

- VM `@id` is the internal key; name is used for display, references, and XML.
- Form changes route through `updateActiveForm`; rename and deletion propagation
  lives in `domain/references/`.
- Getters/selectors provide `activeSchema`, `vmsByLoadOrder`, `activeVm`, and
  related derived state.
- Scenario, validation, and workspace revisions protect their own asynchronous
  state. They are not engine request IDs and cannot cancel synchronous Python.

### 4.2 Synchronous EnginePort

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

interface ValidationReport {
  syntactic_errors: Issue[]
  semantic_errors: Issue[]
}
interface Issue { paths: string[]; message: string; code?: string }
class EngineError extends Error {
  kind: 'structure' | 'validation' | 'runtime' | 'io'
}
```

- Nine operational methods return DTOs synchronously and throw `EngineError` on
  dispatch/parsing exceptions. Only the no-op `dispose()` returns a Promise.
- `PyodideClient` calls one `dispatch(method, payload)` registry entry and
  decodes the registered text/JSON result.
- The required schema provider is injected by `main.js`; Python receives schema
  JSON in the payload. There is no JavaScript getter imported by Python.
- Dynamic-enum sorting uses an allowlist rather than `eval`.
- The removed `PythonObject`, positional response-format arguments, and
  `generateArtifacts` aggregate are not part of the current interface.

See [engine-protocol.md](./engine-protocol.md) for every request and response.

### 4.3 Platform Ports

`PlatformPorts` includes filesystem, dialog, history, and window ports plus
`getHome`. Filesystem methods remain asynchronous because they cross native IPC;
path joining is synchronous. `main.js` constructs either the Tauri adapter or
WebMock and `createServicePlugin` exposes the same object graph to stores and
components as `$platform`.

This replaces the historical `window.configurator` and global platform
singleton. `platform/path.ts` contains shared helpers; new code must not build
paths with assumptions such as `WorkingFolder + 'scenario.xml'`.

### 4.4 Rust Backend Modularization

```text
src-tauri/src/
  main.rs            # Builder + manage(state) + generate_handler
  error.rs           # CommandResult<T> = Result<T, String>
  state.rs           # AppState {config, workspace} mutexes
  config.rs          # UserConfig I/O and corruption protection
  fsutil.rs          # Atomic replacement and directory traversal
  commands/          # fs.rs, history.rs, workspace.rs
```

Managed state prevents per-command configuration rereads and duplicate working
folder state. History read-modify-write operations share one lock. Existing Rust
semantics remain mandatory: atomic writes leave no temporary files, permissions
are preserved, corrupt configuration is not overwritten, missing fields use
defaults, and Board replacement treats paths literally. Structured
`{code, message}` errors were designed but are not implemented.

## 5. Focused Designs

These are implemented design records. References to pre-refactor components
or methods explain completed history; use section 3 and architecture.md for
current paths and APIs.

### 5.1 CAT Extraction (Implemented History)

The original CAT implementation in the now-removed `src/lib/acrn.ts` was
split into pure domain functions and store actions, **removing all Proxies**:

```ts
// domain/cat/derive.ts — side-effect free; snapshot input, view-model output
deriveCatView(input: { doc; board; schema }): CatView   // { errorMsg, regions[], summary }
// domain/cat/toScenario.ts
buildCacheRegion(view: CatView): CacheRegion | null
// domain/cat/masks.ts
hexToRange(hex: string, max: number): [number, number]
rangeToHex(range: [number, number], max: number): string
```

- Make **`doc.hv.CACHE_REGION` the single source of truth** and remove the `CATDB` shadow array.
- Widget edits dispatch `setClosMask(...)` directly to the document. Saving
  still performs the explicit `buildCacheRegion(getCatView())` normalization
  before default population; there is no implicit Proxy merge.
- Switch correction (RDT/CDP/VCAT mutual exclusion) and CPU-affinity checks become explicit return values; required persisted corrections are performed by store actions instead of implicit Proxy getters.
- Truncation/padding in `hexToRange` is existing behavior and **must be locked by snapshot tests**; do not “fix” it incidentally during refactoring.

### 5.2 Cross-VM Reference Integrity

The current `vmNameChange` handles only IVSHMEM and VUART, while CAT policy `VM` fields and launch-script filenames are two additional implicit references. Replace this with declarative reference rules:

```ts
const VM_NAME_REFERENCES: RefRule[] = [
  { path: 'hv.FEATURES.IVSHMEM.IVSHMEM_REGION[].IVSHMEM_VMS.IVSHMEM_VM[].VM_NAME',
    onRemove: 'drop-entry', pruneWhen: 'fewer-than-2-siblings' },
  { path: 'hv.vuart_connections.vuart_connection[].endpoint[].vm_name',
    onRemove: 'drop-connection' },
  { path: 'hv.CACHE_REGION.CACHE_ALLOCATION[].POLICY[].VM', onRemove: 'drop-entry' },
]
renameVm(doc, oldName, newName)
removeVm(doc, vmName)
```

Adding a reference point should require one table entry rather than another review of the entire component.

### 5.3 Save Pipeline and Validation

Replace `stepDone` counters with an explicit pipeline while **strictly preserving constraint 3 in section 1**:

```text
normalize(assignVmIds) → populateDefaults → writeScenario → validate
  → configSummary → launchScripts → pruneStaleScripts
```

- Return `SaveReport { steps: StepReport[] }`, where `StepReport = { id, status: 'ok'|'failed'|'skipped', detail? }`.
- Generate result-dialog text in the view from the report instead of maintaining `msg` / `errmsg` arrays in the component.
- Isolate validation error mapping in `domain/validation/mapErrors.ts`: `Issue.path` → `{ vmId, fieldPath }`, shared by TabBox badges and field-level messages.
- Schedule validation through the store and use `revision` to discard stale results.

---

## 6. Engineering Standardization

| Item | Implemented state |
| --- | --- |
| TypeScript | New engine/domain/store/platform modules use `.ts`; `yarn typecheck` runs `vue-tsc --noEmit` with `strict: true`. `checkJs` remains `false`: the `.js` files and the JavaScript Options API components would need JSDoc annotations or a TypeScript rewrite first (about 345 additional strict errors when it is enabled) |
| Type generation | `types/generated/scenario.d.ts` was not introduced and is not planned: forms render dynamically from the JSON Schema, and engine DTOs are already explicit adaptation types. No session store is planned either; no user workflow needs one |
| Lint/format | ESLint flat config, `eslint-plugin-vue`, Prettier, and dependency-direction rules are configured; use `yarn lint`, `yarn typecheck`, and `yarn format:check` without repository-wide formatting |
| UI library | Vue 3, BootstrapVue3, and naive-ui remain; no forced widget rewrite |
| Path aliases | Only `@/*` maps to `src/*`; the proposed per-layer aliases were not added |
| Build | `yarn dev` / `yarn build` use Tauri `beforeDevCommand` / `beforeBuildCommand`; `yarn dev:web` / `yarn build:web` run standalone Vite |
| Tests | Domain unit tests, store integration, rendered components, native E2E, and engine/manager Python suites; engine artifact goldens cover every bundled sample and the native save path is checked against them for two samples |
| Documentation | `docs/architecture.md` describes current layers, `docs/engine-protocol.md` the synchronous DTO/wire protocol, and this file the completed history and remaining work |

## 7. Phased Implementation

The phase descriptions and original acceptance criteria below are completed
history unless a phase is explicitly marked not implemented. “Actual
delivery” records the resulting state; it does not revive superseded APIs.

### P0 Safety Net (implemented, with coverage deviations)

- Add golden tests with fixed inputs (shared / hybrid / partitioned, including complex CAT, IVSHMEM, and VUART scenarios), snapshotting `convertScenarioToXML` and save-pipeline artifact plans.
- Add snapshot tests for existing `hexToRange` / `rangeToHex` / `translateErrors` / `vmNameChange` behavior, including seemingly odd behavior.
- Introduce test-directory conventions: `tests/frontend/domain/`, `tests/frontend/golden/`.
- Acceptance: all new tests pass with no regression in the original 36 tests.
- Actual delivery: Scenario XML, CAT mask/view, validation errors, VM-reference snapshots, and save-pipeline unit tests are covered. Byte-level golden comparisons were added later: `engine/python/tests` compares `scenario.xml`, `config_summary.rst`, and every `launch_*.sh` of all 23 bundled samples with files generated by the pre-refactor engine, and the native E2E suite saves `generic_board/shared` and `generic_board/hybrid` through the UI and requires byte-identical `config_summary.rst` and `launch_*.sh` plus a semantically equal `scenario.xml` (`engine/python/tests/golden/README.md`).

### P1 Platform and Engine Port Abstraction (implemented)

- Add `platform/` and `engine/`; turn `src/lib/acrn.ts` into a thin forwarding adapter while temporarily retaining `window.configurator`.
- Unify Python under a `dispatch` entry point, inject schemas as parameters, and remove `eval`.
- Initially wrap synchronous interfaces in Promises with **unchanged behavior**; leave UI freezing to P5.
- Acceptance: all tests pass; add `engine`/`platform` unit tests with mocked Tauri invoke.
- Actual delivery: nine-method Python registry, required schema provider, sort allowlist, synchronous EnginePort DTOs, Tauri/WebMock ports, and unit tests are implemented. Stores and features receive `$engine` / `$platform` through `createServicePlugin`; `lib/acrn.ts`, `PythonObject`, `window.configurator`, and the schema-getter fallback have been removed.

### P2 Domain Logic Extraction (implemented)

- Order: `cat` → `validation/mapErrors` → `references` → `schema/derive` → `artifacts/pipeline`.
- After each extraction, remove the corresponding method from `Config.vue` while keeping golden and existing tests green.
- Acceptance: `Config.vue` no longer implements CAT, reference repair, error mapping, or save-step orchestration; domain modules have independent unit tests.
- Actual delivery: five domain-module groups and independent tests are implemented; components retain only limited forwarding and presentation. To preserve legacy save behavior, the pipeline still normalizes and writes back `CACHE_REGION` through `buildCacheRegion(getCatView())` before default population; save-time merging has not been completely removed.

### P3 Introduce Pinia and Remove Window Globals (implemented)

- Add `scenario` / `workspace` / `validation` stores and migrate components to store reads/writes.
- Remove the four getters such as `window.getSchemaData` and `window.configurator`.
- Use TS for new code and remove `jsx: react`.
- Acceptance: all tests pass; `grep -rn "window\.\(configurator\|getSchemaData\|getCurrentScenarioData\|getBoardData\|getCurrentFormSchemaData\)" src/` returns no matches.
- Actual delivery: three stores, revision-based stale-response protection, and feature integration are complete. The five legacy globals above, `window.pyodide`, the schema-getter fallback, `window.systemInfo`, `window.isDev`, and `jsx: react` have been removed. `main.js` explicitly constructs services and imports `generated/scenario.json`, `stores/services.ts` injects them, features now live under `features/`, and lint/format/typecheck commands are configured. No session store or generated types were added; `strict` was enabled later (section 6) and only the `@/*` alias exists.

### P4 Rust Modularization (core implemented, structured errors incomplete)

- Split files according to 4.4 and introduce `AppState` and structured errors.
- Preserve all existing Rust unit-test semantics.
- Acceptance: `cargo test` passes (retaining the original five test semantics), and `cargo fmt --check` passes.
- Actual delivery: commands/state/config/fsutil are split; shared `AppState`, history write locks, and a single Workspace state are implemented; there are now seven Rust tests. For frontend compatibility, `error.rs` still uses `Result<T, String>` without thiserror or `{code, message}`, so the structured-error goal is incomplete.

### P5 Performance and Experience (not implemented; optional; spike required first)

- Move Pyodide into a Web Worker with request cancellation. Risks: Worker/WASM loading and CSP under the Tauri 2 custom protocol.
- If that is not viable, fall back to a serial task queue, validation-result caching, and a generation overlay.
- Consolidate naive-ui and add undo/redo.
- **P5 is not mandatory on this branch**.
- `PyodideClient.request` and all nine operational DTO methods execute synchronously on the page thread. They provide no cancellation, parallelism, or background execution, and `dispose()` remains an asynchronous no-op.

### Architecture and Protocol Documentation (implemented and synchronized)

- Add `docs/architecture.md`: actual layers, dependency rules, responsibilities and data flows, plus guides for VM references, custom widgets, and engine-method extensions.
- Add `docs/engine-protocol.md`: synchronous EnginePort DTOs, nine wire methods, raw/adapted results, error classification, bootstrap, and the Python dispatch registry.
- Record implementation status, deviations, remaining work, and measured verification in this document.
- Synchronize README, architecture, protocol, plan, and the user tutorial with the single app root, generated schema input, Tauri lifecycle, independent Python distributions, quality commands, output directories, and known integration limitations.

### Remaining Work

1. Verify a genuinely fresh checkout/download and a full `make configurator`
   build now that `src/main.js` consumes `generated/scenario.json` directly. No
   schema copy under `build/assets/` is required; this documentation update did
   not perform that fresh-build verification.
2. Done: byte-level golden comparisons cover all bundled Scenario samples in
   the engine suite, and the native E2E save path is compared with them for
   `generic_board` shared and hybrid. Other samples are saved by the E2E
   round-trip tests without a byte comparison.
3. Verify Windows installer/runtime behavior separately from the Linux-only
   native WebDriver suite. No new Windows or fresh-download verification was
   performed for the documentation synchronization.
4. Decided: TypeScript `strict` is enabled for TypeScript sources. Generated
   schema types and a session store are not implemented (section 6 gives the
   reasons). Enabling `checkJs` remains open until the JavaScript components are
   annotated or converted.
5. Design a Rust structured-error migration that preserves frontend error
   semantics; `Result<T, String>` remains the actual contract.
6. P5 must begin with a Worker/WASM/CSP spike under the Tauri 2 custom protocol;
   if not viable, use a serial queue, caching, and generation overlay.

---

## 8. Verification and Local Environment

The local machine is Windows 11 + WSL Ubuntu 24.04, and the **complete toolchain is installed**. All verification runs inside WSL (`node_modules` contains Linux packages; Windows lacks `@rollup/rollup-win32-x64-msvc`, so do not run `npx`/`yarn` or reinstall with `yarn install` on Windows).

The toolchain uses standard locations (legacy isolated paths are fallback only, as described below):

| Tool | Standard location |
| --- | --- |
| Node 22 / npm | `/usr/local/bin/node` (official tarball installed under `/usr/local`, the standard FHS location; the NodeSource apt repository was unreachable and was not used) |
| Yarn Classic 1.22 | `/usr/local/bin/yarn` (provided by `corepack enable`; the `packageManager` field in `package.json` pins the version) |
| Rust / cargo | rustup defaults under `~/.cargo/bin` and `~/.rustup`; `~/.profile` and `~/.bashrc` source `~/.cargo/env`, making tools available in login shells |
| Cargo build output | Project default `src-tauri/target` (no `CARGO_TARGET_DIR` override) |
| Python venv | `~/.local/acrn-configurator-venv` |
| WebKitWebDriver / tauri-driver | `/usr/bin/WebKitWebDriver`, `/usr/local/bin/tauri-driver` |

Earlier isolated installation directories were removed, reclaiming approximately 4.9 GB: `~/.local/node-v22.14.0`, `~/.local/node-v22.22.2`, `~/.local/acrn-cargo`, `~/.local/acrn-rustup`, `~/.local/acrn-target`, and `~/.local/opt/`. `~/.local/` now retains only `bin`, `share`, and the venv still in use. Standard reinstallation uses the official Node tarball under `/usr/local`, rustup defaults (`~/.cargo` + `~/.rustup`), and `tauri-driver` in `/usr/local/bin`.

Wrapper scripts (installed under `~/.local/bin/`, outside the repository):

```bash
# Frontend unit/component tests (Vitest)
MSYS_NO_PATHCONV=1 wsl -d Ubuntu-24.04 -- bash -lc 'bash ~/.local/bin/acrn-vitest'

# Rust unit tests
MSYS_NO_PATHCONV=1 wsl -d Ubuntu-24.04 -- bash -lc 'bash ~/.local/bin/acrn-cargo-test'

# Run yarn in the configurator directory (corepack, Yarn Classic 1.22)
MSYS_NO_PATHCONV=1 wsl -d Ubuntu-24.04 -- bash -lc 'bash ~/.local/bin/acrn-yarn test'
```

Frontend static checks from `misc/config_tools/configurator`:

```bash
yarn lint
yarn typecheck
yarn format:check
```

Full build and end-to-end tests (final regression after refactoring):

```bash
# Full build: XML schemas, parent and engine wheels, third-party assets, frontend, and Tauri packages
cd ~/acrn-hypervisor
make configurator

# End-to-end tests (tauri-driver + WebKitWebDriver, MiniBrowser). The runner
# starts a private Xvfb + openbox display per job, so no window appears on
# the desktop; E2E_DISPLAY=host runs on the current display instead.
cd ~/acrn-hypervisor/misc/config_tools/configurator
yarn build:e2e && yarn build:web
yarn test:e2e
```

Baseline (measured at branch start): Vitest **8 test files / 36 tests passed**; `cargo test` **5 tests passed**.

Measured during the documentation phase (2026-11-18, after P0–P4 code):

| Command actually executed | Result |
| --- | --- |
| `MSYS_NO_PATHCONV=1 wsl -d Ubuntu-24.04 -- bash -lc 'bash ~/.local/bin/acrn-vitest'` | **21 test files / 114 tests passed, 0 failed** |
| `MSYS_NO_PATHCONV=1 wsl -d Ubuntu-24.04 -- bash -lc 'bash ~/.local/bin/acrn-cargo-test'` | **7 tests passed, 0 failed** |
| `cargo fmt --check --manifest-path src-tauri/Cargo.toml` from `misc/config_tools/configurator` | **Passed** |

That documentation phase did not run `make configurator`, Python unittest, native E2E, or E2E coverage, so it made no passing claim for the full build, Python tests, real WebDriver workflows, or 95% coverage. Disk-full, permission-denied, and validation-failure messages in Vitest output came from error-path tests; the final result was all tests passing.

Measured after P0–P4 (historical run on 2026-11-18, including independent review):

| Verification | Result |
| --- | --- |
| Vitest (independent-review rerun) | **21 test files / 119 tests passed, 0 failed** |
| `cargo test` (independent-review rerun) | **7 tests passed, 0 failed** |
| `cargo fmt --check` | Passed |
| Python unittest (`python -m unittest discover -s tests/python -p "test_*.py"`, project venv) | **5 tests passed** |
| Full `make configurator` build | Passed; produced executable, DEB, RPM, and AppImage |
| Native WebDriver E2E (`tests/e2e/configurator.e2e.js`) | **57 tests passed, 0 failed, 0 skipped**, including 30 bundled Scenario round trips |

Combined coverage completion (2026-11-18):

- Added `@vitest/coverage-istanbul` and `scripts/coverage.cjs`; the latter remaps native E2E bundle coverage, merges through nyc, generates reports, and checks all four 95% thresholds.
- Added domain-boundary, save-error-path, ControlBar, JSON2XML, WebMock/IPC, Pyodide error-mapping, and Pinia stale-response/concurrency tests. No files were excluded and no thresholds were lowered to inflate coverage.
- Combined result: lines **97.86%**, statements **97.45%**, functions **96.81%**, branches **95.48%**; Vitest **28 test files / 184 tests passed**.
- The unified entry point `yarn test:coverage` completed successfully (exit code 0): Vitest **28 test files / 184 tests**, native WebDriver **57 tests passed, 0 failed, 0 skipped**. With existing collected data, use `coverage:report` to rebuild reports only, or run `node scripts/coverage.cjs check` in the package directory to rebuild reports and check thresholds. The previous standalone 86.48% native-E2E line coverage is no longer a threshold; only the combined metric above applies.

Note: the 30 round trips verified semantic Scenario equivalence and successful artifact generation, not byte-for-byte golden comparison of every `scenario.xml` / `config_summary.rst` / `launch_*.sh`. Independent TypeScript checking was not run in that historical phase because TypeScript tooling was not yet installed. The current package includes `typescript` and `vue-tsc` and exposes `yarn typecheck`; this documentation update does not claim a new passing run.

When invoking WSL across environments, add `MSYS_NO_PATHCONV=1` and avoid unquoted `$PATH` (the outer shell may expand it early); prefer the wrapper scripts above.

Documentation synchronization on 2026-11-20 was documentation-only. No build,
unit/E2E suite, coverage gate, Windows installer run, or fresh-download build was
executed for that update. Historical measurements above must not be represented
as verification of the later modularized tree. The unverified fresh-checkout
limitation is explicit under Remaining Work.

Delivery reports must state exactly which verification ran, its result, and what was not run.

### P6 native E2E completion and final coverage (2026-11-21)

P6 extended the real native suite and added a browser-mode suite. Every test
drives the application through its UI and platform dialogs and asserts a
user-visible result or persisted file; none calls application internals directly.

- `tests/e2e/configurator.e2e.js`: **71 tests** (was 57), including 30 bundled
  Board/Scenario round trips and new workflows for working folders (including
  home-relative creation), folder browsing, Welcome history selection and stale
  history responses, Board import cancellation/replacement/malformed input/
  re-entrancy/history-persistence failure, Shared/Hybrid/Partitioned creation and
  import overwrite dialogs, an engine parse failure on a structurally valid
  Scenario, VM add/rename/delete and Service VM cascade, InterVM reference
  repair, Virtio network/console/input/GPU backends, IVSHMEM and both legacy
  vUART endpoints, empty CPU affinity repair, CAT defaults/CDP/capacity/duplicate
  name errors, validation-error saves, window maximize/minimize/restore, and
  developer tools.
- `tests/e2e/browser.e2e.js`: **3 tests** in a real browser without Tauri:
  diagnostics/startup, the existing browser workflow, and a new flow that starts
  from empty history, rejects a cancelled folder picker, creates a POSIX working
  folder, imports a Board, creates a Shared Scenario, and adds a Virtio network
  device to VM1.
- `captureCoverage` now merges `window.__coverage__` across page reloads, so the
  browser reload flow no longer discards earlier coverage. The native Save helper
  treats an in-flight disabled Save button as started and waits up to 180 s,
  because synchronous Pyodide saves block the page thread past the former 30 s
  deadline; the behaviour under test is unchanged.

Verification actually run on 2026-11-21 (all in WSL Ubuntu 24.04):

| Check | Command | Result |
| --- | --- | --- |
| Vitest | `yarn test` | **36 test files / 281 tests passed** |
| Native E2E | `DISPLAY=:0 ... node --test ... tests/e2e/configurator.e2e.js` | **71 passed, 0 failed** |
| Browser E2E | `... node --test ... tests/e2e/browser.e2e.js` | **3 passed, 0 failed** |
| Standalone E2E coverage gate | `node scripts/e2e-coverage.cjs check` | **Failed**: statements **94.78%**, branches **85.91%**, functions **97.55%**, lines **94.65%** |
| Combined coverage gate | `node scripts/coverage.cjs check` | **Passed**: statements **99.69%**, branches **97.93%**, functions **99.30%**, lines **99.68%** |
| Python engine tests | venv `python -m unittest discover -s engine/python/tests` | **20 passed** |
| Python manager tests | venv `python -m unittest discover -s tests/python` | **5 passed** |
| Rust | `cargo test --manifest-path src-tauri/Cargo.toml`; `cargo fmt --check` | **7 passed**; format clean |
| Lint / typecheck | `yarn lint`; `yarn typecheck` | **0 errors** (55 warnings); clean |
| Full build | `make configurator` | Passed; non-instrumented release, DEB 151.51 MiB, RPM 151.52 MiB, AppImage 226.55 MiB |

The standalone E2E gate is still committed at 95% and was not lowered, so that
check fails: standalone E2E reaches 94.78 / 85.91 / 97.55 / 94.65. The gap is not
untested user work. It comes from branches the UI cannot steer: defensive
null/undefined guards whose callers already guarantee the value,
`src/platform/webMock.ts` POSIX/default/non-recursive directory paths that only
the Windows native platform or unit tests exercise, dev-mock-only branches, and
engine error-classification arms that need failures the Pyodide bridge does not
produce on demand. Vitest covers all of them, which is why the gate the project
actually enforces (Vitest + E2E, all four metrics at least 95%) passes at
99.69 / 97.93 / 99.30 / 99.68. No source file was excluded, no branch ignored,
no test skipped, and no threshold lowered to reach these numbers.

The final packages were rebuilt after all coverage runs with the
non-instrumented configuration (frontend bundle 2,243.92 kB versus 3,020.36 kB
instrumented).

Not verified locally: Windows MSI/NSIS installers and Windows CI runners, and a
fresh-checkout build that downloads Pyodide/AppImage assets from the network.
The installed parent wheel used by the Python engine tests was force-reinstalled
from the current source before that run. `git status` still shows the migrated
`src/`, `tests/`, and `scripts/` trees as untracked; nothing was committed or
pushed.

### Coverage and Benchmark (2026-11-23)

`yarn test:coverage` on the private Xvfb + openbox displays (WSL Ubuntu 24.04)
passed: Vitest 40 files / 325 tests, E2E 95/95 (83 native in two shards + 12
browser) with no retries. The standalone E2E gate (`node scripts/e2e-coverage.cjs
check`) reported statements 97.52%, branches 96.30% (886/920), functions
98.08%, and lines 97.56%; the combined gate (`node scripts/coverage.cjs check`)
reported 99.44 / 97.37 / 99.20 / 99.43. Before this round the standalone gate
was at 97.03 / 95.56 / 97.92 / 97.06 (884/925 branches). The gain comes from:

- the native save-path golden check for `generic_board` shared and hybrid;
- history-write failure tests that now inject the failure at the IPC
  transport, because Tauri defines `window.__TAURI_INTERNALS__.invoke` as
  read-only and the former override never took effect;
- a plain-string Tauri rejection and a bare `~` working folder;
- deleting `WebMockFs.parentPath()`, which had no caller since the workspace
  confinement change.

No file was excluded, no ignore comment added, and no threshold changed. The
source-map remap still drops `src/App.vue` from the E2E map (recorded in
`coverage/e2e/dropped.json` and covered by Vitest in the combined gate).

The idle-host E2E benchmark with non-instrumented builds is recorded in
[`scripts/README.md`](../scripts/README.md#idle-host-benchmark): two default
runs took 226.0 s and 223.2 s, three shards 157.5 s, and four shards 125.9 s,
all 95/95.

---

## 9. Explicit Non-Goals

- Do not rewrite UI/interaction flows, replace frameworks (retain Vue 3), or replace Rust with a Node sidecar.
- Do not replace Pyodide with a native Python/Rust engine in this work—`EnginePort` only makes that possible later.
- Do not split into multiple npm packages or introduce micro-frontends, event buses, or CQRS.
- Do not modify the XML schema or artifact formats.
- Do not create a repository-wide formatting PR or modify repository content unrelated to Configurator.

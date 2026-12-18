# ACRN Configurator

[![Configurator CI](https://github.com/projectacrn/acrn-hypervisor/actions/workflows/configurator.yml/badge.svg)](https://github.com/projectacrn/acrn-hypervisor/actions/workflows/configurator.yml)

ACRN Configurator is a desktop application for creating and editing ACRN
configurations. It uses Vue 3 for the user interface and Tauri 2 for native file
access, window management, and packaging.

The Configurator can:

- import a Board XML file produced by ACRN Board Inspector;
- create a Shared, Partitioned, or Hybrid Scenario, or import an existing one;
- edit hypervisor and VM settings through Basic and Advanced parameter views;
- validate the Scenario and save it as `scenario.xml`;
- generate `config_summary.rst` and launch scripts for valid configurations.

For a task-oriented guide, see the
[ACRN Configurator Tool tutorial](../../../doc/tutorials/acrn_configurator_tool.rst).

## Quick start

### Install a ready-made build

Each run of the [Configurator workflow](#continuous-integration-packages)
uploads installers. They are unsigned development builds.

1. Open a completed workflow run on the repository's **Actions** page and
   download `configurator-linux` or `configurator-windows` (you need to be
   signed in to GitHub).
2. Unpack the download and install it:
   - Debian or Ubuntu: the package is in the `build/` folder of the download.
     Run `sudo apt install ./build/acrn-configurator-<version>.deb`, then
     `acrn-configurator`.
   - Windows 10 or 11: run the MSI in the `msi/` folder or the `-setup.exe`
     installer in the `nsis/` folder, then start **acrn-configurator** from
     the Start menu.

### Build from source on Linux

Install the tools listed under
[Install prerequisites](#1-install-prerequisites) (Git, Python 3.9 or newer,
Node.js 22, Yarn Classic, Rust 1.90 or newer, and the Debian packages shown
there). Then:

```bash
git clone https://github.com/projectacrn/acrn-hypervisor.git
cd acrn-hypervisor/misc/config_tools/configurator
python3 -m venv "$HOME/.venvs/acrn-configurator"
source "$HOME/.venvs/acrn-configurator/bin/activate"
python -m pip install --upgrade pip
python -m pip install -r requirements.txt
yarn install --frozen-lockfile

cd ../../..
make configurator
sudo apt install "./$(ls -t build/acrn-configurator-*.deb | head -n 1)"
acrn-configurator
```

The build downloads third-party assets; see
[Network access during the build](#network-access-during-the-build) if it
stops on a download.

### Build from source on Windows

Install the tools listed under
[Install prerequisites](#1-install-prerequisites), including `xmllint` on
`PATH`. Clone the repository, create and activate a Python virtual
environment, and run `python -m pip install -r requirements.txt` in
`misc\config_tools\configurator`. Then, from the repository root:

```bat
cd misc\config_tools
python scenario_config\schema_slicer.py
python scenario_config\jsonschema\converter.py
xmllint --version
xmllint --xinclude schema\datachecks.xsd > schema\allchecks.xsd
python -m build
python -m build configurator\engine\python

cd configurator
python scripts\third_party_manager.py install
yarn install --frozen-lockfile
yarn build
```

The installers are written below `src-tauri\target\release\bundle\msi` and
`src-tauri\target\release\bundle\nsis`. [Build on Windows](#build-on-windows)
explains each step and what to do when you rebuild.

### First run

1. Start ACRN Configurator.
2. Under **Start a new configuration**, choose a working folder and select
   **Use this Folder**. To continue earlier work, choose the folder under
   **Use an existing configuration** and select **Open Folder** instead.
3. Select **Browse for file…**, pick the Board XML file that ACRN Board
   Inspector produced, and select **Import Board File**.
4. Select **Create Scenario…** and choose Shared, Partitioned, or Hybrid, or
   import an existing Scenario file.
5. Edit the hypervisor and VM settings, then select
   **Save Scenario and Launch Scripts**.

A valid configuration saves `scenario.xml`, `config_summary.rst`, and one
`launch_user_vm_id<n>.sh` for each post-launched VM in the working folder.
The [ACRN Configurator Tool tutorial](../../../doc/tutorials/acrn_configurator_tool.rst)
describes every screen.

### Develop

After one full build, from `misc/config_tools/configurator`:

```bash
yarn dev        # run the application with live reload
yarn test       # unit and component tests
yarn test:e2e   # end-to-end suites
```

See [Run in development mode](#run-in-development-mode),
[Unit and component tests](#unit-and-component-tests), and
[End-to-end tests](#end-to-end-tests).

## Application layout

The single application root is `misc/config_tools/configurator/`; run its Yarn,
Python-engine, and Cargo commands there rather than in a former
`packages/configurator/` directory. The frontend is organized into:

- `src/features/`: welcome and configuration pages, forms, and custom fields;
- `src/domain/`: framework-independent Scenario, CAT, reference, schema,
  validation, and save-pipeline logic;
- `src/stores/`: scenario, validation, and workspace Pinia stores plus the
  service-injection plugin;
- `src/engine/`: the asynchronous nine-operation `EnginePort`, DTOs, and the
  Pyodide adapter that runs the engine in a dedicated Web Worker;
- `src/platform/`: filesystem, dialog, history, window, and path ports with
  Tauri and browser-mock implementations.

`src/main.js` is the explicit composition root. It selects the platform, starts
the engine worker and waits for its Pyodide bootstrap, constructs
`PyodideEngine`, and injects the engine and
platform through `createServicePlugin({engine, platform})` before mounting Vue.
Stores and components receive these as `$engine` and `$platform`; no global
Configurator/Python facade or browser-global Pyodide runtime is used.

See [the architecture guide](docs/architecture.md) and
[the engine protocol](docs/engine-protocol.md) for dependency rules and DTOs.

### Working with the engine worker

The Python engine (Pyodide) runs in a dedicated module Web Worker, never on the
page thread. For developers this means:

- Every `$engine` method returns a Promise. Always `await` it; there is no
  synchronous variant.
- The worker runs one Python call at a time, in the order the requests were
  sent, so results arrive in request order. While a call runs, the page keeps
  rendering and handling input (in a measurement taken before the worker was
  integrated, with a separate spike script, a native save took 2.8 s in the
  worker while the page answered every probe within 54 ms). A long call
  still delays every engine request queued behind it.
- An engine call cannot be aborted. If the user changes the Board, the
  document, or the active VM while a call is in flight, the result must be
  dropped: the stores check their `revision` counters before applying an
  engine result, and new store actions must do the same.
- Long operations show `BusyOverlay`: it blocks pointer input during a save
  and lets clicks through during Board/Scenario loads.
- Failures reject with `EngineError` (`kind`, `method`, `cause`). A worker
  that cannot start rejects `client.ready`, and the application does not
  mount.
- Startup waits for the worker to load Pyodide and the wheels; the console
  prints `Pyodide Load Time`. In the browser developer tools the worker
  appears as `acrn-configurator-engine`, with its own console and debugger.
- To add an engine method, change Python, `protocol.ts`, `types.ts`, and
  `PyodideEngine`; the worker host forwards every request unchanged. Unit
  tests (`tests/frontend/engine/pyodide.spec.ts`) connect the client to the
  real host through an in-process channel with a fake dispatcher.

Native commands report failures as `PlatformError {code, message}`; the codes
are listed in the
[command error contract](docs/architecture.md#61-command-error-contract).

## Supported platforms

- Linux: Debian packages (`.deb`), RPM packages and an AppImage.
  `make configurator` builds only the `.deb`; CI builds the RPM and the
  AppImage in a separate step with `yarn tauri build --bundles rpm,appimage`.
- Windows 10 and 11: MSI and NSIS installers when built on Windows.
- Native WebDriver suites exist for Linux/WebKitGTK and Windows/WebView2; see
  [End-to-end tests](#end-to-end-tests) for where each one runs.

## Development setup

### 1. Install prerequisites

Install the following tools before building from source:

| Tool | Requirement |
| --- | --- |
| Git | Required by the build to determine the package version |
| Python | 3.9 or newer (3.12 recommended), with `venv` and `pip` |
| Node.js | Node.js 22 LTS is recommended |
| Yarn | Yarn Classic 1.22: run `corepack enable` once (Node.js ships Corepack but does not enable it), or `npm install -g yarn@1.22.22` |
| Rust | Rust 1.90 or newer, installed with `rustup` |
| Tauri dependencies | See the [Tauri 2 prerequisites](https://v2.tauri.app/start/prerequisites/) |

On Debian or Ubuntu, install the native build dependencies with:

```bash
sudo apt update
sudo apt install -y \
  build-essential curl wget file git libxml2-utils \
  libssl-dev libgtk-3-dev librsvg2-dev libwebkit2gtk-4.1-dev \
  libayatana-appindicator3-dev libxdo-dev \
  python3 python3-venv python3-pip
```

`xmllint`, supplied by `libxml2-utils`, is required to generate the combined
schema. On Windows, follow the Tauri 2 Windows prerequisites and install Python,
Git, and `xsltproc`, for example with Chocolatey. The `xsltproc` package
contains `xmllint.exe` but does not put it on `PATH`; add its directory, as the
Windows CI job does:

```powershell
choco install git python3 xsltproc
$chocolatey = if ($env:ChocolateyInstall) { $env:ChocolateyInstall } else { 'C:\ProgramData\chocolatey' }
$xmllint = Get-ChildItem -Path (Join-Path $chocolatey 'lib\xsltproc') -Filter 'xmllint.exe' -Recurse |
  Select-Object -First 1
[Environment]::SetEnvironmentVariable('Path',
  [Environment]::GetEnvironmentVariable('Path', 'User') + ';' + $xmllint.Directory.FullName, 'User')
```

Open a new terminal afterwards. Before building, check that every tool is
found; `make configurator` cannot build the package without `yarn` and `cargo`:

```bash
python3 --version   # python on Windows
node --version
yarn --version
cargo --version
xmllint --version
```

`requirements.txt` needs Python 3.9 or newer: no Sphinx release in its
`>=7.2,<9` range supports Python 3.8. The Sphinx version it installs follows
the Python version (7.4.x on Python 3.9, 8.1.x on 3.10, 8.2.x on 3.11 and
newer).

### 2. Clone and install project dependencies

Using a Python virtual environment avoids modifying the system Python
installation. Keep the environment activated when building or testing.

```bash
git clone https://github.com/projectacrn/acrn-hypervisor.git
cd acrn-hypervisor/misc/config_tools/configurator
python3 -m venv "$HOME/.venvs/acrn-configurator"
source "$HOME/.venvs/acrn-configurator/bin/activate"
python -m pip install --upgrade pip
python -m pip install -r requirements.txt
yarn install --frozen-lockfile
```

On Windows, use `python` instead of `python3` and activate the virtual
environment with the appropriate script under its `Scripts` directory.

The clone command checks out the default branch. To build another branch or a
fork, clone that repository or run `git checkout <branch>` before installing
the dependencies.

### Generated inputs and private Python wheels

A clean build generates inputs in this order:

1. Generate `schema/sliced.xsd`, `schema/allchecks.xsd`, and the frontend
   `generated/scenario.json` from the XML Schema sources.
   `generated/scenario.json` is the only supported generated frontend schema
   input; `build/assets/scenario.json` is a stale legacy copy.
2. Build the parent `acrn-config-tools` 3.0 distribution by running
   `python -m build` from `misc/config_tools`.
3. Build the independent `acrn-configurator-engine` 0.1.0 distribution by
   running `python -m build configurator/engine/python` from the same directory.
4. Run `python scripts/third_party_manager.py install` from this directory to
   stage third-party runtime assets and both locally built wheels under
   `public/third-party/`.
5. Build the browser assets and native application.

The parent wheel is `acrn_config_tools-3.0-py3-none-any.whl`; the engine wheel
is `acrn_configurator_engine-0.1.0-py3-none-any.whl` and is built in
`engine/python/dist/`. Clean-build scripts remove both stale staged copies
before running the manager, ensuring that it copies fresh local wheels.
Vendored upstream sources remain in `third_party/`; generated
browser assets belong in `public/third-party/` and are served at `/third-party/`.

These are two independent private distributions. Pyodide installs the parent
wheel first and the engine wheel second, using their local `/third-party/`
URLs and `micropip` with `deps=False`; it does not resolve either private wheel
from a public package index. Python operations are imported from
`acrn_configurator_engine.dispatch`.

`src/main.js` imports `generated/scenario.json` directly; no schema copy under
`build/assets/` is required.

## Build and run

### Build a Debian package on Linux

Run the project-standard target from the repository root, with the Python
virtual environment still activated:

```bash
cd ../../..
make configurator
```

This target generates the schema assets, builds the `acrn-config-tools` and
`acrn-configurator-engine` wheels in that order, refreshes their staged copies,
installs frontend third-party assets, builds the Vue application, and invokes
the Tauri 2 bundler for the Debian package only (`yarn tauri build --bundles
deb`). The resulting package is copied to:

```text
build/acrn-configurator-<version>.deb
```

`<version>` is the `git describe` name of the checkout, so every commit gives a
new file and older ones stay in `build/`. They all carry the same package
version, so install the newest file explicitly rather than with a wildcard:

```bash
sudo apt install "./$(ls -t build/acrn-configurator-*.deb | head -n 1)"
acrn-configurator
```

If `yarn` or `cargo` is not on `PATH`, the target prints
`'yarn' or 'cargo' utility is not available` and fails without building a
package. The package installs `/usr/share/doc/acrn-configurator/copyright`
and `THIRD-PARTY-NOTICES`, which `scripts/third_party_notices.py` writes to
`src-tauri/target/notices/` from the Rust crates, bundled wheels and npm
packages; `make configurator` runs it. A direct `yarn tauri build` that
bundles the `.deb` fails with `"target/notices/copyright" does not exist`
until you run `python scripts/third_party_notices.py` in this directory once.
To build the RPM and AppImage as well, run
`yarn tauri build --bundles rpm,appimage` in this directory after
`make configurator`; they are written below
`misc/config_tools/configurator/src-tauri/target/release/bundle/`.

### Network access during the build

`make configurator` needs network access from start to finish, not only for
the dependency installation above:

- `yarn install` first lets Corepack download Yarn 1.22.22 itself (the
  version pinned by `packageManager` in `package.json`) when the Corepack
  cache is empty;
- `python -m build` downloads its build backend (setuptools) for each wheel;
- `scripts/third_party_manager.py install` downloads Pyodide and its wheels
  from GitHub, `cdn.jsdelivr.net`, and `files.pythonhosted.org` and checks
  their SHA-256 hashes;
- `make configurator` runs `yarn` (not `yarn install --frozen-lockfile`)
  before `yarn tauri build --bundles deb`, and Cargo downloads the Rust
  crates.

The Debian package needs no AppImage tools. Only a separate
`yarn tauri build --bundles rpm,appimage` (or `yarn build`) downloads
`linuxdeploy`, its plugins and the `AppRun` runtime from GitHub the first
time; they are cached under `$XDG_CACHE_HOME/tauri` (normally
`~/.cache/tauri`).

The asset installer tries each download 3 times with a 30-second connect and a
300-second read timeout and prints `failed (attempt n/3)` for each retry. It
keeps every file it has already verified, so rerunning `make configurator`
after a failure downloads only the files that are still missing.
`ACRN_DOWNLOAD_ATTEMPTS`, `ACRN_DOWNLOAD_CONNECT_TIMEOUT` and
`ACRN_DOWNLOAD_READ_TIMEOUT` change these settings for slow networks.

#### If a download keeps failing

- **Rerun first.** Verified assets are kept; a timeout that clears on the
  next attempt costs only the missing files.
- **Use a proxy.** The asset downloads (Python `requests`) and Cargo honor
  `HTTPS_PROXY` and `HTTP_PROXY`. Yarn Classic reads its own setting:
  `yarn config set https-proxy http://proxy.example:8080`.
- **Pre-seed the assets.** Copy `public/third-party/` and
  `build/third-party-state/` from a machine that completed the install; with
  both, nothing is downloaded. With `public/third-party/` alone the installer
  reuses the wheels at its top level, after checking each against the SHA-256
  in `third_party/library.json`, but downloads the Pyodide archive and the
  wheels under `pyodide/` again.
- **RPM and AppImage only.** A download timeout of the AppImage bundler fails
  with `` failed to bundle project: `timeout: global` ``; that is a network
  failure. `failed to run linuxdeploy` was also seen several times while the
  tools were already cached, so it is not only a network problem; its root
  cause is unknown and a rerun cleared it. Running
  `yarn tauri build --verbose` to see the hidden linuxdeploy output may
  simply succeed without showing the error. Neither failure affects
  `make configurator`, which builds only the `.deb`.

Schema generation with Sphinx 8.2.3, which `requirements.txt` installs on
Python 3.11 and newer, prints
`'MockConfig' object has no attribute 'intersphinx_cache_limit'` and
`Download inv data failed, document link will link to search page.` (other
Sphinx versions were not checked); on any
branch not named `release_X.Y` it also prints
`Can't detect current acrn-hypervisor version` and links the latest
documentation. Neither message stops the build. The first means
documentation links in the generated schema point to the documentation
search page.

### Run in development mode

Run one full build after cloning so that generated schemas and third-party
assets are present. Then use the official Tauri development lifecycle from this
directory:

```bash
yarn dev
```

`yarn dev` runs `tauri dev`, including its configured frontend lifecycle.
Repeat `make configurator` after changing schema sources or generated
third-party assets. Use `yarn build` for a direct `tauri build` release build
when those generated inputs are already current.

For browser-only work, use `yarn dev:web` to start Vite or `yarn build:web` to
produce browser assets without invoking Tauri. These commands do not create a
native installer. Browser assets are written to `dist/`; Tauri release bundles
are written below `src-tauri/target/release/bundle/`.

### Build on Windows

From the repository root, generate the schemas and both Python wheels, refresh
the frontend assets, and invoke the Tauri build. `xmllint --version` comes
first because `cmd` creates the redirected `schema\allchecks.xsd` even when
`xmllint` is not found, leaving it empty; if that happens, fix `PATH` (see the
prerequisites) and run the `xmllint --xinclude` line again:

```bat
cd misc\config_tools
python scenario_config\schema_slicer.py
python scenario_config\jsonschema\converter.py
xmllint --version
xmllint --xinclude schema\datachecks.xsd > schema\allchecks.xsd
python -m build
python -m build configurator\engine\python
if exist configurator\public\third-party\acrn_config_tools-3.0-py3-none-any.whl del configurator\public\third-party\acrn_config_tools-3.0-py3-none-any.whl
if exist configurator\public\third-party\acrn_configurator_engine-0.1.0-py3-none-any.whl del configurator\public\third-party\acrn_configurator_engine-0.1.0-py3-none-any.whl

cd configurator
python scripts\third_party_manager.py install
yarn install --frozen-lockfile
yarn build
```

Installers are written below
`src-tauri\target\release\bundle\msi` and
`src-tauri\target\release\bundle\nsis`. CI builds these Windows packages,
silently installs, launches, and uninstalls the MSI and the NSIS installer as
smoke tests, and runs the WebView2 WebDriver suite against a separate e2e
build (see [End-to-end tests](#end-to-end-tests)).

## Configuration workflow and save behavior

1. **Select a working folder.** Start a new configuration or open an existing
   one. Starting a new configuration removes previous Board, Scenario, and
   launch-script files in that folder after confirmation; use a separate folder
   for each independent configuration.
2. **Import a Board.** Select a Board XML from the history list or browse for a
   file. The source file is preserved and a copy is stored in the working
   folder with a `.board.xml` suffix.
3. **Create or import a Scenario.** The selected Scenario is loaded into the
   editor. Creating or importing a Scenario does not save it immediately.
4. **Edit and save.** Adjust hypervisor and VM settings, then click **Save
   Scenario and Launch Scripts**.

Saving deliberately preserves your work even when validation fails:

- **Valid Scenario:** writes `scenario.xml`, generates `config_summary.rst`,
  and generates one launch script for each post-launched VM. Obsolete generated
  launch scripts are removed after the replacements are written successfully.
- **Invalid Scenario:** still writes the current data to `scenario.xml` and
  displays the validation errors. It does not generate or update the
  configuration summary or launch scripts, and it does not remove existing
  launch scripts. Correct the errors and save again to generate those artifacts.
- **File-system failure:** reports `Scenario xml save failed` when the Scenario
  itself cannot be written. This is distinct from a validation failure.

The source Board and Scenario files selected outside the working folder are
never overwritten; saves target the working folder's own `scenario.xml`.

## Frontend quality checks

Run the configured static checks from `misc/config_tools/configurator`:

```bash
yarn lint
yarn typecheck
yarn format:check
```

`lint` checks source and frontend configuration files, including dependency
boundaries. `typecheck` runs `vue-tsc --noEmit` with `strict` enabled for
TypeScript sources; `.js` files and `<script>` blocks without `lang="ts"` are not
type-checked (`checkJs` is `false`). `format:check` checks the
configured source and project files without rewriting them. The package provides
`lint:fix` and `format` for deliberately scoped fixes; do not run repository-wide
formatting.

## Unit and component tests

On a clean checkout, generate the XML Schema inputs and install the parent and
editable engine packages before running Python tests. Do not rely on a frontend
build to create these inputs:

```bash
cd ..
python scenario_config/schema_slicer.py
python scenario_config/jsonschema/converter.py
xmllint --xinclude schema/datachecks.xsd > schema/allchecks.xsd
python -m pip install .
cd configurator
python -m pip install --editable engine/python
```

Repeat `python -m pip install .` from `misc/config_tools` after pulling changes
to the parent package. The engine imports `acrn_config_tools` from the
installed copy, so an older installed version makes engine tests fail with
errors such as an unexpected keyword argument (for example `objects_inv`).

Run the test commands from `misc/config_tools/configurator` with the Python
virtual environment activated:

```bash
yarn test
yarn test:component
python -m unittest discover -s engine/python/tests -p "test_*.py"
python -m unittest discover -s tests/python -p "test_*.py"
cargo test --manifest-path src-tauri/Cargo.toml
cargo fmt --check --manifest-path src-tauri/Cargo.toml
```

- `test` runs all JavaScript unit tests and rendered Vue component tests.
- `test:component` runs only the rendered component suite.
- `engine/python/tests` covers all nine engine operations and golden artifacts.
  The native E2E suite also saves `generic_board/shared` and
  `generic_board/hybrid` through the UI and compares the written files with
  the same goldens (see `engine/python/tests/golden/README.md`).
- `tests/python` covers third-party download and archive handling; it is a
  separate suite from the engine tests.
- The Rust tests cover native history, file replacement, and Board path logic.

## End-to-end tests

The E2E suites drive real user workflows. The native suites drive the real Tauri
application through `tauri-driver`: WebKitGTK on Linux and WebView2/msedgedriver
on Windows. The browser suite drives the production web build in a real WebKit
browser without launching Tauri. Neither suite replaces application methods or
infers coverage from jsdom tests.

The Linux native suite uses the test-only IPC hooks, so build the application
with:

```bash
yarn build:e2e
```

The Windows suite needs an e2e build too. Only that build reads
`ACRN_CONFIGURATOR_CONFIG_DIR`, which keeps the suite's history out of your
profile, and the Board import test answers the native dialogs through
`e2e_set_dialog_response`. CI bundles the installers from the release binary
first and then runs `yarn build:e2e`.

Then run the suites from `misc/config_tools/configurator`:

```bash
yarn test:e2e
```

On Linux the command runs `tests/e2e/configurator.e2e.js` in isolated parallel
shards and runs `tests/e2e/browser.e2e.js` as soon as the first shard
finishes; see
[Parallelism and timeouts](#parallelism-and-timeouts). On Windows it runs only
`tests/e2e/windows.e2e.js`, which skips itself on other hosts.

### Prerequisites

- Linux: `Xvfb` and `openbox` for the private test display (no desktop
  session is needed), the native binary from `yarn build:e2e`, the web build
  in `dist/` (`yarn build:web`), `tauri-driver`, and `WebKitWebDriver` from
  `webkit2gtk-driver`;
- Windows 10/11 x64: the WebView2 Evergreen Runtime, the native binary from
  `yarn build:e2e` (for its config-directory override and the scripted
  native dialogs), the web build in `dist/`, `tauri-driver`, and an
  `msedgedriver.exe` whose version matches the installed WebView2 runtime;
- `tauri-driver` installed with Cargo on both platforms.

Install the Linux drivers and the virtual display with:

```bash
sudo apt-get install -y webkit2gtk-driver xvfb openbox
cargo install tauri-driver --version 2.1.0 --locked
```

On Windows, install the WebView2 Evergreen Runtime and the Edge WebDriver
build matching it, then set `MSEDGEDRIVER` to the absolute path of
`msedgedriver.exe`. `tauri-driver` treats an explicit `--native-driver` value
as a path relative to its working directory instead of searching `PATH`, so
the Windows suite passes `MSEDGEDRIVER` through only when it is set.

### Display environment

The browser suite and the Linux native suite need a real, non-headless
display. On Linux, `yarn test:e2e`, `yarn test:e2e:coverage` and
`yarn test:e2e:serial` start a private X virtual framebuffer (Xvfb) with the
openbox window manager for every suite job and stop it when the job ends,
also on failure and on Ctrl+C. Nothing appears on your desktop, and your
mouse, keyboard and window focus cannot disturb the tests, so you can keep
working while they run. No `DISPLAY` setup is needed; WSLg, a desktop session
and a headless server or CI runner all behave the same.

If `Xvfb` or `openbox` is missing, the run stops at once and names the
package to install (`sudo apt-get install -y xvfb openbox`).

To watch the windows while debugging, run on your current display instead:

```bash
E2E_DISPLAY=host yarn test:e2e
```

`E2E_DISPLAY=xvfb` uses a private Xvfb without a window manager (diagnosis
only). The Windows suite always runs on the desktop; hiding the WebView2
window was evaluated and is not supported. The design, the evaluated
alternatives (bare Xvfb, matchbox, Xvnc, Weston, Broadway) and the
measurements are in
[`scripts/README.md`](scripts/README.md#display-environment).

### Parallelism and timeouts

`yarn test:e2e` runs `scripts/e2e-parallel.cjs`. On Linux it starts
`E2E_SHARDS` native workers with isolated `HOME` and `XDG_*` directories,
ports, and artifact files. The tests are split by their recorded durations
(longest first) so the shards finish together; without recorded durations they
fall back to a round-robin split. The browser suite starts in the lane of the
first native worker that finishes, so no more than `E2E_SHARDS` WebKit
processes run at once, each on its own private display. Only a worker whose
WebDriver session was lost is retried, once; the other workers keep running
and keep their results, and any other failure is reported without a retry.
The run fails if a job fails or unless every native test ran in exactly one
shard. The runner ends with a per-job summary (tests, passes, failures,
attempts, timing, and DOM-click fallbacks), the ten slowest tests, and the
retries, and writes it to `test-results/e2e/parallel/summary.json`. On
Windows the single WebView2 suite runs as one job, without timings, manifests
or a completeness check.

- `E2E_SHARDS` overrides the native shard count (1-8). The default is **2** on
  Linux and fixed at 1 on Windows. On an idle 20-thread host with the private
  displays, the latest 95-test benchmark took 226.1 s and 224.8 s with two
  shards, 157.4 s with three, and 127.3 s with four, within 1.6% of an
  earlier set. Three and four shards have passed twice each there, but failed
  UI races before the latest fixes on a loaded host, so the default favors
  stability; see
  [`scripts/README.md`](scripts/README.md#shard-count).
- `E2E_BALANCE=round-robin` ignores the recorded durations in
  `test-results/e2e/timings.json` and uses the fixed `ordinal % E2E_SHARDS`
  split.
- `E2E_POLL_INTERVAL_MS` sets the poll interval of the native and browser
  `waitUntil` helpers (default 100).
- `E2E_TIMEOUT_SCALE` multiplies the `waitUntil` timeouts in both the native
  and browser suites (default 1). A scale of 2 did not clear the measured
  UI-race failures, so raise it only for a known slow host.

The design, the measurements behind the defaults, and the earlier Xvfb shard
matrix are in [`scripts/README.md`](scripts/README.md).

The native suite uses temporary working directories. The Linux suite also
isolates the home and configuration directories through `XDG_CONFIG_HOME`. On
Windows the application resolves its history through the roaming known folder,
which ignores `APPDATA`/`USERPROFILE` overrides, so the Windows suite points
the E2E build at a temporary directory with `ACRN_CONFIGURATOR_CONFIG_DIR`
and checks that the real `%APPDATA%\.acrn-configurator\config.json` is
unchanged afterwards. As a safety net it keeps a disk backup of that file
(`config.json.e2e-backup`), restores it and fails if the application wrote
there anyway, and restores a backup that a killed run left behind. Only builds with the `e2e` Cargo feature started with
`ACRN_CONFIGURATOR_E2E=1` read that variable.
File and folder chooser interactions are automated at the native IPC boundary;
Board and Scenario discovery, validation, and writes still use the real backend.
No manual interaction with an operating-system file dialog is required.

Coverage includes common configuration and VM workflows, device and CAT
editing, error reporting, invalid-Scenario saves, reloads, and every bundled
Board/Scenario XML round trip under `misc/config_tools/data`.

Screenshots, driver logs, and failure diagnostics are written to
`test-results/e2e/` (the Windows suite writes under
`test-results/e2e/windows/`).

The following environment variables override defaults:

| Variable | Purpose | Default |
| --- | --- | --- |
| `E2E_DISPLAY` | Linux display: `openbox` (private Xvfb + openbox per job), `xvfb` (private Xvfb, no window manager) or `host` (current `DISPLAY`/`WAYLAND_DISPLAY`) | `openbox` |
| `E2E_SHARDS` | Native shard count (1-8) | 2 on Linux, fixed at 1 on Windows |
| `E2E_BALANCE` | `round-robin` ignores the recorded test durations | timing-balanced when durations exist |
| `E2E_POLL_INTERVAL_MS` | Poll interval of the native and browser `waitUntil` helpers | 100 |
| `E2E_TIMEOUT_SCALE` | Multiplier for E2E `waitUntil` timeouts | 1 |
| `TAURI_E2E_BINARY` | Configurator application under test | `src-tauri/target/release/acrn-configurator[.exe]` |
| `TAURI_DRIVER` | Tauri WebDriver adapter | `tauri-driver` |
| `WEBKIT_WEBDRIVER` | Linux native WebKit driver | `WebKitWebDriver` |
| `MINIBROWSER_BINARY` | Browser suite executable | `/usr/lib/x86_64-linux-gnu/webkit2gtk-4.1/MiniBrowser`, installed with `libwebkit2gtk-4.1-dev` on Debian and Ubuntu x86_64; set it on other architectures or layouts |
| `BROWSER_E2E_DIST` | Browser bundle directory the browser suite serves | `dist/` |
| `MSEDGEDRIVER` | Windows WebView2 driver; set an absolute path because `tauri-driver` does not search `PATH` for an explicit `--native-driver` value | unset, so `tauri-driver` searches `PATH` for `msedgedriver.exe` |

### Measure unit and E2E coverage

`VITE_COVERAGE=true` enables Istanbul instrumentation at build time.
`test:coverage` runs the Vitest suite, then the instrumented E2E flow, then the
combined gate:

```bash
yarn test:coverage
```

`test:e2e:coverage` builds an instrumented native binary with
`tauri build --no-bundle`. Its `beforeBuildCommand` (`yarn build:web`)
inherits `VITE_COVERAGE=true`, so the same step leaves the instrumented
browser bundle in `dist/`, which the browser suite serves without launching
Tauri; a separate `build:web:coverage` step would only rebuild the identical
bundle. The command then runs both E2E suites with `E2E_COVERAGE=true` and
runs the standalone E2E gate. `build:web:coverage` remains available to
rebuild only the instrumented browser bundle. The native build uses the same
generated schema and third-party inputs as a normal Tauri build; run
`make configurator` once after changing those inputs. The individual commands
are also available:

```bash
yarn test:unit:coverage
yarn test:e2e:coverage
yarn coverage:e2e:report
yarn coverage:report
```

The standalone gate requires at least 95% statements, branches, functions, and
lines across the source-mapped native and browser data, and prints the exact
hit/total counts and percentages. `E2E_COVERAGE_MIN` may raise the minimum but
cannot lower the committed 95% default. The native suite's own post-run check
uses `E2E_NATIVE_COVERAGE_MIN` (default 0), so raising the merged gate never
fails a native-only run. No file is excluded: an uncovered source stays in the
report and lowers the percentage. Counters without an original source
position are not counted, though: compiled Vue template code (render
functions, inline template handlers, `v-if` and ternary branches) often has
none and is dropped by the source-map remap, which shrinks the denominator.
`scripts/e2e-coverage.cjs` prints the raw and the remapped totals of each
input, lists the files that lost the most statements, and writes the
per-file loss to `coverage/e2e/remap-loss.json`. The loss is reported, not
enforced, because part of the raw count is compiler-generated code.

Both E2E inputs are canonicalized onto their original start position before
they are merged. The source-map remap has no end-column data (it emits
`Infinity`), which never matches the finite Vitest end columns, so merging the
raw locations would count every shared statement and branch twice. A runtime
`src` file whose source map resolves to no original position is recorded in
`coverage/e2e/dropped.json`; the combined gate fails if that file is not
measured by Vitest either, so it cannot disappear from both gates.

Coverage inputs and reports are separated by directory:

- `coverage/vitest/coverage-final.json`: unit/component input;
- `coverage/e2e/native.json` (serial runs) or `native-<n>.json` (one per
  parallel shard): raw native WebDriver input; both at once is refused as a
  leftover of an earlier run;
- `coverage/e2e/browser.json`: raw browser input;
- `coverage/e2e/merged.json`: both E2E inputs remapped once with their embedded
  source maps, canonicalized onto original start positions, and merged;
- `coverage/e2e/dropped.json`: src files the remap could not resolve, checked by
  the combined gate against the Vitest input;
- `coverage/e2e/remap-loss.json`: per input, raw and remapped counter totals
  and every file that lost counters in the remap;
- `coverage/e2e/merged.inputs.json`: the input files and modification times
  `merged.json` was built from. `scripts/coverage.cjs` refuses a `merged.json`
  when any input in `coverage/e2e/` is missing from this record or changed
  since, for example a shard written by a later run that failed before
  merging. A parallel coverage run deletes the inputs and these outputs
  before it starts, and a serial run deletes old shard files;
- `coverage/e2e/report/`: standalone all-E2E text, HTML, and JSON-summary
  report;
- `coverage/e2e/native-report/`: native-only source-mapped report for
  transparency; it never bypasses the all-E2E gate;
- `coverage/merged/coverage.json`: Vitest and E2E inputs canonicalized and
  merged once for nyc;
- `coverage/report/`: combined unit and E2E text, HTML, and JSON-summary
  reports.

`coverage:e2e:report` rebuilds the standalone E2E merged map and reports from
the existing raw data. `coverage:report` merges the existing Vitest data with
the already source-mapped E2E map and rebuilds the combined report without
rerunning either suite. `scripts/coverage.cjs` does not remap E2E data a second
time.

Raw E2E diagnostics remain under `test-results/e2e/`.

**Rebuild without `VITE_COVERAGE` before producing a release artifact.**

## Continuous integration packages

The [Configurator workflow](../../../.github/workflows/configurator.yml) runs
for pushes and pull requests that change the Configurator, its configuration
schemas, or its packaging inputs. It can also be started manually with **Run
workflow** in GitHub Actions.

A new push to the same branch cancels the run that is still in progress for
it. The workflow has three jobs:

| Job | Runner | Tests | Builds and checks |
| --- | --- | --- | --- |
| Linux packages | `ubuntu-22.04` | Unit and component tests, lint, typecheck, format; Rust tests, `cargo fmt`, clippy; engine and manager Python tests | `make configurator` (`.deb`), then RPM and AppImage |
| Windows installers | `windows-2022` | The same test steps, then the WebView2 E2E suite | MSI and NSIS installers; installs, launches and uninstalls both |
| Windows 11 installer check | `windows-11-arm` | None | Installs, launches and uninstalls the MSI and NSIS installers the Windows job uploaded |

Both build jobs use Node.js 22, Python 3.12 and Rust 1.90.0, generate the
schema inputs explicitly, and install the parent and editable engine packages
before the tests. The build jobs time out after 90 minutes and the installer
check after 30.

Each run uploads these artifacts and keeps them for 30 days:

| Artifact | Contents |
| --- | --- |
| `configurator-linux` | Debian, RPM, and AppImage packages |
| `configurator-windows` | MSI and NSIS installers (x64) |
| `configurator-windows-e2e` | WebView2 E2E diagnostics and the MSI install logs; uploaded even when the job fails |

The Windows job bundles the installers from the release executable, rebuilds
it with `yarn build:e2e`, and runs the WebView2 E2E suite
(`tests/e2e/windows.e2e.js`) against that build. It then silently installs,
launches, and uninstalls both the MSI and the NSIS installer. A third job,
"Windows 11 installer check", downloads the `configurator-windows` artifact of
the same run on the GitHub Windows 11 runner (`windows-11-arm`, where the x64
application runs under emulation) and installs, launches, and uninstalls both
installers again; it publishes the host's Windows edition and each window
title as notice annotations. A failed E2E test is printed as an error
annotation, which can be read without signing in, unlike the job log. The
Linux job runs no E2E
suite; run the Linux native and browser suites locally with `yarn test:e2e`
(they need no desktop session, see [Display environment](#display-environment)).
Each CI runner starts from a fresh checkout, so the Linux job also exercises
the network-dependent build described in
[Network access during the build](#network-access-during-the-build).

Download artifacts from the completed workflow run on the repository's
**Actions** page, or with the GitHub CLI (both need a GitHub login):

```bash
gh run list --workflow configurator.yml --limit 5
gh run download <run-id> --name configurator-linux
```

These CI packages are unsigned development builds, not signed
release installers. The latest local verification, and what has not been
verified yet, is recorded in section 8 and under Remaining Work of the
[refactoring plan](docs/refactoring-plan.md).

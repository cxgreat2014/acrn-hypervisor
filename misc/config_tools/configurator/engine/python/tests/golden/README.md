# Engine Golden Artifacts

`../test_engine_artifacts.py` compares the engine output for every bundled
Board + Scenario sample byte for byte with the files in `artifacts/`.

## Layout and Cases

Each sample has one directory, `artifacts/<board directory>/<scenario stem>/`:

| File | Meaning |
| --- | --- |
| `scenario.xml` | `populateDefaultValues` XML output for the raw sample |
| `config_summary.rst` | `generateConfigSummary` output for that XML |
| `launch/launch_user_vm_id<N>.sh` | `generateLaunchScript` output, present only when a Post-launched VM exists |
| `launch.error` | `<exception type>: <message>` when `generateLaunchScript` raises for the raw sample |

Cases are discovered from `misc/config_tools/data/*/` by `../golden_cases.py`:

- Only `*.xml` files directly inside a sample directory are considered.
- A file whose `<acrn-config>` root has a `board` attribute is the Board.
  Each directory with Scenarios must contain exactly one Board.
- A file whose `<acrn-config>` root has `<hv>` and `<vm>` children is a
  Scenario and becomes a case.
- Git symlinks are aliases, not cases. They are detected both as real
  symlinks and as the one-line placeholder files that Git writes when
  `core.symlinks=false` (the Windows default). The seven aliases are
  `cfl-k700-i7/{hybrid,shared}.xml`, `nuc11tnbi5/{hybrid,shared}.xml`,
  `tgl-vecow-spc-7100-Corei7/shared.xml`, and
  `whl-ipc-i5/{hybrid_rt,shared}.xml`; each points to a discovered sample.
- Any other XML file makes discovery fail, so new kinds of files are noticed.

On 2026-11-23 this yields 23 cases across 7 Boards. The test also fails when a
case has no expected directory or when an expected directory has no sample.

The pipeline in `golden_cases.generate_artifacts` follows the save pipeline:
populate defaults, generate `config_summary.rst` from the populated XML, and
call the launch generator only when the populated Scenario contains a
`POST_LAUNCHED_VM`. Validation is not repeated here; every sample passed
`validateScenario` with both the reference and the current engine when the
files were generated. The input is the raw sample XML, not the XML the
application rebuilds from its JSON document, so `scenario.xml` keeps the
sample's original formatting and is not the file the application writes.

`whl-ipc-i5/shared_launch_1user_vm_vxworks.xml` contains an empty
`<network/>` virtio device, so the case records `launch.error` instead of
launch scripts. The engine rejects a virtio network device without an
interface name before it calls the launch generator, and the file holds that
`IncompleteScenarioError` message; the reference engine fails later with
`AttributeError: 'NoneType' object has no attribute 'split'` (see "Changes
Since the Reference Output"). In the application the empty element is dropped
when the Scenario is imported, so saving that sample is not affected.

## Provenance

The expected files were generated on 2026-11-23 by the pre-refactor Pyodide
modules, not by the current engine:

- Reference commit: `2ffb4c0e40ee60fe78ffafc7dec81aa9da57fe04`
  ("configurator: update CI actions for Node.js 24"), the parent of
  `38d852a39` ("configurator: modularize the configurator"). `38d852a39`
  already changes the engine (`pyodide/dispatch.py` is added and the
  `loadBoard`, `loadScenario`, and `populateDefaultValues` signatures change),
  while `2ffb4c0e4` only touches the CI workflow. Its
  `configurator/pyodide/`, `scenario_config/`, `launch_config/`, `schema/`,
  and `library/` trees are identical to `master` (`37b1c13f9`).
- Entry points: `configurator/pyodide/populateDefaultValues.py`,
  `generateConfigSummary.py`, and `generateLaunchScript.py` of the reference
  commit, run natively.
- Inputs: `misc/config_tools/data` of the commit under test, so only code
  differences are compared.
- Runtime: the reference application loaded Pyodide 0.20.0 (Python 3.10.2)
  with the versions below. The same versions were installed natively in a
  temporary Python 3.10.22 virtual environment:
  `lxml==4.8.0 beautifulsoup4==4.11.0 soupsieve==2.3.2 xmltodict==0.12.0
  elementpath==2.5.0 xmlschema==1.9.2 defusedxml==0.7.1`. `docutils` 0.21.2
  and `Sphinx` 8.1.3 were added only to build the reference
  `scenario.json` (array and integer keys used to decide whether launch
  scripts are needed).

Cross-checks run at the same time, all byte-identical to the expected files:

- the reference modules on the current dependency set (Python 3.12.3,
  xmlschema 3.4.5, elementpath 4.8.0, lxml 6.1.3, xmltodict 1.0.4);
- the current `acrn_configurator_engine` natively on that dependency set;
- the current engine wheels inside the application's Pyodide 314.0.8
  runtime (Python 3.14.2, lxml 6.1.3, xmlschema 3.4.5, elementpath 4.8.0,
  xmltodict 0.12.0) under Node.js 22.

The four cases that existed before discovery became automatic
(`generic_board/{shared,hybrid,partitioned}` and
`nuc11tnbi5/shared_launch_6user_vm`) were already byte-identical to the
reference output.

### Changes Since the Reference Output

Each intentional difference from the reference output is listed here. Keep
these files when regenerating from the reference commit:

- `whl-ipc-i5/shared_launch_1user_vm_vxworks/launch.error` (2026-11-24): the
  engine now checks that every virtio network device of the VMs it generates
  launch scripts for has an interface name, and raises
  `IncompleteScenarioError` naming the device and the VM instead of letting
  the launch generator fail with an `AttributeError`. The file was rewritten
  with `UPDATE_GOLDEN=1`; it is the only file that changed, and the other 22
  cases stayed byte-identical.

### Regenerating from the Reference Commit

Run from the repository root; `$REF` is a temporary checkout and `$VENV` a
temporary virtual environment, both outside the repository.

```sh
REF=~/acrn-golden-ref
VENV=~/acrn-golden-ref-venv
git worktree add --detach "$REF" 2ffb4c0e40ee60fe78ffafc7dec81aa9da57fe04

# Python 3.10 matches Pyodide 0.20.0; for example `uv python install 3.10`.
python3.10 -m venv "$VENV"
"$VENV/bin/pip" install lxml==4.8.0 beautifulsoup4==4.11.0 soupsieve==2.3.2 \
    xmltodict==0.12.0 elementpath==2.5.0 xmlschema==1.9.2 defusedxml==0.7.1 \
    docutils sphinx

# Build resources the reference modules read at import time.
(cd "$REF/misc/config_tools" &&
    "$VENV/bin/python" scenario_config/schema_slicer.py &&
    xmllint --xinclude schema/datachecks.xsd > schema/allchecks.xsd &&
    "$VENV/bin/python" scenario_config/jsonschema/converter.py)

cd misc/config_tools/configurator/engine/python/tests/golden
PYTHONPATH="$REF/misc/config_tools" "$VENV/bin/python" reference_artifacts.py --list
PYTHONPATH="$REF/misc/config_tools" "$VENV/bin/python" reference_artifacts.py \
    --output artifacts            # add --case <board>/<scenario> to limit
cd -

git worktree remove --force "$REF"
rm -rf "$VENV"
```

The reference modules restore the old text of the files listed in "Changes
Since the Reference Output"; revert those files before committing.

`reference_artifacts.py` only uses the standard library and
`../golden_cases.py`, so the reference and current engines share discovery
and pipeline code.

## Application Save-Path Check

The native E2E suite (`tests/e2e/configurator.e2e.js`, tests named
"imports generic_board/<case>.xml and saves the golden artifacts") uses the
`generic_board/shared` and `generic_board/hybrid` directories. Each test starts
from an empty working folder, imports the Board and the Scenario through the
UI, saves with "Save Scenario and Launch Scripts", and compares the written
files with this directory:

- `config_summary.rst` and every `launch_*.sh` must be byte-identical, and the
  set of launch script names must match `launch/` exactly.
- `scenario.xml` is compared semantically, not byte for byte. The expected file
  is the engine's `populateDefaultValues` output for the raw sample, which
  keeps the sample's formatting, appends populated defaults at the end of each
  parent, and keeps empty elements such as `<IVSHMEM />`. The application
  writes the XML from its JSON document with `convertScenarioToXML`: an XML
  declaration, two-space indentation, JSON key order, and no empty elements.
  Both files are parsed, comments and whitespace-only text are ignored, empty
  elements are dropped, and children are sorted by element name with a stable
  sort, so repeated elements (`vm`, `vuart_connection`, `endpoint`, `pcpu`,
  ...) keep their order. Every remaining element name, attribute, and text
  value must match.

A golden update for these two cases therefore also changes what the E2E check
expects; run `yarn test:e2e` after `UPDATE_GOLDEN=1`.

## Update Workflow

Comparison is the default. Expected files change only through an explicit,
reviewable step:

- **New sample**: generate its directory with `reference_artifacts.py` as
  above, then run the test. If the current engine differs, find the cause
  before committing; do not copy the current output over the reference
  output.
- **Intentional output change** (for example a generator fix): run the suite
  with `UPDATE_GOLDEN=1`, review every byte in `git diff`, and explain the
  change in the commit message:

  ```sh
  cd misc/config_tools/configurator
  UPDATE_GOLDEN=1 python -m unittest discover -s engine/python/tests -p "test_engine_artifacts.py"
  git diff --stat -- engine/python/tests/golden/artifacts
  ```

  `UPDATE_GOLDEN=1` rewrites the files of every discovered case, removes
  launch scripts that are no longer generated, and leaves directories of
  removed samples for the stale-directory check to report.
- **Removed sample**: delete its `artifacts/<board>/<scenario>/` directory.

`.gitattributes` files keep every expected file on LF line endings so the
comparison also holds on Windows checkouts.

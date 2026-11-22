"""Shared helpers for the byte-for-byte golden artifact tests.

This module is imported by ``test_engine_artifacts.py`` and by
``golden/reference_artifacts.py``. The latter runs the pre-refactor Pyodide
modules on an older Python and dependency set, so keep this module limited to
the Python standard library and to syntax supported by Python 3.8.
"""

import contextlib
import io
import json
import os
import xml.etree.ElementTree as ElementTree
from pathlib import Path


TESTS_DIR = Path(__file__).resolve().parent
ARTIFACTS_DIR = TESTS_DIR / "golden" / "artifacts"
# tests -> python -> engine -> configurator -> config_tools
CONFIG_TOOLS_DIR = TESTS_DIR.parents[3]
DATA_DIR = CONFIG_TOOLS_DIR / "data"

SCENARIO_FILE = "scenario.xml"
CONFIG_SUMMARY_FILE = "config_summary.rst"
LAUNCH_DIR = "launch"
LAUNCH_ERROR_FILE = "launch.error"


class SampleDiscoveryError(Exception):
    pass


class GoldenCase:
    """One Board + Scenario sample from ``misc/config_tools/data``."""

    def __init__(self, board_path, scenario_path):
        self.board_path = board_path
        self.scenario_path = scenario_path

    @property
    def name(self):
        return "{}/{}".format(self.scenario_path.parent.name, self.scenario_path.stem)

    @property
    def artifact_dir(self):
        return ARTIFACTS_DIR / self.scenario_path.parent.name / self.scenario_path.stem

    def __repr__(self):
        return "GoldenCase({!r})".format(self.name)


def _alias_target(path):
    """Return the sibling name when ``path`` is a Git symlink, else ``None``.

    Git creates real symlinks on Linux. With ``core.symlinks=false`` (the
    Windows default) it writes a one-line file holding the link target
    instead. Both forms are aliases of another sample in the same directory.
    """
    if path.is_symlink():
        return os.path.basename(os.readlink(str(path)))
    content = path.read_bytes()
    if content.lstrip().startswith(b"<"):
        return None
    target = content.decode("utf-8").strip()
    if target and "/" not in target and (path.parent / target).is_file():
        return target
    raise SampleDiscoveryError("{} is neither XML nor a Git symlink".format(path))


def _classify(path):
    root = ElementTree.parse(str(path)).getroot()
    if root.tag != "acrn-config":
        return None
    if "board" in root.attrib:
        return "board"
    child_tags = {child.tag for child in root}
    if "hv" in child_tags and "vm" in child_tags:
        return "scenario"
    return None


def discover_samples(data_dir=DATA_DIR):
    """Return ``(cases, aliases)`` for every Board + Scenario sample.

    ``aliases`` maps each Git-symlinked Scenario path to the path it points
    to. Aliases are not separate cases because their content is identical to
    the target sample.
    """
    data_dir = Path(data_dir)
    if not data_dir.is_dir():
        raise SampleDiscoveryError("sample directory {} does not exist".format(data_dir))

    cases = []
    aliases = {}
    for sample_dir in sorted(path for path in data_dir.iterdir() if path.is_dir()):
        boards = []
        scenarios = []
        for xml_path in sorted(sample_dir.glob("*.xml")):
            target = _alias_target(xml_path)
            if target is not None:
                aliases[xml_path] = sample_dir / target
                continue
            kind = _classify(xml_path)
            if kind == "board":
                boards.append(xml_path)
            elif kind == "scenario":
                scenarios.append(xml_path)
            else:
                raise SampleDiscoveryError(
                    "{} is neither a Board nor a Scenario XML file".format(xml_path)
                )
        if not scenarios:
            continue
        if len(boards) != 1:
            raise SampleDiscoveryError(
                "{} must contain exactly one Board XML file, found {}".format(
                    sample_dir, [path.name for path in boards]
                )
            )
        cases.extend(GoldenCase(boards[0], scenario) for scenario in scenarios)
    return cases, aliases


def _post_launched_vm_present(populated_json):
    vms = populated_json["acrn-config"].get("vm", [])
    if isinstance(vms, dict):
        vms = [vms]
    return any(vm["load_order"] == "POST_LAUNCHED_VM" for vm in vms)


def generate_artifacts(case, populate_default_values, generate_config_summary, generate_launch_script):
    """Produce ``{relative path: text}`` for one case.

    The callables are the engine entry points. ``populate_default_values``
    takes the source Scenario text; the other two take Board and Scenario
    text. The sequence mirrors the save pipeline: populate defaults, write
    ``scenario.xml``, generate ``config_summary.rst``, and generate launch
    scripts only when a Post-launched VM exists.
    """
    board = case.board_path.read_text(encoding="utf-8")
    source_scenario = case.scenario_path.read_text(encoding="utf-8")

    # convert_result prints its JSON on native Python; keep that diagnostic
    # output out of the unittest result stream.
    with contextlib.redirect_stdout(io.StringIO()):
        populated = json.loads(populate_default_values(source_scenario))
        scenario = populated["xml"]
        artifacts = {
            SCENARIO_FILE: scenario,
            CONFIG_SUMMARY_FILE: generate_config_summary(board, scenario),
        }
        # Calling the launch generator without a Post-launched VM is invalid;
        # the save pipeline skips it and produces no launch scripts.
        if _post_launched_vm_present(populated["json"]):
            try:
                launch_scripts = json.loads(generate_launch_script(board, scenario))
            except Exception as error:
                # Some raw samples contain empty elements that the UI drops on
                # import but the launch generator cannot handle. Record the
                # failure so that it, too, is compared byte for byte.
                artifacts[LAUNCH_ERROR_FILE] = "{}: {}\n".format(type(error).__name__, error)
            else:
                for filename, script in launch_scripts.items():
                    artifacts["{}/{}".format(LAUNCH_DIR, filename)] = script
    return artifacts


def read_expected_artifacts(artifact_dir):
    """Return ``{relative path: bytes}`` for the stored expected files."""
    artifact_dir = Path(artifact_dir)
    expected = {}
    for path in sorted(artifact_dir.rglob("*")):
        if path.is_file():
            expected[path.relative_to(artifact_dir).as_posix()] = path.read_bytes()
    return expected


def write_artifacts(artifact_dir, artifacts):
    """Replace the expected files in ``artifact_dir`` with ``artifacts``."""
    artifact_dir = Path(artifact_dir)
    for relative_path in read_expected_artifacts(artifact_dir):
        if relative_path not in artifacts:
            (artifact_dir / relative_path).unlink()
    launch_dir = artifact_dir / LAUNCH_DIR
    if launch_dir.is_dir() and not any(launch_dir.iterdir()):
        launch_dir.rmdir()
    for relative_path, text in artifacts.items():
        path = artifact_dir / relative_path
        path.parent.mkdir(parents=True, exist_ok=True)
        # Write bytes so the files hold LF line endings on every platform.
        path.write_bytes(text.encode("utf-8"))

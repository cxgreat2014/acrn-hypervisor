import contextlib
import io
import json
from pathlib import Path
import unittest

import data
import schema
from scenario_config.jsonschema.converter import XS2JS


ARTIFACTS_DIR = Path(__file__).resolve().parent / "golden" / "artifacts"
DATA_DIR = Path(data.__file__).resolve().parent
SCHEMA_DIR = Path(schema.__file__).resolve().parent

CASES = {
    "generic-board-shared": (
        "generic_board/generic_board.xml",
        "generic_board/shared.xml",
    ),
    "generic-board-hybrid": (
        "generic_board/generic_board.xml",
        "generic_board/hybrid.xml",
    ),
    "generic-board-partitioned": (
        "generic_board/generic_board.xml",
        "generic_board/partitioned.xml",
    ),
    "nuc11-shared-six-user-vms": (
        "nuc11tnbi5/nuc11tnbi5.xml",
        "nuc11tnbi5/shared_launch_6user_vm.xml",
    ),
}


class EngineArtifactTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.scenario_json_schema = json.dumps(
            XS2JS(SCHEMA_DIR / "sliced.xsd", ["dynamicEnum"], {}).get_json_schema()
        )

        from acrn_configurator_engine import (
            generate_config_summary,
            generate_launch_script,
            populate_default_values,
        )

        cls.generate_config_summary = staticmethod(generate_config_summary.main)
        cls.generate_launch_script = staticmethod(generate_launch_script.main)
        cls.populate_default_values = staticmethod(populate_default_values.main)

    def assert_artifact_bytes(self, case_name, relative_path, generated_text):
        generated = generated_text.encode("utf-8")
        expected_path = ARTIFACTS_DIR / case_name / relative_path
        expected = expected_path.read_bytes()
        if generated != expected:
            self.fail(
                f"{case_name}/{relative_path} differs byte-for-byte: "
                f"expected {len(expected)} bytes, generated {len(generated)} bytes"
            )

    def test_engine_artifacts_match_golden_files(self):
        for case_name, (board_relative_path, scenario_relative_path) in CASES.items():
            with self.subTest(case=case_name):
                board = (DATA_DIR / board_relative_path).read_text(encoding="utf-8")
                source_scenario = (DATA_DIR / scenario_relative_path).read_text(
                    encoding="utf-8"
                )

                launch_dir = ARTIFACTS_DIR / case_name / "launch"
                expected_launch_names = (
                    {path.name for path in launch_dir.iterdir() if path.is_file()}
                    if launch_dir.is_dir()
                    else set()
                )

                # convert_result prints its JSON on native Python; keep that
                # diagnostic output out of the unittest result stream.
                with contextlib.redirect_stdout(io.StringIO()):
                    populated = json.loads(
                        self.populate_default_values(
                            source_scenario, self.scenario_json_schema
                        )
                    )
                    scenario = populated["xml"]
                    summary = self.generate_config_summary(board, scenario)
                    scenario_data = populated["json"]["acrn-config"]
                    vms = scenario_data.get("vm", [])
                    if isinstance(vms, dict):
                        vms = [vms]
                    need_save_launch_script = any(
                        vm["load_order"] == "POST_LAUNCHED_VM" for vm in vms
                    )
                    # Mirror the save pipeline's explicit skip decision. Calling
                    # the launch generator without a post-launched VM is invalid;
                    # the no-post-VM case must still produce an empty artifact set.
                    launch_scripts = (
                        json.loads(self.generate_launch_script(board, scenario))
                        if need_save_launch_script
                        else {}
                    )

                self.assert_artifact_bytes(case_name, "scenario.xml", scenario)
                self.assert_artifact_bytes(case_name, "config_summary.rst", summary)

                self.assertEqual(
                    set(launch_scripts),
                    expected_launch_names,
                    f"{case_name}: generated launch filename set differs",
                )
                for filename, script in launch_scripts.items():
                    self.assert_artifact_bytes(
                        case_name, Path("launch") / filename, script
                    )


if __name__ == "__main__":
    unittest.main()

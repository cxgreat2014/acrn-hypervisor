"""Byte-for-byte comparison of engine artifacts with golden files.

Every Board + Scenario sample under ``misc/config_tools/data`` is a case. The
expected files live in ``golden/artifacts/<board directory>/<scenario>/``;
see ``golden/README.md`` for their provenance and the update workflow.

Set ``UPDATE_GOLDEN=1`` to overwrite the expected files with the current
engine output instead of comparing against them.
"""

import difflib
import json
import os
from pathlib import Path
import unittest

import schema
from scenario_config.jsonschema.converter import XS2JS

from golden_cases import (
    ARTIFACTS_DIR,
    discover_samples,
    generate_artifacts,
    read_expected_artifacts,
    write_artifacts,
)


SCHEMA_DIR = Path(schema.__file__).resolve().parent
UPDATE_GOLDEN = os.environ.get("UPDATE_GOLDEN") == "1"

# Samples that were compared before discovery was automatic; losing any of
# them indicates a discovery bug rather than a removed sample.
REQUIRED_CASES = {
    "generic_board/shared",
    "generic_board/hybrid",
    "generic_board/partitioned",
    "nuc11tnbi5/shared_launch_6user_vm",
}


def describe_difference(relative_path, expected, generated):
    diff = difflib.unified_diff(
        expected.decode("utf-8", "replace").splitlines(keepends=True),
        generated.decode("utf-8", "replace").splitlines(keepends=True),
        fromfile="expected/" + relative_path,
        tofile="generated/" + relative_path,
        n=1,
    )
    excerpt = "".join(list(diff)[:40])
    return (
        f"{relative_path} differs byte-for-byte: expected {len(expected)} bytes, "
        f"generated {len(generated)} bytes\n{excerpt}"
    )


class EngineArtifactTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.cases, cls.aliases = discover_samples()

        scenario_json_schema = json.dumps(
            XS2JS(SCHEMA_DIR / "sliced.xsd", ["dynamicEnum"], {}).get_json_schema()
        )

        from acrn_configurator_engine import (
            generate_config_summary,
            generate_launch_script,
            populate_default_values,
        )

        cls.engine = (
            lambda scenario: populate_default_values.main(scenario, scenario_json_schema),
            generate_config_summary.main,
            generate_launch_script.main,
        )

    def test_samples_are_discovered(self):
        names = {case.name for case in self.cases}
        self.assertLessEqual(REQUIRED_CASES, names)

        scenario_paths = {case.scenario_path for case in self.cases}
        for alias, target in self.aliases.items():
            self.assertIn(target, scenario_paths, f"{alias} must alias a discovered Scenario")

    def test_every_golden_directory_has_a_sample(self):
        names = {case.name for case in self.cases}
        stored = {
            path.relative_to(ARTIFACTS_DIR).as_posix()
            for path in ARTIFACTS_DIR.glob("*/*")
            if path.is_dir()
        }
        self.assertEqual(
            set(),
            stored - names,
            "golden artifact directories without a matching sample; remove them",
        )

    def test_engine_artifacts_match_golden_files(self):
        for case in self.cases:
            with self.subTest(case=case.name):
                artifacts = generate_artifacts(case, *self.engine)
                if UPDATE_GOLDEN:
                    write_artifacts(case.artifact_dir, artifacts)
                    continue
                generated = {
                    relative_path: text.encode("utf-8")
                    for relative_path, text in artifacts.items()
                }

                if not case.artifact_dir.is_dir():
                    self.fail(
                        f"no golden artifacts for {case.name} in {case.artifact_dir}; "
                        "generate them from the reference commit with "
                        "golden/reference_artifacts.py as described in golden/README.md "
                        "(or rerun with UPDATE_GOLDEN=1 for an intentional, reviewed change)"
                    )

                expected = read_expected_artifacts(case.artifact_dir)
                self.assertEqual(
                    sorted(expected),
                    sorted(generated),
                    f"{case.name}: generated artifact file set differs",
                )
                for relative_path, content in generated.items():
                    if content != expected[relative_path]:
                        self.fail(
                            f"{case.name}/"
                            + describe_difference(relative_path, expected[relative_path], content)
                        )


if __name__ == "__main__":
    unittest.main()

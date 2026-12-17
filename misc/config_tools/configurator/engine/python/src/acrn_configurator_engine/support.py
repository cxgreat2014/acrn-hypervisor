# SPDX-License-Identifier: BSD-3-Clause

import json
import sys
from pathlib import Path

import schema


schema_dir = Path(schema.__file__).resolve().parent
board_xml_schema_path = schema_dir / "board.xsd"
scenario_xml_schema_path = schema_dir / "sliced.xsd"
datachecks_xml_schema_path = schema_dir / "allchecks.xsd"
scenario_structure_xml_schema_path = schema_dir / "scenario_structure.xsd"

IS_WEB = sys.platform == "emscripten"


class IncompleteScenarioError(ValueError):
    """A Scenario lacks a value that an artifact generator needs.

    Raised for input that the XML schema and the data checks accept but that a
    generator cannot turn into an artifact. The message names the VM and the
    setting and is meant to be shown to the user as it is.
    """


def convert_result(result):
    if not IS_WEB:
        print(json.dumps(result, indent="  "))
    return json.dumps(result)


def write_temp_file(tmpdir, file_dict: dict):
    temp_path = Path(tmpdir)
    for filename, content in file_dict.items():
        with (temp_path / filename).open("w", encoding="utf-8") as file:
            file.write(content)

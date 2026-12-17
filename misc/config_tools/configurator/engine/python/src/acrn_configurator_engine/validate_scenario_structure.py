# SPDX-License-Identifier: BSD-3-Clause

from pathlib import Path
from tempfile import TemporaryDirectory

from scenario_config.default_populator import DefaultValuePopulatingStage
from scenario_config.pipeline import PipelineEngine, PipelineObject
from scenario_config.validator import SyntacticValidationStage, ValidatorConstructionByFileStage
from scenario_config.xml_loader import XMLLoadStage

from .support import scenario_structure_xml_schema_path, write_temp_file


def main(scenario):
    pipeline = PipelineEngine(["scenario_path", "schema_path", "datachecks_path"])
    pipeline.add_stages([
        ValidatorConstructionByFileStage(),
        XMLLoadStage("schema"),
        XMLLoadStage("scenario"),
        DefaultValuePopulatingStage(),
        SyntacticValidationStage(),
    ])

    try:
        with TemporaryDirectory() as tmpdir:
            write_temp_file(tmpdir, {"scenario.xml": scenario})
            scenario_file_path = Path(tmpdir) / "scenario.xml"

            obj = PipelineObject(
                scenario_path=scenario_file_path,
                schema_path=scenario_structure_xml_schema_path,
                datachecks_path=None,
            )
            pipeline.run(obj)

            validate_result = obj.get("syntactic_errors")
            return "\n\n".join(map(lambda x: x["message"], validate_result))
    except Exception as e:
        return str(e)

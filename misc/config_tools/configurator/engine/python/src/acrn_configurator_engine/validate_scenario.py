# SPDX-License-Identifier: BSD-3-Clause

from pathlib import Path
from tempfile import TemporaryDirectory

import elementpath

# elementpath 4 removed TypedElement, while acrn-config-tools 3.0 still refers
# to it in its XPath overlay. Its ElementNode wrapper has the same .elem
# unwrapping requirement when xmlschema evaluates assertions.
if not hasattr(elementpath, "TypedElement"):
    elementpath.TypedElement = elementpath.ElementNode

from scenario_config.default_populator import DefaultValuePopulatingStage
from scenario_config.lxml_loader import LXMLLoadStage
from scenario_config.pipeline import PipelineEngine, PipelineObject
from scenario_config.validator import (
    SemanticValidationStage,
    SyntacticValidationStage,
    ValidatorConstructionByFileStage,
)

from .support import (
    convert_result,
    datachecks_xml_schema_path,
    scenario_xml_schema_path,
    write_temp_file,
)


def main(board, scenario):
    pipeline = PipelineEngine(["board_path", "scenario_path", "schema_path", "datachecks_path"])
    stages = [
        ValidatorConstructionByFileStage(),
        LXMLLoadStage("schema"),
        LXMLLoadStage("board"),
        LXMLLoadStage("scenario"),
        DefaultValuePopulatingStage(),
        SyntacticValidationStage(),
        SemanticValidationStage(),
    ]

    pipeline.add_stages(stages)
    with TemporaryDirectory() as tmpdir:
        write_temp_file(tmpdir, {"board.xml": board, "scenario.xml": scenario})
        board_file_path = Path(tmpdir) / "board.xml"
        scenario_file_path = Path(tmpdir) / "scenario.xml"

        obj = PipelineObject(
            board_path=board_file_path,
            scenario_path=scenario_file_path,
            schema_path=scenario_xml_schema_path,
            datachecks_path=datachecks_xml_schema_path,
        )
        pipeline.run(obj)

        syntactic_errors = obj.get("syntactic_errors")
        semantic_errors = obj.get("semantic_errors")
        return convert_result({"syntactic_errors": syntactic_errors, "semantic_errors": semantic_errors})

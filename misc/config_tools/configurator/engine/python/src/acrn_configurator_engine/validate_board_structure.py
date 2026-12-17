# SPDX-License-Identifier: BSD-3-Clause

from pathlib import Path
from tempfile import TemporaryDirectory

from scenario_config.pipeline import PipelineEngine, PipelineObject
from scenario_config.validator import SyntacticValidationStage, ValidatorConstructionByFileStage
from scenario_config.xml_loader import XMLLoadStage

from .support import board_xml_schema_path, write_temp_file


def main(board):
    pipeline = PipelineEngine(["board_path", "schema_path", "datachecks_path"])
    pipeline.add_stages([
        ValidatorConstructionByFileStage(),
        XMLLoadStage("board"),
        SyntacticValidationStage(etree_tag="board"),
    ])

    try:
        with TemporaryDirectory() as tmpdir:
            write_temp_file(tmpdir, {"board.xml": board})
            board_file_path = Path(tmpdir) / "board.xml"

            obj = PipelineObject(
                board_path=board_file_path,
                schema_path=board_xml_schema_path,
                datachecks_path=None,
            )
            pipeline.run(obj)

            validate_result = obj.get("syntactic_errors")
            return "\n\n".join(map(lambda x: x["message"], validate_result))
    except Exception as e:
        return str(e)

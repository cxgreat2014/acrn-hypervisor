# SPDX-License-Identifier: BSD-3-Clause

from pathlib import Path
from tempfile import TemporaryDirectory

from scenario_config.config_summary import main as config_summary_gen_main

from .support import write_temp_file


def generate_config_summary(board, scenario):
    """

    :param board: board xml text
    :param scenario: scenario xml text
    """
    with TemporaryDirectory() as tmpdir:
        write_temp_file(tmpdir, {"board.xml": board, "scenario.xml": scenario})

        board_file_path = Path(tmpdir) / "board.xml"
        scenario_file_path = Path(tmpdir) / "scenario.xml"
        config_summary_path = Path(tmpdir) / "config_summary.rst"

        config_summary_gen_main(board_file_path, scenario_file_path, config_summary_path)

        with config_summary_path.open(encoding="utf-8") as config_summary_file:
            config_summary_content = config_summary_file.read()
    return config_summary_content


main = generate_config_summary

import os
from pathlib import Path
from tempfile import TemporaryDirectory

from launch_config.launch_cfg_gen import main as launch_cfg_gen_main

from .support import convert_result, write_temp_file


def generate_launch_script(board, scenario, user_vm_id=0):
    """

    :param board: board xml text
    :param scenario: scenario xml text
    :param user_vm_id: the vm which you want to generate launch script, will generate all launch script if it set to zero
    """
    launch_scripts = {}
    with TemporaryDirectory() as tmpdir:
        write_temp_file(tmpdir, {"board.xml": board, "scenario.xml": scenario})

        board_file_path = Path(tmpdir) / "board.xml"
        scenario_file_path = Path(tmpdir) / "scenario.xml"
        launch_script_output_dir = Path(tmpdir) / "output"

        launch_cfg_gen_main(board_file_path, scenario_file_path, user_vm_id, launch_script_output_dir)

        for filename in os.listdir(launch_script_output_dir):
            abs_name = launch_script_output_dir / str(filename)
            with abs_name.open(encoding="utf-8") as launch_script_file:
                launch_scripts[filename] = launch_script_file.read()
    return convert_result(launch_scripts)


main = generate_launch_script

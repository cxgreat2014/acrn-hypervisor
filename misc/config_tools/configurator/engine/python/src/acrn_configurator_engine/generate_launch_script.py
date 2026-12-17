# SPDX-License-Identifier: BSD-3-Clause

import os
from pathlib import Path
from tempfile import TemporaryDirectory

from defusedxml.lxml import parse
from launch_config.launch_cfg_gen import main as launch_cfg_gen_main

from .support import IncompleteScenarioError, convert_result, write_temp_file


def _vms_to_generate(scenario_etree, user_vm_id):
    """Return the VM elements the launch generator writes scripts for.

    This mirrors the selection in ``launch_cfg_gen.main``. When the Scenario
    has no Service VM the generator writes nothing, so nothing is returned.
    """
    post_vms = scenario_etree.xpath("//vm[load_order = 'POST_LAUNCHED_VM']")
    service_vm_ids = scenario_etree.xpath("//vm[load_order = 'SERVICE_VM']/@id")
    if not service_vm_ids:
        return []
    if user_vm_id == 0:
        return post_vms
    wanted_id = user_vm_id + int(service_vm_ids[0])
    return [vm for vm in post_vms if int(vm.get("id")) == wanted_id]


def check_virtio_network_interface_names(scenario_file_path, user_vm_id=0):
    """Reject virtio network devices without an interface name.

    The XML schema makes ``interface_name`` optional and no data check covers
    it, so such a Scenario passes validation, but the launch generator needs
    the name to build the ``tap=`` option and fails with an AttributeError.
    Report every affected device by VM instead. The file is read with the
    parser and XPath expressions the generator uses, so the check selects the
    same elements and does not affect Scenarios the generator accepts.
    """
    scenario_etree = parse(str(scenario_file_path))
    missing = []
    for vm in _vms_to_generate(scenario_etree, user_vm_id):
        networks = vm.xpath(".//virtio_devices/network")
        for index, network in enumerate(networks, start=1):
            interface_name = network.xpath("./interface_name/text()")
            if interface_name and interface_name[0].strip():
                continue
            vm_name = (vm.findtext("name") or "").strip() or "(unnamed)"
            missing.append(
                f'virtio network device {index} of VM "{vm_name}" (id {vm.get("id")})'
            )
    if missing:
        if len(missing) == 1:
            subject, verb, fix = missing[0], "has", "or remove the device"
        else:
            subject, verb, fix = "; ".join(missing), "have", "or remove the devices"
        raise IncompleteScenarioError(
            f"Cannot generate launch scripts: {subject} {verb} no network "
            f"interface name. Enter the interface name {fix}."
        )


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

        check_virtio_network_interface_names(scenario_file_path, user_vm_id)
        launch_cfg_gen_main(board_file_path, scenario_file_path, user_vm_id, launch_script_output_dir)

        for filename in os.listdir(launch_script_output_dir):
            abs_name = launch_script_output_dir / str(filename)
            with abs_name.open(encoding="utf-8") as launch_script_file:
                launch_scripts[filename] = launch_script_file.read()
    return convert_result(launch_scripts)


main = generate_launch_script

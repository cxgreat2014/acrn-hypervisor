# SPDX-License-Identifier: BSD-3-Clause

"""Pin the results of the Scenario data checks (schema/checks/*.xsd).

Every case edits the bundled adl-asrock Board and shared Scenario so that at
least one check fails. ``golden/data_checks.json`` records which checks fail
and what they report. Run with ``UPDATE_DATA_CHECKS=1`` to record it again
after a deliberate change of the checks.
"""

import copy
import json
import logging
import os
import re
from pathlib import Path
import unittest
from unittest import mock
import warnings

from lxml import etree

import data
import schema

# Importing the engine operation prepares elementpath for the ACRN XPath
# functions before xmlschema binds its parser.
import acrn_configurator_engine.validate_scenario  # noqa: F401
from acrn_configurator_engine.support import scenario_xml_schema_path
from scenario_config.validator import ScenarioValidator

DATA_DIR = Path(data.__file__).resolve().parent
SCHEMA_DIR = Path(schema.__file__).resolve().parent
GOLDEN = Path(__file__).resolve().parent / "golden" / "data_checks.json"
XS = "{http://www.w3.org/2001/XMLSchema}"

VM1 = "POST_STD_VM1"
VM2 = "POST_STD_VM2"
RTVM = "POST_RT_VM1"
SERVICE_VM = "ACRN_Service_VM"


def vm(scenario, name):
    return scenario.xpath("vm[name=$name]", name=name)[0]


def sub(parent, path, text=None, new=False):
    """Return the element at ``path`` below ``parent``, creating what is missing.

    With ``new`` the last element is always added, also next to an equal one.
    """
    names = path.split("/")
    node = parent
    for index, name in enumerate(names):
        child = None if (new and index == len(names) - 1) else node.find(name)
        if child is None:
            child = etree.SubElement(node, name)
        node = child
    if text is not None:
        node.text = text
    return node


def ivshmem_vm(scenario, region_name, vm_name, vbdf):
    ivshmem = sub(scenario.find("hv"), "FEATURES/IVSHMEM")
    region = ivshmem.xpath("IVSHMEM_REGION[NAME=$name]", name=region_name)
    if region:
        region = region[0]
    else:
        region = sub(ivshmem, "IVSHMEM_REGION", new=True)
        sub(region, "NAME", region_name)
    entry = sub(region, "IVSHMEM_VMS/IVSHMEM_VM", new=True)
    sub(entry, "VM_NAME", vm_name)
    sub(entry, "VBDF", vbdf)
    return entry


def gpu(scenario, vm_name, display_type, displays):
    device = sub(vm(scenario, vm_name), "virtio_devices/gpu", new=True)
    sub(device, "display_type", display_type)
    for fields in displays:
        display = sub(device, "displays/display", new=True)
        for name, text in fields.items():
            sub(display, name, text)


def window(resolution="1920x1080", horizontal="0", vertical="0"):
    return {
        "window_resolutions": resolution,
        "horizontal_offset": horizontal,
        "vertical_offset": vertical,
    }


def endpoint(scenario, vm_name):
    return scenario.xpath("hv//endpoint[vm_name=$name]", name=vm_name)[0]


def software_sram(board, **fields):
    cache = board.xpath("caches/cache[@level='3']")[0]
    capability = etree.SubElement(cache, "capability", id="Software SRAM")
    for name, text in fields.items():
        sub(capability, name, text)
    return cache


def pcpu_not_on_board(scenario, board):
    vm(scenario, VM1).find(".//pcpu_id").text = "999"


def pcpu_twice_in_one_vm(scenario, board):
    affinity = vm(scenario, VM1).find("cpu_affinity")
    affinity.append(copy.deepcopy(affinity.find("pcpu")))


def rtvm_pcpu_shared(scenario, board):
    pcpu = copy.deepcopy(vm(scenario, RTVM).find("cpu_affinity/pcpu"))
    vm(scenario, VM1).find("cpu_affinity").append(pcpu)


def owned_pcpu_shared(scenario, board):
    sub(vm(scenario, VM1), "own_pcpu", "y")


def vm_without_pcpu(scenario, board):
    affinity = vm(scenario, VM1).find("cpu_affinity")
    for pcpu in list(affinity):
        affinity.remove(pcpu)


def mixed_core_types(scenario, board):
    atom = board.xpath("processors//thread[core_type='Atom']/cpu_id")[0].text
    vm(scenario, VM1).findall(".//pcpu_id")[1].text = atom


def rtvm_on_pcpu0(scenario, board):
    vm(scenario, RTVM).find(".//pcpu_id").text = "0"


def vuart_timer_on_lapic_pt_pcpu(scenario, board):
    pcpu = vm(scenario, RTVM).find(".//pcpu_id").text
    sub(scenario.find("hv"), "DEBUG_OPTIONS/VUART_TIMER_PCPU", pcpu)


def ivshmem_vm_twice_in_region(scenario, board):
    ivshmem_vm(scenario, "region", VM1, "00:08.0")
    ivshmem_vm(scenario, "region", VM1, "00:09.0")


def ivshmem_region_without_name(scenario, board):
    ivshmem_vm(scenario, "", VM1, "00:08.0")


def tpm2_and_p2sb(scenario, board):
    sub(vm(scenario, VM1), "mmio_resources/TPM2", "y")
    sub(vm(scenario, VM1), "mmio_resources/p2sb", "y")


def pci_device_in_two_vms(scenario, board):
    for name in (VM1, VM2):
        sub(vm(scenario, name), "pci_devs/pci_dev", "00:14.0 USB controller", new=True)


def vcat_without_rdt(scenario, board):
    scenario.find(".//VCAT_ENABLED").text = "y"


def cdp_not_on_every_cache(scenario, board):
    scenario.find(".//RDT_ENABLED").text = "y"
    scenario.find(".//CDP_ENABLED").text = "y"


def vm_vcat_without_hv_vcat(scenario, board):
    sub(vm(scenario, VM1), "virtual_cat_support", "y")


def vcat_vm_without_virtual_clos(scenario, board):
    scenario.find(".//RDT_ENABLED").text = "y"
    scenario.find(".//VCAT_ENABLED").text = "y"
    sub(vm(scenario, VM1), "virtual_cat_support", "y")
    sub(vm(scenario, VM1), "virtual_cat_number", "0")


def service_vm_lapic_passthrough(scenario, board):
    sub(vm(scenario, SERVICE_VM), "lapic_passthrough", "y")


def pre_rtvm_with_low_software_sram(scenario, board):
    vm(scenario, VM1).find("load_order").text = "PRE_LAUNCHED_VM"
    vm(scenario, VM1).find("vm_type").text = "RTVM"
    software_sram(board, start="0x90000000", end="0x90100000")


def cache_allocation(scenario, board, masks):
    cache = board.xpath("caches/cache[@level='3']")[0]
    allocation = sub(scenario.find("hv"), "CACHE_REGION/CACHE_ALLOCATION")
    sub(allocation, "CACHE_ID", cache.get("id"))
    sub(allocation, "CACHE_LEVEL", "3")
    for vcpu, mask in enumerate(masks):
        policy = sub(allocation, "POLICY", new=True)
        for name, text in (("VM", VM1), ("VCPU", str(vcpu)), ("TYPE", "Unified"), ("CLOS_MASK", mask)):
            sub(policy, name, text)


def too_few_clos_ids(scenario, board):
    scenario.find(".//RDT_ENABLED").text = "y"
    cache_allocation(scenario, board, ["0x1", "0x2"])
    for clos_number in board.xpath("caches/cache/capability[@id='CAT']/clos_number"):
        clos_number.text = "1"


def clos_mask_overlaps_software_sram(scenario, board):
    software_sram(board, waymask="0x3")
    cache_allocation(scenario, board, ["0x1"])


def vbdf_twice_in_one_vm(scenario, board):
    ivshmem_vm(scenario, "region", VM1, endpoint(scenario, VM1).find("vbdf").text)


def service_vm_vbdf_of_physical_device(scenario, board):
    endpoint(scenario, SERVICE_VM).find("vbdf").text = "00:02.0"


def p2sb_with_hidden_device(scenario, board):
    vm(scenario, VM1).find("load_order").text = "PRE_LAUNCHED_VM"
    sub(vm(scenario, VM1), "mmio_resources/p2sb", "y")
    sub(scenario.find("hv"), "MISC_CFG/HIDDEN_PDEV", "00:1f.1")


def ivshmem_vbdf_out_of_range(scenario, board):
    ivshmem_vm(scenario, "region", VM1, "00:01.0")


def vuart_vbdf_out_of_range(scenario, board):
    endpoint(scenario, VM1).find("vbdf").text = "00:01.0"


def vsock_cid_twice(scenario, board):
    for name in (VM1, VM2):
        sub(vm(scenario, name), "virtio_devices/vsock", "5", new=True)


def full_screen_without_monitor(scenario, board):
    gpu(scenario, VM1, "Full screen", [{}])


def window_without_vertical_offset(scenario, board):
    gpu(scenario, VM1, "Window", [{"window_resolutions": "1920x1080", "horizontal_offset": "0"}])


def window_without_resolution(scenario, board):
    gpu(scenario, VM1, "Window", [window(resolution=None)])


def window_without_horizontal_offset_value(scenario, board):
    gpu(scenario, VM1, "Window", [window(horizontal=None)])


def window_without_vertical_offset_value(scenario, board):
    gpu(scenario, VM1, "Window", [window(vertical=None)])


def monitor_in_two_vms(scenario, board):
    for name in (VM1, VM2):
        gpu(scenario, name, "Full screen", [{"monitor_id": "0"}])


def five_full_screen_displays(scenario, board):
    gpu(scenario, VM1, "Full screen", [{"monitor_id": str(index)} for index in range(5)])


def three_window_displays(scenario, board):
    gpu(scenario, VM1, "Window", [window(), window(), window()])


def more_memory_than_the_board(scenario, board):
    vm(scenario, VM1).find("memory/size").text = "99999999"


def two_service_vms(scenario, board):
    vm(scenario, VM1).find("load_order").text = "SERVICE_VM"


def pre_launched_vm_after_service_vm(scenario, board):
    vm(scenario, VM1).find("load_order").text = "PRE_LAUNCHED_VM"


def post_launched_vm_before_service_vm(scenario, board):
    vm(scenario, SERVICE_VM).set("id", "9")


def two_pre_launched_rtvms(scenario, board):
    for name in (VM1, VM2):
        vm(scenario, name).find("load_order").text = "PRE_LAUNCHED_VM"
        vm(scenario, name).find("vm_type").text = "RTVM"


def rtvms_of_two_load_orders(scenario, board):
    vm(scenario, VM1).find("load_order").text = "PRE_LAUNCHED_VM"
    vm(scenario, VM1).find("vm_type").text = "RTVM"


def vuart_connects_a_vm_to_itself(scenario, board):
    endpoint(scenario, SERVICE_VM).find("vm_name").text = VM1


def io_port_twice_in_one_vm(scenario, board):
    connections = scenario.find("hv/vuart_connections")
    connection = copy.deepcopy(connections.find("vuart_connection"))
    connection.find("name").text = "vUART connection 2"
    connection.find("type").text = "legacy"
    connections.append(connection)


def vuart_on_the_console_port(scenario, board):
    assert vm(scenario, VM1).find("console_vuart").text == "COM Port 1"
    endpoint(scenario, VM1).find("io_port").text = "0x3F8"


def vuart_endpoint_without_vm(scenario, board):
    endpoint(scenario, VM1).find("vm_name").text = ""


def debug_build_without_serial_console(scenario, board):
    sub(scenario.find("hv"), "BUILD_TYPE", "debug")
    scenario.find(".//SERIAL_CONSOLE").text = "None"


CASES = [
    pcpu_not_on_board,
    pcpu_twice_in_one_vm,
    rtvm_pcpu_shared,
    owned_pcpu_shared,
    vm_without_pcpu,
    mixed_core_types,
    rtvm_on_pcpu0,
    vuart_timer_on_lapic_pt_pcpu,
    ivshmem_vm_twice_in_region,
    ivshmem_region_without_name,
    tpm2_and_p2sb,
    pci_device_in_two_vms,
    vcat_without_rdt,
    cdp_not_on_every_cache,
    vm_vcat_without_hv_vcat,
    vcat_vm_without_virtual_clos,
    service_vm_lapic_passthrough,
    pre_rtvm_with_low_software_sram,
    too_few_clos_ids,
    clos_mask_overlaps_software_sram,
    vbdf_twice_in_one_vm,
    service_vm_vbdf_of_physical_device,
    p2sb_with_hidden_device,
    ivshmem_vbdf_out_of_range,
    vuart_vbdf_out_of_range,
    vsock_cid_twice,
    full_screen_without_monitor,
    window_without_vertical_offset,
    window_without_resolution,
    window_without_horizontal_offset_value,
    window_without_vertical_offset_value,
    monitor_in_two_vms,
    five_full_screen_displays,
    three_window_displays,
    more_memory_than_the_board,
    two_service_vms,
    pre_launched_vm_after_service_vm,
    post_launched_vm_before_service_vm,
    two_pre_launched_rtvms,
    rtvms_of_two_load_orders,
    vuart_connects_a_vm_to_itself,
    io_port_twice_in_one_vm,
    vuart_on_the_console_port,
    vuart_endpoint_without_vm,
    debug_build_without_serial_console,
]


def load_data_checks():
    """Assemble the checks from their sources, as xmllint --xinclude does."""
    tree = etree.parse(str(SCHEMA_DIR / "datachecks.xsd"))
    tree.xinclude()
    return tree


class DataCheckTests(unittest.TestCase):
    maxDiff = None

    @classmethod
    def setUpClass(cls):
        cls.board = etree.parse(str(DATA_DIR / "adl-asrock/adl-asrock.xml"))
        cls.scenario = etree.parse(str(DATA_DIR / "adl-asrock/shared.xml"))
        cls.checks = load_data_checks()
        cls.asserts = list(cls.checks.iter(XS + "assert"))
        logging.disable(logging.CRITICAL)
        cls.addClassCleanup(logging.disable, logging.NOTSET)
        with warnings.catch_warnings(record=True) as caught:
            warnings.simplefilter("always")
            cls.validator = ScenarioValidator(
                etree.parse(str(scenario_xml_schema_path)), cls.checks
            )
        cls.construction_warnings = [str(warning.message) for warning in caught]
        cls.results = {"unchanged": cls.run_case(None)}
        cls.results.update((case.__name__, cls.run_case(case)) for case in CASES)

    @classmethod
    def run_case(cls, case):
        board = copy.deepcopy(cls.board)
        scenario = copy.deepcopy(cls.scenario)
        if case is not None:
            case(scenario.getroot(), board.getroot())
        failed = []
        format_error = ScenarioValidator.format_error

        def recording(unified_node, parent_map, error):
            failed.append(cls.asserts.index(error.validator.elem) + 1)
            return format_error(unified_node, parent_map, error)

        with mock.patch.object(ScenarioValidator, "format_error", staticmethod(recording)):
            errors = cls.validator.check_semantics(board, scenario)
        return {
            "checks": sorted(set(failed)),
            "errors": sorted(
                (dict(error) for error in errors),
                key=lambda error: json.dumps(error, sort_keys=True),
            ),
        }

    def test_results_match_the_recorded_ones(self):
        if os.environ.get("UPDATE_DATA_CHECKS"):
            GOLDEN.write_text(
                json.dumps(self.results, indent=2, sort_keys=True) + "\n", encoding="utf-8"
            )
        expected = json.loads(GOLDEN.read_text(encoding="utf-8"))
        self.assertEqual(sorted(expected), sorted(self.results))
        for name in expected:
            with self.subTest(case=name):
                self.assertEqual(expected[name], self.results[name])

    def test_the_bundled_scenario_passes_every_check(self):
        self.assertEqual({"checks": [], "errors": []}, self.results["unchanged"])

    def test_every_check_fails_in_some_case(self):
        failed = set().union(*(result["checks"] for result in self.results.values()))
        self.assertEqual(
            [], sorted(set(range(1, len(self.asserts) + 1)) - failed), "checks no case covers"
        )

    def test_checks_address_the_document_from_its_root_element(self):
        # A check is evaluated on the acrn-config element, without a
        # document node above it. XSD 1.1 leaves "/" and "//" at the start of
        # a path undefined there, and xmlschema 3 answers them with nothing.
        absolute = re.compile(r"(?<![\w\])\.*@:'\"$/-])/")
        offending = [
            " ".join(check.get("test").split())
            for check in self.asserts
            if absolute.search(check.get("test"))
        ]
        self.assertEqual([], offending)

    def test_building_the_validator_raises_no_warning(self):
        self.assertEqual([], self.construction_warnings)

    def test_every_case_fails_a_check(self):
        idle = [case.__name__ for case in CASES if not self.results[case.__name__]["checks"]]
        self.assertEqual([], idle)


if __name__ == "__main__":
    unittest.main()

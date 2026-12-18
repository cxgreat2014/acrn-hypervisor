import contextlib
import copy
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
import warnings
from unittest import mock

from lxml import etree
import xmltodict

import data
import schema
from scenario_config.elementpath_overlay import evaluate_number_of_clos_id_needed
from scenario_config.jsonschema.converter import XS2JS

from acrn_configurator_engine.dispatch import METHOD_REGISTRY, dispatch
from acrn_configurator_engine.support import IncompleteScenarioError


DATA_DIR = Path(data.__file__).resolve().parent
SCHEMA_DIR = Path(schema.__file__).resolve().parent
WIRE_METHODS = {
    "loadBoard",
    "loadScenario",
    "validateBoardStructure",
    "validateScenarioStructure",
    "validateScenario",
    "generateLaunchScript",
    "populateDefaultValues",
    "generateConfigSummary",
    "updateSchema",
}


class EngineOperationTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.scenario_json_schema = json.dumps(
            XS2JS(SCHEMA_DIR / "sliced.xsd", ["dynamicEnum"], {}).get_json_schema()
        )
        cls.board = (DATA_DIR / "generic_board/generic_board.xml").read_text(
            encoding="utf-8"
        )
        cls.source_scenario = (DATA_DIR / "generic_board/shared.xml").read_text(
            encoding="utf-8"
        )
        with contextlib.redirect_stdout(io.StringIO()):
            cls.populated = json.loads(
                dispatch(
                    "populateDefaultValues",
                    {
                        "scenario": cls.source_scenario,
                        "scenarioJsonSchema": cls.scenario_json_schema,
                    },
                )
            )
        cls.scenario = cls.populated["xml"]

    def call(self, method, payload):
        # Native convert_result emits diagnostic JSON; it is not test output.
        with contextlib.redirect_stdout(io.StringIO()):
            return dispatch(method, payload)

    def test_dispatcher_preserves_all_nine_wire_names(self):
        self.assertEqual(WIRE_METHODS, set(METHOD_REGISTRY))

    def test_load_board(self):
        result = json.loads(
            self.call(
                "loadBoard",
                {
                    "board": self.board,
                    "path": "generic_board.xml",
                    "scenarioJsonSchema": self.scenario_json_schema,
                },
            )
        )
        self.assertEqual("generic_board.board.xml", result["boardInfo"]["name"])
        self.assertEqual(self.board, result["boardInfo"]["content"])
        self.assertIn("BIOS_INFO", result["boardInfo"])
        self.assertIn("BASE_BOARD_INFO", result["boardInfo"])
        self.assertEqual(
            {"HV", "PreLaunchedVM", "ServiceVM", "PostLaunchedVM"},
            set(result["scenarioJSONSchema"]),
        )
        for forms in result["scenarioJSONSchema"].values():
            self.assertEqual({"BasicConfigType", "AdvancedConfigType"}, set(forms))

    def test_load_board_enum_order_ignores_the_hash_seed(self):
        # String hashing is randomized per process, so set() order differs
        # between runs. Load the Boards in two processes with different seeds.
        # cfl-k700-i7 also has sorted PCI device options with equal sort keys.
        boards = ["generic_board/generic_board.xml", "cfl-k700-i7/cfl-k700-i7.xml"]
        child = (
            "import contextlib, io, json, sys\n"
            "from acrn_configurator_engine.dispatch import dispatch\n"
            "schema = open(sys.argv[1], encoding='utf-8').read()\n"
            "results = []\n"
            "for path in sys.argv[2:]:\n"
            "    board = open(path, encoding='utf-8').read()\n"
            "    with contextlib.redirect_stdout(io.StringIO()):\n"
            "        result = dispatch('loadBoard', {'board': board, 'path': path,\n"
            "                                        'scenarioJsonSchema': schema})\n"
            "    results.append(json.loads(result)['scenarioJSONSchema'])\n"
            "sys.stdout.write(json.dumps(results))\n"
        )
        with tempfile.TemporaryDirectory() as tmpdir:
            schema_path = Path(tmpdir) / "scenario.json"
            schema_path.write_text(self.scenario_json_schema, encoding="utf-8")
            outputs = []
            for seed in ("1", "2"):
                env = dict(
                    os.environ,
                    PYTHONHASHSEED=seed,
                    PYTHONPATH=os.pathsep.join(p for p in sys.path if p),
                )
                completed = subprocess.run(
                    [sys.executable, "-c", child, str(schema_path)]
                    + [str(DATA_DIR / board) for board in boards],
                    env=env,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.DEVNULL,
                    check=True,
                )
                outputs.append(json.loads(completed.stdout))

        self.assertEqual(len(boards), len(outputs[0]))
        for board, first, second in zip(boards, outputs[0], outputs[1]):
            with self.subTest(board=board):
                self.assertEqual(first, second)

        # SERIAL_CONSOLE has no sort annotation, so its options keep the
        # Board document order.
        hv_schema = outputs[0][0]["HV"]["AdvancedConfigType"]
        serial_console = hv_schema["definitions"]["DebugOptionsType"]["properties"][
            "SERIAL_CONSOLE"
        ]
        self.assertEqual(
            ["/dev/ttyS0", "/dev/ttyS1", "/dev/ttyS2", "/dev/ttyS3", "/dev/ttyS4", "None"],
            serial_console["enum"],
        )

        # Sorted options are still sorted by their annotation's key.
        from acrn_configurator_engine.load_board import SORT_KEY_FUNCTIONS

        sort_key = SORT_KEY_FUNCTIONS[
            "lambda s: (s.split(' ', maxsplit=1)[-1].split(':')[0], s.split(' ')[0])"
        ]
        pci_dev = outputs[0][1]["PreLaunchedVM"]["BasicConfigType"]["definitions"][
            "PCIDevsConfiguration"
        ]["properties"]["pci_dev"]["items"]
        self.assertGreater(len(pci_dev["enum"]), 1)
        self.assertEqual(sorted(pci_dev["enum"], key=sort_key), pci_dev["enum"])

    def test_load_scenario(self):
        result = json.loads(
            self.call(
                "loadScenario",
                {
                    "scenario": self.source_scenario,
                    "scenarioJsonSchema": self.scenario_json_schema,
                },
            )
        )
        scenario = result["acrn-config"]
        self.assertIsInstance(scenario["vm"], list)
        self.assertTrue(all(isinstance(vm["@id"], int) for vm in scenario["vm"]))
        self.assertIn(
            "POST_LAUNCHED_VM", {vm["load_order"] for vm in scenario["vm"]}
        )

    def hybrid_scenario_with_epc_size(self, size):
        source = (DATA_DIR / "generic_board/hybrid.xml").read_text(encoding="utf-8")
        root = etree.fromstring(source.encode("utf-8"))
        epc_sizes = root.findall("vm/epc_section/size")
        self.assertEqual(1, len(epc_sizes))
        epc_sizes[0].text = size
        return etree.tostring(root, encoding="unicode")

    def assert_epc_size_kept(self, scenario, size):
        vms = scenario["acrn-config"]["vm"]
        self.assertEqual({"base": "0", "size": size}, vms[0]["epc_section"])
        # The integer memory size shares the key name and is still converted.
        memory_sizes = [vm["memory"]["size"] for vm in vms if "size" in vm.get("memory", {})]
        self.assertTrue(memory_sizes)
        for memory_size in memory_sizes:
            self.assertIsInstance(memory_size, int)

    def test_load_scenario_keeps_hexadecimal_epc_size(self):
        for size in ("0x800000", "0"):
            with self.subTest(size=size):
                result = json.loads(
                    self.call(
                        "loadScenario",
                        {
                            "scenario": self.hybrid_scenario_with_epc_size(size),
                            "scenarioJsonSchema": self.scenario_json_schema,
                        },
                    )
                )
                self.assert_epc_size_kept(result, size)

    def test_populate_default_values_keeps_hexadecimal_epc_size(self):
        result = json.loads(
            self.call(
                "populateDefaultValues",
                {
                    "scenario": self.hybrid_scenario_with_epc_size("0x800000"),
                    "scenarioJsonSchema": self.scenario_json_schema,
                },
            )
        )
        self.assert_epc_size_kept(result["json"], "0x800000")
        root = etree.fromstring(result["xml"].encode("utf-8"))
        self.assertEqual(["0x800000"], [e.text for e in root.findall("vm/epc_section/size")])

    def test_load_scenario_falls_back_to_key_names_outside_the_schema(self):
        # Positions the schema does not describe keep the bare-name rules:
        # "@id" is not a schema property but is still an integer, and a
        # schema without a usable structure converts every integer key.
        scenario = (
            "<acrn-config><vm id='3'><memory><size>16</size></memory>"
            "<epc_section><size>32</size></epc_section></vm></acrn-config>"
        )
        flat_schema = json.dumps(
            {
                "definitions": {
                    "Memory": {"properties": {"size": {"type": "integer"}}},
                    "VM": {"properties": {"vm": {"type": "array"}}},
                },
                "properties": {"acrn-config": {"$ref": "#/definitions/Missing"}},
            }
        )
        result = json.loads(
            self.call("loadScenario", {"scenario": scenario, "scenarioJsonSchema": flat_schema})
        )
        self.assertEqual(
            {
                "acrn-config": {
                    "vm": [
                        {
                            "@id": 3,
                            "memory": {"size": 16},
                            "epc_section": {"size": 32},
                        }
                    ]
                }
            },
            result,
        )

    def test_populate_default_values(self):
        result = json.loads(
            self.call(
                "populateDefaultValues",
                {
                    "scenario": self.source_scenario,
                    "scenarioJsonSchema": self.scenario_json_schema,
                },
            )
        )
        self.assertEqual({"xml", "json"}, set(result))
        self.assertIn("<acrn-config>", result["xml"])
        self.assertIn("acrn-config", result["json"])

    def test_validate_board_structure(self):
        result = self.call("validateBoardStructure", {"board": self.board})
        self.assertEqual("", result)

    def test_validate_scenario_structure(self):
        result = self.call(
            "validateScenarioStructure", {"scenario": self.source_scenario}
        )
        self.assertEqual("", result)

    def test_validate_scenario(self):
        result = json.loads(
            self.call(
                "validateScenario",
                {"board": self.board, "scenario": self.scenario},
            )
        )
        self.assertEqual({"syntactic_errors", "semantic_errors"}, set(result))
        self.assertIsInstance(result["syntactic_errors"], list)
        self.assertIsInstance(result["semantic_errors"], list)
        self.assertEqual([], result["syntactic_errors"])

    def test_validate_scenario_does_not_warn_about_assert_paths(self):
        # xmlschema warns about every data check that uses an absolute
        # XPath. The engine validates after every edit, so such warnings
        # would flood the console.
        with warnings.catch_warnings(record=True) as caught:
            warnings.simplefilter("always")
            self.call(
                "validateScenario",
                {"board": self.board, "scenario": self.scenario},
            )
        self.assertEqual([], [str(warning.message) for warning in caught])

    def test_validate_scenario_reports_duplicate_service_vm(self):
        root = etree.fromstring(self.scenario.encode("utf-8"))
        service_copy = copy.deepcopy(root.findall("vm")[0])
        service_copy.set("id", "1")
        service_copy.find("name").text = "POST_STD_VM1"
        root.replace(root.findall("vm")[1], service_copy)

        result = json.loads(
            self.call(
                "validateScenario",
                {
                    "board": self.board,
                    "scenario": etree.tostring(root, encoding="unicode"),
                },
            )
        )

        self.assertEqual([], result["syntactic_errors"])
        self.assertEqual(
            [
                {
                    "paths": ["/acrn-config/vm[1]", "/acrn-config/vm[2]"],
                    "message": "There may be at most one Service VM, but more than one was configured. Verify only one VM's VM type is set to SERVICE_VM. ",
                    "severity": "error",
                }
            ],
            result["semantic_errors"],
        )

    def test_validate_scenario_reports_cat_clos_over_capacity(self):
        root = etree.fromstring(self.scenario.encode("utf-8"))
        self.add_over_capacity_cat_policies(root)

        result = json.loads(
            self.call(
                "validateScenario",
                {
                    "board": self.board,
                    "scenario": etree.tostring(root, encoding="unicode"),
                },
            )
        )

        self.assertEqual([], result["syntactic_errors"])
        self.assertEqual(
            [
                {
                    "paths": ["/acrn-config/hv/CACHE_REGION"],
                    "message": "The current CAT configuration requires 8 CLOS IDs, which exceeds the capacity of the platform which supports 8 at most.",
                    "severity": "error",
                }
            ],
            result["semantic_errors"],
        )

    def test_validate_scenario_preserves_relative_assertions(self):
        source = (DATA_DIR / "generic_board/partitioned.xml").read_text(
            encoding="utf-8"
        )
        populated = json.loads(
            self.call(
                "populateDefaultValues",
                {
                    "scenario": source,
                    "scenarioJsonSchema": self.scenario_json_schema,
                },
            )
        )
        root = etree.fromstring(populated["xml"].encode("utf-8"))
        for vm in root.findall("vm"):
            vm.find("vm_type").text = "RTVM"

        result = json.loads(
            self.call(
                "validateScenario",
                {
                    "board": self.board,
                    "scenario": etree.tostring(root, encoding="unicode"),
                },
            )
        )

        self.assertEqual([], result["syntactic_errors"])
        self.assertIn(
            {
                "paths": [
                    "/acrn-config/vm[1]/vm_type",
                    "/acrn-config/vm[2]/vm_type",
                ],
                "message": "ACRN supports at most one pre-launched RTVM. Multiple pre-launched VMs [PRE_STD_VM0, PRE_STD_VM1] are defined as RTVMs. Adjust the VM type of these VMs to Standard to fix this.",
                "severity": "warning",
            },
            result["semantic_errors"],
        )

    @staticmethod
    def add_over_capacity_cat_policies(root):
        root.find("hv/FEATURES/RDT/RDT_ENABLED").text = "y"
        region = etree.SubElement(root.find("hv"), "CACHE_REGION")
        allocation = etree.SubElement(region, "CACHE_ALLOCATION")
        etree.SubElement(allocation, "CACHE_ID").text = "0x0"
        etree.SubElement(allocation, "CACHE_LEVEL").text = "3"

        for vcpu in range(8):
            policy = etree.SubElement(allocation, "POLICY")
            etree.SubElement(policy, "VM").text = "POST_STD_VM1"
            etree.SubElement(policy, "VCPU").text = str(vcpu)
            etree.SubElement(policy, "TYPE").text = "Unified"
            etree.SubElement(policy, "CLOS_MASK").text = hex(1 << vcpu)

    def test_number_of_clos_id_needed_unwraps_elementpath4_node(self):
        import elementpath

        root = etree.fromstring(self.scenario.encode("utf-8"))
        self.add_over_capacity_cat_policies(root)

        class FunctionArgument:
            @staticmethod
            def get_argument(context=None, index=0):
                return elementpath.ElementNode(root)

        self.assertEqual(
            8, evaluate_number_of_clos_id_needed(FunctionArgument())
        )

    def test_bitwise_functions_read_the_text_of_element_arguments(self):
        # elementpath 4 hands element arguments over as node wrappers; the
        # CLOS mask check passes CLOS_MASK and waymask elements this way.
        import elementpath

        root = etree.fromstring("<r><mask>0x3</mask><waymask>0x6</waymask></r>")

        def select(expression):
            return elementpath.select(
                root, expression, parser=elementpath.XPath2Parser
            )

        self.assertEqual(2, select("bitwise-and(mask, waymask)"))
        self.assertEqual([1, 2], select("bits-of(waymask)"))

    def test_generate_launch_script(self):
        result = json.loads(
            self.call(
                "generateLaunchScript",
                {"board": self.board, "scenario": self.scenario},
            )
        )
        self.assertEqual(
            {"launch_user_vm_id1.sh", "launch_user_vm_id2.sh"}, set(result)
        )
        for script in result.values():
            self.assertTrue(script.startswith("#!/bin/bash\n"))

    def test_launch_script_does_not_depend_on_template_line_endings(self):
        # A Windows checkout with core.autocrlf turns the template's LF line
        # endings into CRLF; the generated scripts must not change.
        from launch_config.launch_cfg_gen import LaunchScript

        payload = {"board": self.board, "scenario": self.scenario}
        expected = json.loads(self.call("generateLaunchScript", payload))
        template = Path(LaunchScript.script_template_path).read_bytes()
        with tempfile.TemporaryDirectory() as directory:
            crlf_template = Path(directory) / "launch_script_template.sh"
            crlf_template.write_bytes(
                template.replace(b"\r\n", b"\n").replace(b"\n", b"\r\n")
            )
            with mock.patch.object(
                LaunchScript, "script_template_path", str(crlf_template)
            ):
                generated = json.loads(self.call("generateLaunchScript", payload))
        self.assertEqual(expected, generated)

    @staticmethod
    def add_virtio_network(vm, interface_name):
        devices = vm.find("virtio_devices")
        network = etree.SubElement(devices, "network")
        etree.SubElement(network, "virtio_framework").text = "User space based (VBSU)"
        etree.SubElement(network, "interface_name").text = interface_name

    def test_empty_interface_name_round_trip_fails_with_a_clear_error(self):
        # The "+" button of "Virtio network device" adds an entry with an
        # empty interface name. Follow it through the save pipeline: populate
        # defaults, rebuild the XML from the JSON document, validate, and
        # generate the launch scripts.
        root = etree.fromstring(self.source_scenario.encode("utf-8"))
        self.add_virtio_network(root.findall("vm")[1], "")
        populated = json.loads(
            self.call(
                "populateDefaultValues",
                {
                    "scenario": etree.tostring(root, encoding="unicode"),
                    "scenarioJsonSchema": self.scenario_json_schema,
                },
            )
        )
        networks = populated["json"]["acrn-config"]["vm"][1]["virtio_devices"]["network"]
        # loadScenario drops the empty value, as in the application.
        self.assertEqual({"virtio_framework": "User space based (VBSU)"}, networks[-1])

        rebuilt = xmltodict.unparse(populated["json"])
        validation = json.loads(
            self.call("validateScenario", {"board": self.board, "scenario": rebuilt})
        )
        self.assertEqual([], validation["syntactic_errors"])
        self.assertEqual([], validation["semantic_errors"])

        with self.assertRaises(IncompleteScenarioError) as raised:
            self.call("generateLaunchScript", {"board": self.board, "scenario": rebuilt})
        self.assertEqual(
            'Cannot generate launch scripts: virtio network device 2 of VM '
            '"POST_STD_VM1" (id 1) has no network interface name. Enter the '
            "interface name or remove the device.",
            str(raised.exception),
        )

    def test_missing_interface_names_are_reported_for_every_vm(self):
        root = etree.fromstring(self.scenario.encode("utf-8"))
        vms = root.findall("vm")
        self.add_virtio_network(vms[1], "")
        vms[2].find("virtio_devices/network/interface_name").text = " "
        scenario = etree.tostring(root, encoding="unicode")

        with self.assertRaises(IncompleteScenarioError) as raised:
            self.call("generateLaunchScript", {"board": self.board, "scenario": scenario})
        self.assertEqual(
            'Cannot generate launch scripts: virtio network device 2 of VM '
            '"POST_STD_VM1" (id 1); virtio network device 1 of VM "POST_RT_VM1" '
            "(id 2) have no network interface name. Enter the interface name "
            "or remove the devices.",
            str(raised.exception),
        )

    def test_interface_name_check_follows_the_requested_vm(self):
        from acrn_configurator_engine.generate_launch_script import (
            generate_launch_script,
        )

        root = etree.fromstring(self.scenario.encode("utf-8"))
        self.add_virtio_network(root.findall("vm")[2], "")
        scenario = etree.tostring(root, encoding="unicode")

        with contextlib.redirect_stdout(io.StringIO()):
            result = json.loads(generate_launch_script(self.board, scenario, 1))
            with self.assertRaisesRegex(IncompleteScenarioError, '"POST_RT_VM1"'):
                generate_launch_script(self.board, scenario, 2)
        self.assertEqual({"launch_user_vm_id1.sh"}, set(result))

        # Without a Service VM the generator writes no script, and the check
        # does not replace its behavior.
        for vm in root.findall("vm"):
            if vm.findtext("load_order") == "SERVICE_VM":
                root.remove(vm)
        with contextlib.redirect_stdout(io.StringIO()):
            with self.assertRaises(FileNotFoundError):
                generate_launch_script(self.board, etree.tostring(root, encoding="unicode"))

    def test_generate_config_summary(self):
        result = self.call(
            "generateConfigSummary",
            {"board": self.board, "scenario": self.scenario},
        )
        self.assertIsInstance(result, str)
        self.assertIn("POST_STD_VM1", result)
        self.assertIn("POST_RT_VM1", result)

    def test_update_schema(self):
        result = json.loads(
            self.call("updateSchema", {"board": self.board, "scenario": []})
        )
        self.assertIsInstance(result, list)
        self.assertTrue(result)
        self.assertTrue(all(isinstance(device, str) for device in result))
        self.assertEqual(result, sorted(set(result)))
        self.assertFalse(any(device.startswith("00:00.0") for device in result))

    def test_update_schema_tolerates_an_empty_pci_device_list(self):
        import re

        empty_pci_board = re.sub(
            r"<PCI_DEVICE>.*?</PCI_DEVICE>", "<PCI_DEVICE/>", self.board, flags=re.S
        )
        self.assertNotEqual(empty_pci_board, self.board)
        result = json.loads(
            self.call("updateSchema", {"board": empty_pci_board, "scenario": []})
        )
        self.assertEqual([], result)

    def test_load_board_skips_malformed_cache_entries(self):
        import re

        malformed_caches = (
            "<caches><cache>"
            "<processors><processor>0x0</processor><processor>0x1</processor></processors>"
            "<capability id=\"CAT\"><capacity_mask_length>8</capacity_mask_length></capability>"
            "<cache_size>1024</cache_size>"
            "</cache></caches>"
        )
        malformed_board = re.sub(
            r"<caches>.*?</caches>", malformed_caches, self.board, flags=re.S
        )
        self.assertNotEqual(malformed_board, self.board)
        result = json.loads(
            self.call(
                "loadBoard",
                {
                    "board": malformed_board,
                    "path": "generic_board.xml",
                    "scenarioJsonSchema": self.scenario_json_schema,
                },
            )
        )
        self.assertEqual([], result["boardInfo"]["CAT_INFO"])

    def test_dispatcher_accepts_json_payload(self):
        payload = json.dumps(
            {
                "scenario": self.source_scenario,
                "scenarioJsonSchema": self.scenario_json_schema,
            }
        )
        result = json.loads(self.call("loadScenario", payload))
        self.assertIn("acrn-config", result)

    def test_dispatcher_rejects_unknown_method(self):
        with self.assertRaisesRegex(
            ValueError, "^Unknown engine method: notAnEngineMethod$"
        ):
            dispatch("notAnEngineMethod", {})

    def test_dispatcher_rejects_non_object_payload(self):
        for payload in ([], None, 1, True):
            with self.subTest(payload=payload):
                with self.assertRaisesRegex(
                    TypeError, "^Engine payload must be a JSON object[.]$"
                ):
                    dispatch("loadScenario", payload)

    def test_dispatcher_propagates_missing_required_fields(self):
        with self.assertRaises(KeyError) as raised:
            dispatch("loadScenario", {"scenario": self.source_scenario})
        self.assertEqual("scenarioJsonSchema", raised.exception.args[0])

        with self.assertRaises(KeyError) as raised:
            dispatch("validateScenario", {"board": self.board})
        self.assertEqual("scenario", raised.exception.args[0])

    def test_dispatcher_rejects_malformed_json_payload(self):
        with self.assertRaises(json.JSONDecodeError):
            dispatch("loadScenario", "{")


if __name__ == "__main__":
    unittest.main()

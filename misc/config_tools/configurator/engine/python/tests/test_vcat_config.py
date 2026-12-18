# SPDX-License-Identifier: BSD-3-Clause

"""The hypervisor configuration generated for a VM that uses virtual CAT.

The hypervisor reads three settings of such a VM (arch/x86/guest/vcat.c):
``pclosids``, the physical CLOS IDs that back its virtual ones;
``num_pclosids``, how many of them it may use; and ``max_l2_pcbm`` /
``max_l3_pcbm``, the cache ways it owns. These tests run the static
allocators and the vm_configurations.c generator on a Scenario as the
Configurator saves it.
"""

import copy
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import unittest

from lxml import etree

import data

CONFIG_TOOLS = Path(data.__file__).resolve().parent.parent
REPOSITORY = CONFIG_TOOLS.parent.parent
BOARD = CONFIG_TOOLS / "data/adl-asrock/adl-asrock.xml"
SCENARIO = CONFIG_TOOLS / "data/adl-asrock/shared.xml"
UNIFIED_TEMPLATE = REPOSITORY / "hypervisor/scripts/makefile/unified.xml.in"

VCAT_VM = "POST_STD_VM1"
VM_WAYS = "0x0f0"
ALL_WAYS = "0x3ff"


def policy(allocation, vm_name, vcpu, mask):
    node = etree.SubElement(allocation, "POLICY")
    for name, text in (("VM", vm_name), ("VCPU", str(vcpu)), ("TYPE", "Unified"), ("CLOS_MASK", mask)):
        etree.SubElement(node, name).text = text


def vcat_scenario(virtual_clos=4, extra_vcat_vm_policies=()):
    scenario = etree.parse(str(SCENARIO))
    root = scenario.getroot()
    board = etree.parse(str(BOARD)).getroot()
    root.find(".//RDT_ENABLED").text = "y"
    root.find(".//VCAT_ENABLED").text = "y"

    vm = root.xpath("vm[name=$name]", name=VCAT_VM)[0]
    position = list(vm).index(vm.find("cpu_affinity")) + 1
    for offset, (name, text) in enumerate(
        (("virtual_cat_support", "y"), ("virtual_cat_number", str(virtual_clos)))
    ):
        node = etree.Element(name)
        node.text = text
        vm.insert(position + offset, node)

    cache = board.xpath("caches/cache[@level='3']")[0]
    allocation = etree.SubElement(etree.SubElement(root.find("hv"), "CACHE_REGION"), "CACHE_ALLOCATION")
    etree.SubElement(allocation, "CACHE_ID").text = cache.get("id")
    etree.SubElement(allocation, "CACHE_LEVEL").text = "3"
    for other in root.xpath("vm[name!=$name and cpu_affinity/pcpu]", name=VCAT_VM):
        for vcpu in range(len(other.findall("cpu_affinity/pcpu"))):
            policy(allocation, other.findtext("name"), vcpu, ALL_WAYS)
    # One entry carries the cache ways of the whole VM.
    policy(allocation, VCAT_VM, 0, VM_WAYS)
    for vcpu, mask in extra_vcat_vm_policies:
        policy(allocation, VCAT_VM, vcpu, mask)
    return scenario


class Generated:
    def __init__(self, scenario):
        with tempfile.TemporaryDirectory() as directory:
            work = Path(directory)
            scenario.write(str(work / "scenario.xml"))
            self.run_tool("scenario_config/default_populator.py", work / "scenario.xml", work / "populated.xml")
            self.run_tool(
                "static_allocators/main.py",
                "--board", BOARD, "--scenario", work / "populated.xml",
                "--output", work / "allocation.xml",
            )
            unified = (
                UNIFIED_TEMPLATE.read_text(encoding="utf-8")
                .replace("{BOARD_FILE}", str(BOARD))
                .replace("{SCENARIO_FILE}", str(work / "populated.xml"))
                .replace("{ALLOCATION_FILE}", str(work / "allocation.xml"))
            )
            (work / "unified.xml").write_text(unified, encoding="utf-8")
            document = etree.parse(str(work / "unified.xml"))
            document.xinclude()
            transform = etree.XSLT(etree.parse(str(CONFIG_TOOLS / "xforms/vm_configurations.c.xsl")))
            self.source = str(transform(document))
            allocation = etree.parse(str(work / "allocation.xml")).getroot()
            populated = etree.parse(str(work / "populated.xml")).getroot()

        self.l3_masks = allocation.xpath("//clos_mask[@id='l3']/clos/text()")
        names = {vm.get("id"): vm.findtext("name") for vm in populated.findall("vm")}
        self.clos_of = {
            names[vm.get("id")]: [int(text) for text in vm.xpath("clos/vcpu_clos/text()")]
            for vm in allocation.findall("vm")
        }

    @staticmethod
    def run_tool(script, *arguments):
        subprocess.run(
            [sys.executable, str(CONFIG_TOOLS / script), *map(str, arguments)],
            check=True, capture_output=True, text=True,
        )

    def vm_block(self, vm_name):
        start = self.source.index(f'.name = "{vm_name}"')
        end = self.source.find(".name = ", start + 1)
        return self.source[start:end if end != -1 else None]

    def setting(self, vm_name, name):
        match = re.search(rf"^\.{name} = (.*),$", self.vm_block(vm_name), re.MULTILINE)
        return match.group(1) if match else None


class VcatConfigurationTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.generated = Generated(vcat_scenario())

    def test_the_vm_gets_as_many_clos_ids_as_virtual_clos_were_requested(self):
        self.assertEqual("4U", self.generated.setting(VCAT_VM, "num_pclosids"))
        self.assertEqual(4, len(self.generated.clos_of[VCAT_VM]))
        self.assertIn(
            f"vm1_vcpu_clos[4U] = {{{', '.join(f'{clos}U' for clos in self.generated.clos_of[VCAT_VM])}}}",
            self.generated.source,
        )

    def test_the_clos_ids_of_the_vm_are_its_own(self):
        own = self.generated.clos_of[VCAT_VM]
        self.assertEqual(len(own), len(set(own)), own)
        for vm_name, clos_ids in self.generated.clos_of.items():
            if vm_name != VCAT_VM:
                self.assertEqual(set(), set(own) & set(clos_ids), vm_name)

    def test_every_clos_id_of_the_vm_starts_with_the_ways_of_the_vm(self):
        for clos in self.generated.clos_of[VCAT_VM]:
            self.assertEqual(VM_WAYS, self.generated.l3_masks[clos])

    def test_the_ways_of_the_vm_are_its_cache_mask(self):
        self.assertEqual(VM_WAYS, self.generated.setting(VCAT_VM, "max_l3_pcbm"))

    def test_no_setting_is_left_without_a_value(self):
        # The Board has L2 CAT too, but this VM has no shared L2 cache and
        # therefore no L2 entry.
        self.assertEqual([], re.findall(r"^.* = ,$", self.generated.source, re.MULTILINE))

    def test_other_vms_keep_one_clos_id_per_vcpu(self):
        self.assertEqual("2U", self.generated.setting("POST_STD_VM2", "num_pclosids"))
        self.assertEqual(2, len(self.generated.clos_of["POST_STD_VM2"]))

    def test_entries_of_single_vcpus_of_the_vm_are_ignored(self):
        # Scenarios saved by earlier Configurator versions hold an entry per
        # vCPU and the first vCPU twice.
        generated = Generated(
            vcat_scenario(extra_vcat_vm_policies=((1, ALL_WAYS), (0, "0xf0")))
        )
        self.assertEqual("4U", generated.setting(VCAT_VM, "num_pclosids"))
        self.assertEqual(VM_WAYS, generated.setting(VCAT_VM, "max_l3_pcbm"))
        own = generated.clos_of[VCAT_VM]
        self.assertEqual(4, len(set(own)))
        self.assertEqual({VM_WAYS}, {generated.l3_masks[clos] for clos in own})
        for vm_name, clos_ids in generated.clos_of.items():
            if vm_name != VCAT_VM:
                self.assertEqual(set(), set(own) & set(clos_ids), vm_name)


if __name__ == "__main__":
    unittest.main()

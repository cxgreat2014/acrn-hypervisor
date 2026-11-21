#
# Copyright (C) 2022 Intel Corporation.
#
# SPDX-License-Identifier: BSD-3-Clause
#

from pathlib import Path
from tempfile import TemporaryDirectory

from defusedxml.ElementTree import tostring
from scenario_config.default_populator import DefaultValuePopulatingStage
from scenario_config.pipeline import PipelineEngine, PipelineObject
from scenario_config.xml_loader import XMLLoadStage

from .load_scenario import load_scenario_xml
from .support import convert_result, scenario_xml_schema_path, write_temp_file


def main(scenario, scenario_json_schema):
    pipeline = PipelineEngine(["schema_path", "scenario_path"])
    pipeline.add_stages([
        XMLLoadStage("schema"),
        XMLLoadStage("scenario"),
        DefaultValuePopulatingStage(),
    ])
    with TemporaryDirectory() as tmpdir:
        write_temp_file(tmpdir, {"scenario.xml": scenario})
        scenario_file_path = Path(tmpdir) / "scenario.xml"

        obj = PipelineObject(
            scenario_path=scenario_file_path,
            schema_path=scenario_xml_schema_path,
        )
        pipeline.run(obj)

        # Clean up the VM_NAME and/or vm_name which does not exist
        etree = obj.get("scenario_etree").getroot()
        vmNames = [name.text for name in etree.findall(".//vm/name")]
        for name in etree.findall(".//IVSHMEM_VM/VM_NAME") + etree.findall(
            ".//vuart_connection/endpoint/vm_name"
        ):
            if name.text not in vmNames:
                name.text = ""

        own_pcpus = etree.findall(".//vm[vm_type = 'RTVM']/own_pcpu")
        for o in own_pcpus:
            o.text = "y"

        result = tostring(obj.get("scenario_etree").getroot())
        result = result.decode()
    result = convert_result({
        "xml": result,
        "json": load_scenario_xml(result, scenario_json_schema),
    })
    return result

# SPDX-License-Identifier: BSD-3-Clause

import json
import logging
import os
from copy import deepcopy

import elementpath
from bs4 import BeautifulSoup
from defusedxml.lxml import fromstring

from .support import convert_result


SORT_KEY_FUNCTIONS = {
    "int": int,
    "lambda s: s": lambda value: value,
    "lambda s: (s.split(' ', maxsplit=1)[-1].split(':')[0], s.split(' ')[0])": (
        lambda value: (value.split(" ", maxsplit=1)[-1].split(":")[0], value.split(" ")[0])
    ),
}


def get_dynamic_scenario(board, scenario_json_schema):
    """

    :type board: str
    :param board: board xml text
    """
    board_xml = fromstring(board)

    def get_enum(source, options, option_names, obj_type):
        elements = [str(x) for x in elementpath.select(source, options) if x]
        element_names = [str(x) for x in elementpath.select(source, option_names) if x]
        # Keep the first occurrence of each option in document order; set()
        # order changes with the hash seed of every process.
        elements = list(dict.fromkeys(zip(elements, element_names)))
        if not elements:
            elements = [("", "")]
        # TODO: Add more converters if needed
        enum_type_convert = {"integer": lambda x: int(x) if x else 0}
        if obj_type in enum_type_convert.keys():
            elements = [(enum_type_convert[obj_type](x[0]), x[1]) for x in elements]
        return elements

    def dynamic_enum(**enum_setting):
        # value from env
        function, source = [
            {"get_enum": get_enum, "board_xml": board_xml}[enum_setting[key]]
            for key in ["function", "source"]
        ]
        # value from given
        selector, name_selector, sorted_func, obj_type = [
            enum_setting[key] for key in ["selector", "name-selector", "sorted", "type"]
        ]

        # get enum data
        enum = function(source, selector, name_selector, obj_type)
        if sorted_func:
            try:
                fn = SORT_KEY_FUNCTIONS[sorted_func]
            except KeyError as error:
                raise ValueError(f"Unsupported dynamic enum sort key: {sorted_func}") from error
            enum = sorted(enum, key=lambda x: fn(x[0]))
        return zip(*enum)

    def dynamic_enum_apply(obj):
        # get json schema enum obj
        if "enum" in obj and isinstance(obj["enum"], dict):
            enum_setting = obj["enum"]
            # check enum obj type
            if enum_setting["type"] == "dynamicEnum":
                enum_setting["type"] = obj.get("type", "")
                # replace json schema obj enum field data
                enum, enum_names = dynamic_enum(**enum_setting)
                obj["enum"] = enum
                obj["enumNames"] = enum_names
        return obj

    data = json.loads(scenario_json_schema, object_hook=dynamic_enum_apply)

    form_schemas = {}
    tab_types = ["HV", "PreLaunchedVM", "ServiceVM", "PostLaunchedVM"]
    form_types = ["BasicConfigType", "AdvancedConfigType"]
    for tab_type in tab_types:
        form_schemas[tab_type] = {}
        for form_type in form_types:
            form_schema = deepcopy(data)
            current_form_type_schema_obj = form_schema["definitions"][f"{tab_type}{form_type}"]
            for key in ["type", "required", "properties"]:
                if key == "required" and key not in current_form_type_schema_obj:
                    form_schema[key] = []
                    continue
                form_schema[key] = current_form_type_schema_obj[key]
            form_schemas[tab_type][form_type] = form_schema

    return form_schemas


def get_cat_info(soup):
    threads = {}
    for thread in soup.select("core thread"):
        cpu_id = thread.select_one("cpu_id")
        thread_id = thread.get("id")
        if thread_id is None or cpu_id is None or cpu_id.text is None:
            continue
        threads[thread_id] = cpu_id.text

    cat_info = []
    for cache in soup.select("caches cache"):
        # <caches> is schema-validated permissively, so a board can omit or
        # corrupt cache attributes. Skip entries that cannot describe a CAT
        # region instead of failing the whole board load.
        cache_level = cache.get("level")
        cache_id = cache.get("id")
        cache_type = cache.get("type")
        if cache_level is None or cache_id is None or cache_type is None:
            continue
        try:
            cache_level = int(cache_level)
        except ValueError:
            continue

        processors = cache.select("processors processor")
        # ignore cache_level 1 and single core cache region
        if cache_level == 1 or len(processors) <= 1:
            continue
        # ignore no CAT capability cache region
        if cache.select_one("#CAT") is None:
            continue

        capacity_mask_length = cache.select_one("capability capacity_mask_length")
        cache_size = cache.select_one("cache_size")
        if (capacity_mask_length is None or capacity_mask_length.text is None or
                cache_size is None or cache_size.text is None):
            continue

        processor_ids = []
        try:
            for processor in processors:
                if processor.text is None or processor.text not in threads:
                    processor_ids = None
                    break
                processor_ids.append(int(threads[processor.text]))
            if processor_ids is None:
                continue
            processor_ids.sort()
            cache_size_value = int(cache_size.text)
            capacity_mask_value = int(capacity_mask_length.text)
        except ValueError:
            continue
        cat_info.append({
            "id": cache_id,
            "level": cache_level,
            "type": cache_type,
            "cache_size": cache_size_value,
            "capacity_mask_length": capacity_mask_value,
            "processors": processor_ids,
        })
    cat_info.sort(key=lambda x: int(x["id"], 16))
    cat_info.sort(key=lambda x: x["level"], reverse=True)
    return cat_info


def get_board_info(board, path):
    soup = BeautifulSoup(board, "xml")
    # Workaround: The pyodide thinks it runs under os.name == posix.
    # So os.path.basename will not work on windows.
    # Here we replace all '\' with '/' to make it work (most of the time).
    try:
        path = path.replace("\\", "/")
        fname = os.path.basename(path)
        basename, _ = os.path.splitext(fname)
        board_name = basename + ".xml" if basename.endswith(".board") else basename + ".board.xml"
    except Exception as e:
        logging.warning(e)
        board_name = "default"
    result = {
        "name": board_name,
        "content": board,
        "CAT_INFO": get_cat_info(soup),
        "BIOS_INFO": soup.select_one("BIOS_INFO").text,
        "BASE_BOARD_INFO": soup.select_one("BASE_BOARD_INFO").text,
    }
    return result


def load_board(board, path, scenario_json_schema):
    result = {
        "scenarioJSONSchema": get_dynamic_scenario(board, scenario_json_schema),
        "boardInfo": get_board_info(board, path),
    }
    return convert_result(result)


main = load_board

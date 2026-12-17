# SPDX-License-Identifier: BSD-3-Clause

import json

import xmltodict


def get_array_and_int_keys(scenario_json_schema):
    array_keys = []
    int_keys = ["@id"]

    def object_mapper(obj):
        if not isinstance(obj, dict):
            return obj
        for key, value in obj.items():
            if not isinstance(value, dict):
                continue
            if value.get("type", "") == "array":
                array_keys.append(key)
            elif value.get("type", "") == "integer":
                int_keys.append(key)
        return obj

    json.loads(scenario_json_schema, object_hook=object_mapper)
    array_keys = list(set(array_keys))
    int_keys = list(set(int_keys))
    return array_keys, int_keys


def load_scenario_xml(scenario, scenario_json_schema):
    """
    convert scenario xml to json data followed scenario json schema

    :type scenario: str
    :param scenario: scenario xml text
    :param scenario_json_schema: schema supplied by the engine caller
    :return:
    """
    arr_keys, int_keys = get_array_and_int_keys(scenario_json_schema)
    schema_root = json.loads(scenario_json_schema)
    scenario_xml = xmltodict.parse(scenario)
    scenario_xml = json.dumps(scenario_xml)

    def correct_struct(obj, schema_nodes):
        """Normalize one dict after its children, as the former object_hook did.

        ``schema_nodes`` are the schemas that can describe ``obj`` at its
        position (empty when the position is not in the schema). Integer keys
        are still collected by bare name, but a value is not converted where
        every schema at its position declares a non-integer type. ``size``,
        for example, is an integer under ``memory`` but a hexadecimal string
        under ``epc_section``.
        """
        keys_need_remove = []
        for key, value in list(obj.items()):
            item_schemas = _item_schemas(
                _property_schemas(schema_nodes, key, schema_root), schema_root
            )
            if isinstance(value, dict):
                value = correct_struct(value, item_schemas)
            elif isinstance(value, list):
                value = [
                    correct_struct(x, item_schemas) if isinstance(x, dict) else x
                    for x in value
                ]
            obj[key] = value
            if value is None:
                keys_need_remove.append(key)
                continue
            if key in int_keys and _may_be_integer(item_schemas, schema_root):
                if isinstance(obj[key], list):
                    obj[key] = [int(x) for x in obj[key]]
                elif not isinstance(value, int):
                    obj[key] = int(value)
            if key in arr_keys and not isinstance(value, list):
                obj[key] = [value]
        for key in keys_need_remove:
            del obj[key]
        return obj

    scenario_dict = correct_struct(json.loads(scenario_xml), [schema_root])
    return scenario_dict


# A schema the walker cannot interpret; it allows any type.
_UNKNOWN_SCHEMA = {}
_COMBINATORS = ("allOf", "anyOf", "oneOf")


def _resolve(node, schema_root):
    """Follow local ``$ref`` pointers; return None when one cannot be resolved."""
    for _ in range(64):
        if not isinstance(node, dict):
            return None
        ref = node.get("$ref")
        if ref is None:
            return node
        if not isinstance(ref, str) or not ref.startswith("#/"):
            return None
        node = schema_root
        for part in ref[2:].split("/"):
            part = part.replace("~1", "/").replace("~0", "~")
            if not isinstance(node, dict) or part not in node:
                return None
            node = node[part]
    return None


def _alternatives(node, schema_root, depth=0):
    """Return ``node`` and every schema reachable through its combinators.

    The VM list, for example, describes its items as a ``oneOf`` over the
    Pre-launched, Service, and Post-launched VM types.
    """
    node = _resolve(node, schema_root)
    if node is None or depth > 16:
        return []
    result = [node]
    for combinator in _COMBINATORS:
        alternatives = node.get(combinator)
        if isinstance(alternatives, list):
            for alternative in alternatives:
                result.extend(_alternatives(alternative, schema_root, depth + 1))
    return result


def _property_schemas(schema_nodes, key, schema_root):
    """Return every schema the given parent schemas declare for ``key``."""
    result = []
    for schema_node in schema_nodes:
        for alternative in _alternatives(schema_node, schema_root):
            properties = alternative.get("properties")
            if isinstance(properties, dict) and key in properties:
                resolved = _resolve(properties[key], schema_root)
                result.append(_UNKNOWN_SCHEMA if resolved is None else resolved)
    return result


def _schema_types(node, schema_root):
    """Return the set of JSON types ``node`` allows, or None when unknown."""
    node = _resolve(node, schema_root)
    if node is None:
        return None
    if "type" in node:
        types = node["type"]
        return {types} if isinstance(types, str) else set(types)
    for combinator in ("anyOf", "oneOf"):
        if isinstance(node.get(combinator), list):
            types = set()
            for alternative in node[combinator]:
                alternative_types = _schema_types(alternative, schema_root)
                if alternative_types is None:
                    return None
                types |= alternative_types
            return types
    return None


def _item_schemas(property_schemas, schema_root):
    """Return the schemas of one XML element of a property."""
    result = []
    for property_schema in property_schemas:
        if _schema_types(property_schema, schema_root) == {"array"}:
            items = _resolve(property_schema.get("items"), schema_root)
            result.append(_UNKNOWN_SCHEMA if items is None else items)
        else:
            result.append(property_schema)
    return result


def _may_be_integer(schema_nodes, schema_root):
    """False only when every known schema at a position excludes integers."""
    if not schema_nodes:
        return True
    for schema_node in schema_nodes:
        types = _schema_types(schema_node, schema_root)
        if types is None or "integer" in types:
            return True
    return False


def main(scenario, scenario_json_schema):
    result = load_scenario_xml(scenario, scenario_json_schema)
    from .support import convert_result

    return convert_result(result)

#!/usr/bin/env python3
"""Generate golden artifacts with the pre-refactor Pyodide engine modules.

Run this script with an interpreter whose ``sys.path`` contains the
``misc/config_tools`` directory of a reference checkout (see README.md). The
reference checkout supplies the ``configurator.pyodide`` modules and the
``scenario_config`` / ``launch_config`` libraries; the samples always come
from the ``misc/config_tools/data`` directory next to this test tree, so only
code differences are compared.

Examples::

    python reference_artifacts.py --list
    python reference_artifacts.py --output /tmp/golden-reference
    python reference_artifacts.py --output artifacts --case generic_board/shared
"""

import argparse
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from golden_cases import discover_samples, generate_artifacts, write_artifacts  # noqa: E402


def load_reference_engine():
    # The pre-refactor modules live in configurator/pyodide and read
    # configurator/packages/configurator/build/assets/scenario.json at import.
    from configurator.pyodide import generateConfigSummary, generateLaunchScript, populateDefaultValues

    return (
        populateDefaultValues.main,
        generateConfigSummary.main,
        generateLaunchScript.main,
    )


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--output", type=Path, help="directory that receives <board>/<scenario>/ artifacts")
    parser.add_argument("--case", action="append", default=[], help="limit to a <board>/<scenario> case")
    parser.add_argument("--list", action="store_true", help="list discovered cases and aliases, then exit")
    args = parser.parse_args(argv)

    cases, aliases = discover_samples()
    if args.case:
        unknown = set(args.case) - {case.name for case in cases}
        if unknown:
            parser.error("unknown case(s): {}".format(", ".join(sorted(unknown))))
        cases = [case for case in cases if case.name in args.case]

    if args.list:
        for case in cases:
            print("{}\t{}".format(case.name, case.board_path.name))
        for alias, target in sorted(aliases.items()):
            print("alias {}/{} -> {}".format(alias.parent.name, alias.name, target.name))
        return 0
    if args.output is None:
        parser.error("--output is required unless --list is given")

    populate, summary, launch = load_reference_engine()
    for case in cases:
        artifacts = generate_artifacts(case, populate, summary, launch)
        write_artifacts(args.output / case.name, artifacts)
        print("{}: {}".format(case.name, ", ".join(sorted(artifacts))))
    return 0


if __name__ == "__main__":
    sys.exit(main())

#!/usr/bin/env python3
#
# SPDX-License-Identifier: BSD-3-Clause
#
"""Write the licence files that the Configurator Debian package installs.

The package embeds third-party code: Rust crates in the binary, npm packages
and Pyodide in the bundled web assets, and Python wheels that Pyodide loads.
This script writes, into an output directory:

- ``copyright``: a machine-readable Debian copyright file for the project;
- ``THIRD-PARTY-NOTICES``: name, version, licence, source and the licence
  texts each component ships, for every Rust crate of the host build, every
  bundled wheel, the bundled vue-json-schema-form and Pyodide, followed by
  Yarn's disclaimer for the production npm packages.

``src-tauri/tauri.conf.json`` installs both under
``/usr/share/doc/acrn-configurator/``. ``misc/packaging/gen_acrn_deb.py`` runs
this script before bundling the package; run it by hand before a direct
``yarn tauri build`` that bundles the .deb.
"""
import argparse
import email.parser
import json
import os
import re
import subprocess
import sys
import zipfile
from dataclasses import dataclass, field
from pathlib import Path

CONFIGURATOR_ROOT = Path(__file__).resolve().parents[1]
REPOSITORY_ROOT = CONFIGURATOR_ROOT.parents[2]
DOC_DIRECTORY = '/usr/share/doc/acrn-configurator'
LICENSE_PREFIXES = ('LICENSE', 'LICENCE', 'COPYING', 'NOTICE', 'COPYRIGHT')
# The project's own wheels are covered by the Debian copyright file.
PROJECT_WHEELS = ('acrn_config_tools', 'acrn_configurator_engine')
PYODIDE = {
    'name': 'pyodide',
    'license': 'MPL-2.0; the bundled CPython runtime is under PSF-2.0',
    'url': 'https://github.com/pyodide/pyodide',
    'note': 'The MPL-2.0 text is at https://mozilla.org/MPL/2.0/; the source '
            'of this release is at the URL above.',
}


@dataclass
class Component:
    name: str
    version: str
    license: str
    url: str
    texts: list = field(default_factory=list)
    note: str = ''


def is_license_file(name):
    return Path(name).name.upper().startswith(LICENSE_PREFIXES)


def rust_components(metadata):
    """Registry crates in the resolved graph, with the licence files they ship."""
    in_graph = {node['id'] for node in metadata['resolve']['nodes']}
    components = []
    for package in metadata['packages']:
        if package['id'] not in in_graph or package['source'] is None:
            continue
        directory = Path(package['manifest_path']).parent
        texts = [(entry.name, entry.read_text(encoding='utf-8', errors='replace'))
                 for entry in sorted(directory.iterdir())
                 if entry.is_file() and is_license_file(entry.name)]
        components.append(Component(
            package['name'], package['version'], package['license'] or 'unknown',
            package['repository'] or f'https://crates.io/crates/{package["name"]}', texts))
    return sorted(components, key=lambda component: (component.name, component.version))


def bundled_wheels(third_party):
    """Every wheel that ships with the application, also those in the pyodide folder."""
    return sorted(third_party.rglob('*.whl'))


def wheel_components(paths):
    """Third-party wheels with their METADATA licence and dist-info licence files."""
    components = []
    for path in sorted(paths):
        with zipfile.ZipFile(path) as wheel:
            members = wheel.namelist()
            dist_info = next(name.split('/')[0] for name in members
                             if name.split('/')[0].endswith('.dist-info'))
            metadata = email.parser.Parser().parsestr(
                wheel.read(f'{dist_info}/METADATA').decode('utf-8'))
            if metadata['Name'].replace('-', '_') in PROJECT_WHEELS:
                continue
            texts = [(Path(member).name, wheel.read(member).decode('utf-8', 'replace'))
                     for member in sorted(members)
                     if member.startswith(f'{dist_info}/') and is_license_file(member)]
            license_name = metadata['License-Expression'] or metadata['License'] or 'unknown'
            components.append(Component(
                metadata['Name'], metadata['Version'], license_name.strip().splitlines()[0],
                metadata['Home-page'] or f'https://pypi.org/project/{metadata["Name"]}/',
                texts))
    return components


def npm_section(disclaimer):
    """Yarn names a project without a "name" the workspace aggregator."""
    return re.sub(r'PORTIONS OF THE .*? PRODUCT\.', 'PORTIONS OF THE ACRN CONFIGURATOR.',
                  disclaimer, count=1)


def render(components, npm_disclaimer):
    rule = '=' * 79
    parts = ['Third-party software in the ACRN Configurator\n\n'
             'The ACRN Configurator package contains the following third-party\n'
             'components. Each entry lists its licence and the licence texts it\n'
             'ships.\n']
    for component in components:
        entry = [rule, f'{component.name} {component.version}',
                 f'License: {component.license}', f'Source: {component.url}']
        if component.note:
            entry.append(component.note)
        for name, text in component.texts:
            entry.append(f'\n--- {name} ---\n{text.rstrip()}')
        parts.append('\n'.join(entry) + '\n')
    parts.append(f'{rule}\nnpm packages in the bundled web application\n\n'
                 f'{npm_section(npm_disclaimer).rstrip()}\n')
    return '\n'.join(parts)


def debian_copyright(project_license):
    lines = project_license.rstrip().splitlines()
    holder = next(line for line in lines if line.lower().startswith('copyright'))
    holder = holder.split(')', 1)[1].strip() if ')' in holder else holder
    body = '\n'.join(f' {line}' if line.strip() else ' .' for line in lines)
    return ('Format: https://www.debian.org/doc/packaging-manuals/copyright-format/1.0/\n'
            'Upstream-Name: acrn-configurator\n'
            'Source: https://github.com/projectacrn/acrn-hypervisor\n'
            '\n'
            'Files: *\n'
            f'Copyright: {holder}\n'
            'License: BSD-3-Clause\n'
            f'{body}\n'
            '\n'
            'Comment: The package also contains third-party components. Their\n'
            f' licences and notices are in {DOC_DIRECTORY}/THIRD-PARTY-NOTICES.\n')


def host_triple():
    output = subprocess.run(['cargo', '-vV'], check=True, capture_output=True,
                            text=True).stdout
    return next(line.split(':', 1)[1].strip() for line in output.splitlines()
                if line.startswith('host:'))


def collect():
    metadata = json.loads(subprocess.run(
        ['cargo', 'metadata', '--format-version', '1', '--locked',
         '--filter-platform', host_triple()],
        cwd=CONFIGURATOR_ROOT / 'src-tauri', check=True, capture_output=True,
        text=True).stdout)
    third_party = CONFIGURATOR_ROOT / 'public' / 'third-party'
    library = json.loads((CONFIGURATOR_ROOT / 'third_party' / 'library.json')
                         .read_text(encoding='utf-8'))
    pyodide_version = next(entry['name'].split('@', 1)[1] for entry in library['library']
                           if entry['name'].startswith('pyodide@'))
    schema_form = CONFIGURATOR_ROOT / 'third_party' / 'vue-json-schema-form'
    components = rust_components(metadata)
    components += wheel_components(bundled_wheels(third_party))
    components.append(Component(
        'vue-json-schema-form', 'bundled copy', 'Apache-2.0',
        'https://github.com/lljj-x/vue-json-schema-form',
        [('LICENSE.vue-json-schema-form',
          (schema_form / 'LICENSE.vue-json-schema-form').read_text(encoding='utf-8'))]))
    components.append(Component(
        PYODIDE['name'], pyodide_version, PYODIDE['license'], PYODIDE['url'],
        note=PYODIDE['note']))
    yarn = 'yarn.cmd' if os.name == 'nt' else 'yarn'
    npm_disclaimer = subprocess.run(
        [yarn, '--silent', 'licenses', 'generate-disclaimer', '--prod'],
        cwd=CONFIGURATOR_ROOT, check=True, capture_output=True, text=True).stdout
    return components, npm_disclaimer


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument('--output', type=Path,
                        default=CONFIGURATOR_ROOT / 'src-tauri' / 'target' / 'notices',
                        help='directory for copyright and THIRD-PARTY-NOTICES')
    args = parser.parse_args(argv)
    components, npm_disclaimer = collect()
    args.output.mkdir(parents=True, exist_ok=True)
    (args.output / 'copyright').write_text(
        debian_copyright((REPOSITORY_ROOT / 'LICENSE').read_text(encoding='utf-8')),
        encoding='utf-8')
    (args.output / 'THIRD-PARTY-NOTICES').write_text(
        render(components, npm_disclaimer), encoding='utf-8')
    print(f'third_party_notices: {len(components)} components written to {args.output}')
    return 0


if __name__ == '__main__':
    sys.exit(main())

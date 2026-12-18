# SPDX-License-Identifier: BSD-3-Clause
"""Tests for scripts/third_party_notices.py."""
import importlib.util
import tempfile
import unittest
import zipfile
from pathlib import Path


CONFIGURATOR_ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location(
    'third_party_notices', CONFIGURATOR_ROOT / 'scripts' / 'third_party_notices.py')
notices = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(notices)


def cargo_metadata(root):
    """Metadata of a workspace crate that depends on one registry crate."""
    crate = root / 'serde-1.0.0'
    crate.mkdir()
    (crate / 'Cargo.toml').write_text('[package]\n')
    (crate / 'LICENSE-MIT').write_text('MIT text of serde\n')
    unused = root / 'winapi-0.3.0'
    unused.mkdir()
    (unused / 'Cargo.toml').write_text('[package]\n')
    return {
        'packages': [
            {'id': 'app', 'name': 'acrn-configurator', 'version': '0.3.0', 'source': None,
             'license': 'BSD-3-Clause', 'repository': None,
             'manifest_path': str(root / 'app' / 'Cargo.toml')},
            {'id': 'serde', 'name': 'serde', 'version': '1.0.0',
             'source': 'registry+https://github.com/rust-lang/crates.io-index',
             'license': 'MIT OR Apache-2.0', 'repository': 'https://github.com/serde-rs/serde',
             'manifest_path': str(crate / 'Cargo.toml')},
            {'id': 'winapi', 'name': 'winapi', 'version': '0.3.0',
             'source': 'registry+https://github.com/rust-lang/crates.io-index',
             'license': 'MIT', 'repository': None,
             'manifest_path': str(unused / 'Cargo.toml')},
        ],
        # Filtered to the host platform: winapi is not in the resolve graph.
        'resolve': {'nodes': [{'id': 'app'}, {'id': 'serde'}]},
    }


def write_wheel(path, name, version, license_name, files):
    with zipfile.ZipFile(path, 'w') as wheel:
        dist_info = f'{name}-{version}.dist-info'
        wheel.writestr(f'{dist_info}/METADATA',
                       f'Metadata-Version: 2.1\nName: {name}\nVersion: {version}\n'
                       f'License: {license_name}\n')
        for member, text in files.items():
            wheel.writestr(f'{dist_info}/{member}', text)


class RustComponentTests(unittest.TestCase):
    def test_lists_registry_crates_of_the_host_graph_with_their_license_texts(self):
        with tempfile.TemporaryDirectory() as directory:
            components = notices.rust_components(cargo_metadata(Path(directory)))
        self.assertEqual([(c.name, c.version, c.license) for c in components],
                         [('serde', '1.0.0', 'MIT OR Apache-2.0')])
        self.assertEqual(components[0].texts, [('LICENSE-MIT', 'MIT text of serde\n')])
        self.assertEqual(components[0].url, 'https://github.com/serde-rs/serde')


class WheelComponentTests(unittest.TestCase):
    def test_reads_metadata_and_license_files_from_a_wheel(self):
        with tempfile.TemporaryDirectory() as directory:
            wheel = Path(directory) / 'xmltodict-0.12.0-py2.py3-none-any.whl'
            write_wheel(wheel, 'xmltodict', '0.12.0', 'MIT',
                        {'LICENSE': 'MIT text of xmltodict\n', 'RECORD': ''})
            components = notices.wheel_components([wheel])
        self.assertEqual([(c.name, c.version, c.license) for c in components],
                         [('xmltodict', '0.12.0', 'MIT')])
        self.assertEqual(components[0].texts, [('LICENSE', 'MIT text of xmltodict\n')])

    def test_finds_the_wheels_shipped_in_the_pyodide_folder_too(self):
        with tempfile.TemporaryDirectory() as directory:
            third_party = Path(directory)
            (third_party / 'pyodide').mkdir()
            write_wheel(third_party / 'xmltodict-0.12.0-py2.py3-none-any.whl',
                        'xmltodict', '0.12.0', 'MIT', {})
            write_wheel(third_party / 'pyodide' / 'lxml-6.0.2-cp314-cp314-pyodide.whl',
                        'lxml', '6.0.2', 'BSD-3-Clause', {})
            components = notices.wheel_components(notices.bundled_wheels(third_party))
        self.assertEqual(sorted(c.name for c in components), ['lxml', 'xmltodict'])

    def test_skips_the_project_wheels(self):
        with tempfile.TemporaryDirectory() as directory:
            wheel = Path(directory) / 'acrn_config_tools-3.0-py3-none-any.whl'
            write_wheel(wheel, 'acrn_config_tools', '3.0', 'BSD-3-Clause', {})
            self.assertEqual(notices.wheel_components([wheel]), [])


class RenderTests(unittest.TestCase):
    def test_notices_name_every_component_and_keep_the_npm_disclaimer(self):
        components = [
            notices.Component('serde', '1.0.0', 'MIT OR Apache-2.0', 'https://x',
                              [('LICENSE-MIT', 'MIT text of serde\n')]),
            notices.Component('pyodide', '314.0.8', 'MPL-2.0', 'https://y', []),
        ]
        text = notices.render(components, 'THE FOLLOWING NPM SOFTWARE\nvue MIT\n')
        self.assertIn('serde 1.0.0', text)
        self.assertIn('License: MIT OR Apache-2.0', text)
        self.assertIn('MIT text of serde', text)
        self.assertIn('pyodide 314.0.8', text)
        self.assertIn('Source: https://y', text)
        self.assertIn('THE FOLLOWING NPM SOFTWARE\nvue MIT', text)

    def test_npm_disclaimer_names_the_configurator(self):
        disclaimer = ('THE FOLLOWING SETS FORTH ATTRIBUTION NOTICES FOR THIRD PARTY SOFTWARE '
                      'THAT MAY BE CONTAINED IN PORTIONS OF THE WORKSPACE AGGREGATOR '
                      'AD9663C2 5F59 480B AB51 A0C259447024 PRODUCT.\n\n-----\nvue\n')
        self.assertEqual(notices.npm_section(disclaimer),
                         'THE FOLLOWING SETS FORTH ATTRIBUTION NOTICES FOR THIRD PARTY SOFTWARE '
                         'THAT MAY BE CONTAINED IN PORTIONS OF THE ACRN CONFIGURATOR.\n\n'
                         '-----\nvue\n')

    def test_debian_copyright_carries_the_project_license(self):
        text = notices.debian_copyright('BSD 3-Clause License\n\nCopyright (c) 2017-2022, '
                                        'Project ACRN\n\nRedistribution ...\n')
        self.assertTrue(text.startswith('Format: https://www.debian.org/doc/'
                                        'packaging-manuals/copyright-format/1.0/\n'))
        self.assertIn('Copyright: 2017-2022, Project ACRN', text)
        self.assertIn('License: BSD-3-Clause\n BSD 3-Clause License\n .\n', text)
        self.assertIn('/usr/share/doc/acrn-configurator/THIRD-PARTY-NOTICES', text)


if __name__ == '__main__':
    unittest.main()

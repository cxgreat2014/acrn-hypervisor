"""Regression tests for the Configurator build and packaging contracts."""
import importlib.util
import json
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path


CONFIGURATOR_ROOT = Path(__file__).resolve().parents[2]
REPOSITORY_ROOT = CONFIGURATOR_ROOT.parents[2]
WORKFLOW = REPOSITORY_ROOT / '.github' / 'workflows' / 'configurator.yml'
REQUIREMENTS = CONFIGURATOR_ROOT / 'requirements.txt'
TAURI_CONFIG = CONFIGURATOR_ROOT / 'src-tauri' / 'tauri.conf.json'
CARGO_TOML = CONFIGURATOR_ROOT / 'src-tauri' / 'Cargo.toml'
MAIN_RS = CONFIGURATOR_ROOT / 'src-tauri' / 'src' / 'main.rs'
PACKAGE_JSON = CONFIGURATOR_ROOT / 'package.json'
YARN_LOCK = CONFIGURATOR_ROOT / 'yarn.lock'
# The Makefile target and gen_acrn_deb.py build the Debian package.
ON_LINUX = sys.platform.startswith('linux')
CAPABILITIES = CONFIGURATOR_ROOT / 'src-tauri' / 'capabilities' / 'migrated.json'
JSON2XML = CONFIGURATOR_ROOT / 'src' / 'lib' / 'json2xml.js'
GEN_DEB = REPOSITORY_ROOT / 'misc' / 'packaging' / 'gen_acrn_deb.py'


class WorkflowPinTests(unittest.TestCase):
    def test_every_action_is_pinned_to_a_commit(self):
        uses = [line.strip() for line in WORKFLOW.read_text(encoding='utf-8').splitlines()
                if line.strip().startswith('uses:')]
        self.assertGreater(len(uses), 0)
        for line in uses:
            self.assertRegex(
                line,
                r'^uses:\s+[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+@[0-9a-f]{40}(\s+#.*)?$',
                f'Action is not pinned to a commit SHA: {line}',
            )

    def test_tauri_driver_install_is_pinned(self):
        # An unpinned "cargo install" takes the newest release, which can
        # require a newer Rust than the toolchain the workflow pins.
        installs = [line.strip() for line in WORKFLOW.read_text(encoding='utf-8').splitlines()
                    if 'cargo install tauri-driver' in line]
        self.assertGreater(len(installs), 0)
        for line in installs:
            self.assertRegex(line, r'--version \d+\.\d+\.\d+\b', line)
            self.assertIn('--locked', line)

    def test_windows_e2e_runs_an_e2e_build(self):
        # windows.e2e.js keeps its history in ACRN_CONFIGURATOR_CONFIG_DIR,
        # which only builds with the e2e feature read; the release binary
        # would use the runner's real profile and refuse the test folder.
        workflow = WORKFLOW.read_text(encoding='utf-8')
        suite = workflow.index('tests/e2e/windows.e2e.js')
        step = workflow.rindex('- name: Run Windows WebView2 end-to-end tests', 0, suite)
        self.assertIn('yarn build:e2e', workflow[step:suite])

    def test_ci_installers_are_installed_on_windows_11(self):
        # The build job tests its installers on Windows Server; a second job
        # installs the same uploaded artifact on a clean Windows 11 runner.
        workflow = WORKFLOW.read_text(encoding='utf-8')
        job = workflow[workflow.index('\n  windows-11-install:'):]
        self.assertIn('needs: build', job)
        self.assertIn('runs-on: windows-11-arm', job)
        self.assertIn('timeout-minutes:', job)
        self.assertRegex(job, r'actions/download-artifact@[0-9a-f]{40}')
        self.assertIn('name: configurator-windows', job)
        # Notices are public; the job log needs a GitHub login.
        self.assertEqual(job.count('::notice title='), 2)
        for text in ['msiexec.exe', "'/S'", 'uninstall.exe']:
            self.assertIn(text, job)

    def test_build_job_has_a_timeout(self):
        self.assertIn('timeout-minutes:', WORKFLOW.read_text(encoding='utf-8'))

    def test_workflow_runs_the_native_and_frontend_quality_gates(self):
        workflow = WORKFLOW.read_text(encoding='utf-8')
        for command in ['yarn lint', 'yarn typecheck', 'yarn format:check',
                        'cargo test --manifest-path src-tauri/Cargo.toml',
                        'cargo fmt --manifest-path src-tauri/Cargo.toml --check',
                        'cargo clippy --manifest-path src-tauri/Cargo.toml']:
            self.assertIn(command, workflow,
                          f'the workflow must run: {command}')

    def test_windows_workflow_runs_webdriver_and_installer_smoke(self):
        workflow = WORKFLOW.read_text(encoding='utf-8')
        for token in ['tests/e2e/windows.e2e.js', 'msedgedriver',
                      'msiexec.exe', 'cargo install tauri-driver',
                      'Smoke-test the MSI installer',
                      'Smoke-test the NSIS installer']:
            self.assertIn(token, workflow,
                          f'the Windows workflow must exercise: {token}')

    def test_windows_workflow_uses_the_retrying_e2e_runner(self):
        workflow = WORKFLOW.read_text(encoding='utf-8')
        self.assertIn('scripts/e2e-run.cjs', workflow,
                      'the Windows suite must keep the WebDriver session retry')

    def test_windows_workflow_preserves_e2e_diagnostics(self):
        workflow = WORKFLOW.read_text(encoding='utf-8')
        self.assertIn('Upload Windows E2E diagnostics', workflow)
        self.assertIn('test-results/e2e/windows', workflow)
        self.assertIn("if: always() && matrix.platform == 'windows'", workflow,
                      'the diagnostics artifact must be uploaded unconditionally')

    def test_windows_workflow_makes_xmllint_available(self):
        workflow = WORKFLOW.read_text(encoding='utf-8')
        self.assertIn('xmllint.exe', workflow,
                      'the workflow must locate the real xmllint binary')
        self.assertIn("Get-Command xmllint", workflow,
                      'the Windows build must fail early when xmllint is missing')

    def test_frontend_is_built_before_the_rust_crate_compiles(self):
        # tauri::generate_context! embeds ../dist at compile time, so cargo
        # cannot even build the tests in a fresh checkout without it.
        workflow = WORKFLOW.read_text(encoding='utf-8')
        rust = workflow.index('cargo test --manifest-path src-tauri/Cargo.toml')
        self.assertLess(workflow.index('run: yarn build:web'), rust)

    def test_e2e_builds_enable_the_test_feature(self):
        package = json.loads(
            (CONFIGURATOR_ROOT / 'package.json').read_text(encoding='utf-8'))
        scripts = package['scripts']
        self.assertIn('--features e2e', scripts['build:e2e'])
        self.assertIn('--features e2e', scripts['test:e2e:coverage'])

    def test_linux_artifact_uploads_one_deb_glob(self):
        workflow = WORKFLOW.read_text(encoding='utf-8')
        deb_globs = [line.strip() for line in workflow.splitlines()
                     if '*.deb' in line and line.strip().startswith('build/')]
        self.assertEqual(len(deb_globs), 1,
                         f'expected exactly one .deb upload glob, found {deb_globs}')

    def test_linux_workflow_builds_rpm_and_appimage_separately(self):
        workflow = WORKFLOW.read_text(encoding='utf-8')
        make_step = workflow.index('run: make configurator')
        bundle_step = workflow.index('yarn tauri build --bundles rpm,appimage')
        verify_step = workflow.index('- name: Verify Linux packages')
        self.assertLess(make_step, bundle_step)
        self.assertLess(bundle_step, verify_step,
                        'the RPM and AppImage must exist before they are verified')
        for artifact in ['bundle/rpm/*.rpm', 'bundle/appimage/*.AppImage']:
            self.assertIn(artifact, workflow[verify_step:],
                          f'the Linux job must still verify and upload {artifact}')

    def test_configurator_deb_build_packages_only_the_deb(self):
        source = GEN_DEB.read_text(encoding='utf-8')
        start = source.index('def create_configurator_deb(')
        body = source[start:source.index('\ndef ', start + 1)]
        self.assertIn("'yarn tauri build --bundles deb'", body)
        self.assertNotIn("'yarn build'", body,
                         'building every bundle lets an AppImage failure '
                         'discard the .deb')

    def test_requirements_are_version_bounded(self):
        for line in REQUIREMENTS.read_text(encoding='utf-8').splitlines():
            if not line.strip():
                continue
            self.assertRegex(
                line.strip(),
                r'^[A-Za-z0-9_.-]+\s*(==|>=|<=|~=|!=|>|<)',
                f'requirement has no version bound: {line}',
            )

    def test_requirements_use_the_beautifulsoup4_distribution(self):
        names = {
            re.split(r'[<>=!~]', line, maxsplit=1)[0].strip().lower()
            for line in REQUIREMENTS.read_text(encoding='utf-8').splitlines()
            if line.strip()
        }
        self.assertIn('beautifulsoup4', names)
        # `bs4` is a PyPI shim that does not provide the BeautifulSoup module
        # used by the schema tooling.
        self.assertNotIn('bs4', names)

    def test_missing_configurator_deb_fails_the_build(self):
        source = GEN_DEB.read_text(encoding='utf-8')
        marker = "No acrn-configurator deb found!"
        index = source.index(marker)
        tail = source[index:index + 200]
        self.assertIn('sys.exit(1)', tail,
                      'a missing Configurator .deb must exit non-zero')

    @unittest.skipUnless(ON_LINUX and shutil.which('make'),
                         'the configurator target builds the Debian package on Linux')
    def test_configurator_target_fails_without_yarn_or_cargo(self):
        # Without the tools the target cannot build a package, so make must
        # not report success with no .deb in build/.
        result = subprocess.run(
            ['make', '-s', '-C', str(REPOSITORY_ROOT), 'configurator',
             'YARN_BIN=/nonexistent/yarn', 'CARGO_BIN=/nonexistent/cargo'],
            capture_output=True, text=True, timeout=300)
        self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("'yarn' or 'cargo' utility is not available",
                      result.stdout + result.stderr)

    # gen_acrn_deb runs "bash" without a shell; on Windows CreateProcess
    # finds System32\\bash.exe (the WSL launcher) before anything on PATH.
    @unittest.skipUnless(ON_LINUX, 'gen_acrn_deb builds the Debian package on Linux')
    def test_clean_removes_multiple_log_files(self):
        spec = importlib.util.spec_from_file_location('gen_acrn_deb', GEN_DEB)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        command = ("bash -c \"find . -path ./configurator/third_party "
                   "-prune -o -name '*.log' -exec rm -f {} +\"")
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / 'first.log').write_text('first', encoding='utf-8')
            (root / 'second.log').write_text('second', encoding='utf-8')
            (root / 'keep.txt').write_text('keep', encoding='utf-8')
            self.assertEqual(0, module.run_command(command, root))
            self.assertFalse((root / 'first.log').exists())
            self.assertFalse((root / 'second.log').exists())
            self.assertTrue((root / 'keep.txt').exists())


LICENSED_SOURCE_DIRECTORIES = ['src', 'src-tauri/src', 'scripts', 'engine/python/src']
LICENSED_SOURCE_SUFFIXES = {'.py', '.rs', '.ts', '.vue', '.js', '.cjs', '.mjs'}


class LicenseTests(unittest.TestCase):
    def test_sources_carry_an_spdx_identifier(self):
        missing = []
        for directory in LICENSED_SOURCE_DIRECTORIES:
            for source in sorted((CONFIGURATOR_ROOT / directory).rglob('*')):
                if source.suffix not in LICENSED_SOURCE_SUFFIXES or not source.is_file():
                    continue
                head = source.read_text(encoding='utf-8').splitlines()[:5]
                if not any('SPDX-License-Identifier: BSD-3-Clause' in line for line in head):
                    missing.append(str(source.relative_to(CONFIGURATOR_ROOT)))
        self.assertEqual(missing, [], 'sources without an SPDX header')

    def test_cargo_license_is_an_spdx_expression(self):
        cargo = CARGO_TOML.read_text(encoding='utf-8')
        self.assertRegex(cargo, r'(?m)^license = "BSD-3-Clause"$')

    def test_engine_distribution_ships_the_license_text(self):
        engine = CONFIGURATOR_ROOT / 'engine' / 'python'
        self.assertTrue((engine / 'LICENSE').is_file(),
                        'setuptools includes LICENSE in the wheel automatically')


def caret_floor(spec):
    match = re.fullmatch(r'\^(\d+)\.(\d+)\.(\d+)', spec)
    return tuple(int(part) for part in match.groups()) if match else None


class DependencyTests(unittest.TestCase):
    def test_lockfile_uses_only_the_public_registry(self):
        lock = YARN_LOCK.read_text(encoding='utf-8')
        resolved = re.findall(r'^  resolved "(https://[^/]+)/', lock, re.M)
        self.assertTrue(resolved)
        self.assertEqual(sorted(set(resolved)), ['https://registry.yarnpkg.com'])

    def test_yarn_classic_pins_use_resolutions(self):
        package = json.loads(PACKAGE_JSON.read_text(encoding='utf-8'))
        self.assertNotIn('overrides', package, 'Yarn Classic ignores npm overrides')
        self.assertIn('resolutions', package)

    def test_vite_and_vitest_share_a_fixed_vite(self):
        dev = json.loads(PACKAGE_JSON.read_text(encoding='utf-8'))['devDependencies']
        self.assertGreaterEqual(caret_floor(dev['vite']), (6, 4, 4),
                                'vite must be a range at or above the 6.4.4 fixes')
        # Vitest advisories (tinypool, @vitest/mocker) are fixed only in 4.1.12.
        self.assertGreaterEqual(caret_floor(dev['vitest']), (4, 1, 12))
        self.assertEqual(dev['@vitest/coverage-istanbul'], dev['vitest'])
        self.assertFalse((CONFIGURATOR_ROOT / 'node_modules' / 'vitest' / 'node_modules'
                          / 'vite').exists(), 'vitest must use the project vite')


class PackageNoticeTests(unittest.TestCase):
    def test_deb_has_a_description_and_installs_the_notices(self):
        bundle = json.loads(TAURI_CONFIG.read_text(encoding='utf-8'))['bundle']
        for key in ['copyright', 'shortDescription', 'longDescription']:
            self.assertTrue(bundle.get(key), f'bundle.{key} must not be empty')
        files = bundle['linux']['deb']['files']
        self.assertEqual(files['/usr/share/doc/acrn-configurator/copyright'],
                         'target/notices/copyright')
        self.assertEqual(files['/usr/share/doc/acrn-configurator/THIRD-PARTY-NOTICES'],
                         'target/notices/THIRD-PARTY-NOTICES')

    def test_deb_build_generates_the_notices_before_bundling(self):
        script = GEN_DEB.read_text(encoding='utf-8')
        generate = script.index('scripts/third_party_notices.py')
        self.assertLess(script.index('third_party_manager.py install'), generate,
                        'the notices read the installed wheels')
        self.assertLess(generate, script.index("'yarn tauri build --bundles deb'"))


class NativeSurfaceTests(unittest.TestCase):
    def test_content_security_policy_is_configured(self):
        config = json.loads(TAURI_CONFIG.read_text(encoding='utf-8'))
        security = config['app']['security']
        self.assertTrue(security.get('csp'), 'the application CSP must be explicit')
        self.assertIn("default-src 'self'", security['csp'])
        self.assertIn('wasm-unsafe-eval', security['csp'])
        self.assertNotIn("'unsafe-eval'", security['csp'])
        self.assertNotIn("'unsafe-eval'", security['devCsp'])

    def test_release_builds_do_not_force_devtools(self):
        cargo = CARGO_TOML.read_text(encoding='utf-8')
        self.assertNotRegex(cargo, r'tauri\s*=\s*\{[^}]*"devtools"',
                            'the devtools feature must not be unconditional')

    def test_removed_commands_are_not_registered(self):
        main_rs = MAIN_RS.read_text(encoding='utf-8')
        for command in ['acrn_remove_dir', 'acrn_is_file',
                        'set_working_folder', 'write_board']:
            self.assertNotIn(command, main_rs,
                             f'{command} must not be part of the IPC surface')

    def test_release_builds_do_not_register_test_hooks(self):
        main_rs = MAIN_RS.read_text(encoding='utf-8')
        release = main_rs.split('#[cfg(not(feature = "e2e"))]\nfn run()', 1)
        self.assertEqual(len(release), 2, 'main.rs must keep a release run()')
        handlers = release[1].split('])', 1)[0]
        self.assertIn('get_history', handlers)
        for command in ['force_reset', 'e2e_']:
            self.assertNotIn(command, handlers,
                             f'{command} must only be registered in E2E builds')

    def test_capabilities_grant_only_the_dialogs_the_page_uses(self):
        permissions = json.loads(CAPABILITIES.read_text(encoding='utf-8'))['permissions']
        self.assertIn('dialog:allow-message', permissions)
        # File pickers go through pick_workspace and pick_import_file, which
        # grant scopes in Rust; the page never opens the plugin's picker.
        self.assertNotIn('dialog:allow-open', permissions)

    def test_production_sources_have_no_debugger_statements(self):
        self.assertNotIn('debugger;', JSON2XML.read_text(encoding='utf-8'))


if __name__ == '__main__':
    unittest.main()

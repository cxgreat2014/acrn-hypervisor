import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path, PurePosixPath
import tarfile
import tempfile
import unittest
from unittest import mock

import requests
import urllib3


MANAGER_PATH = Path(__file__).resolve().parents[2] / 'scripts' / 'third_party_manager.py'
SPEC = importlib.util.spec_from_file_location('configurator_third_party_manager', MANAGER_PATH)
manager = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(manager)

WHEEL_CONTENT = b'wheel contents'
WHEEL_SHA256 = hashlib.sha256(WHEEL_CONTENT).hexdigest()


class FakeResponse:
    def __init__(self, body=b'', headers=None, error=None, raw=None):
        self.raw = raw if raw is not None else io.BytesIO(body)
        self.headers = headers or {}
        self.error = error

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc_value, traceback):
        return False

    def raise_for_status(self):
        if self.error is not None:
            raise self.error


class BrokenStream:
    def __init__(self):
        self.read_count = 0

    def read(self, size=-1):
        self.read_count += 1
        if self.read_count == 1:
            return b'partial'
        raise OSError('connection interrupted')


class ManagerTestCase(unittest.TestCase):
    def setUp(self):
        self.temporary_directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary_directory.cleanup)
        self.root = Path(self.temporary_directory.name)
        self.config_root = self.root / 'config'
        self.project_root = self.root / 'project'
        self.destination_root = self.project_root / 'public' / 'third-party'
        arbitrary_cwd = self.root / 'arbitrary-cwd'
        self.config_root.mkdir()
        self.project_root.mkdir()
        arbitrary_cwd.mkdir()
        self.addCleanup(os.chdir, os.getcwd())
        os.chdir(arbitrary_cwd)

    @staticmethod
    def library(steps, clean=(), check='.installed', name='test-library'):
        return {
            'name': name,
            'check': {'type': 'file', 'path': check},
            'clean': list(clean),
            'install': steps,
        }

    def run_manager(self, operation, *libraries):
        original_cwd = os.getcwd()
        manager.manager(
            operation,
            {'library': list(libraries)},
            project_root=self.project_root,
            config_root=self.config_root,
        )
        self.assertEqual(os.getcwd(), original_cwd)

    def install_library(self, steps, clean=(), check='.installed'):
        self.run_manager('install', self.library(steps, clean=clean, check=check))

    @property
    def state_root(self):
        return self.project_root / 'build' / 'third-party-state'

    def marker(self, name='test-library'):
        return manager.marker_path(self.state_root, name)

    def journal(self, name='test-library'):
        return manager.journal_path(self.state_root, name)


class ManagerDownloadTests(ManagerTestCase):
    def setUp(self):
        super().setUp()
        self.destination = self.destination_root / 'library.whl'

    def install_download(self, response, steps=None):
        if steps is None:
            steps = [{
                'type': 'download',
                'from': 'https://example.invalid/library.whl',
                'to': 'library.whl',
                'sha256': WHEEL_SHA256,
            }]
        with mock.patch.object(manager.requests, 'get', return_value=response) as request:
            self.install_library(steps, check='library.whl')
        request.assert_called_once_with(
            'https://example.invalid/library.whl', stream=True, timeout=(30, 300))

    def test_download_without_content_length_succeeds(self):
        local_source = self.config_root / 'local.whl'
        local_source.write_bytes(b'local wheel')
        raw = io.BytesIO(WHEEL_CONTENT)
        self.install_download(FakeResponse(raw=raw), steps=[
            {
                'type': 'copy',
                'from': 'local.whl',
                'to': 'copied.whl',
            },
            {
                'type': 'download',
                'from': 'https://example.invalid/library.whl',
                'to': 'library.whl',
                'sha256': WHEEL_SHA256,
            },
        ])

        self.assertEqual(self.destination.read_bytes(), WHEEL_CONTENT)
        self.assertEqual((self.destination_root / 'copied.whl').read_bytes(), b'local wheel')
        self.assertTrue(raw.decode_content)

    def test_transient_download_failure_is_retried(self):
        steps = [{
            'type': 'download',
            'from': 'https://example.invalid/library.whl',
            'to': 'library.whl',
            'sha256': WHEEL_SHA256,
        }]
        with mock.patch.object(
                manager.requests, 'get',
                side_effect=[requests.ConnectionError('reset'), FakeResponse(body=WHEEL_CONTENT)]) as request, \
                mock.patch.object(manager.time, 'sleep'):
            self.install_library(steps, check='library.whl')

        self.assertEqual(request.call_count, 2)
        self.assertEqual(self.destination.read_bytes(), WHEEL_CONTENT)

    def test_download_that_breaks_while_the_body_is_read_is_retried(self):
        # The body is read from the urllib3 stream, which reports a dropped
        # connection or a read timeout with its own exceptions.
        class DroppedStream:
            def read(self, size=-1):
                raise urllib3.exceptions.ProtocolError(
                    'Connection broken: IncompleteRead(10 bytes read, 990 more expected)')

        steps = [{
            'type': 'download',
            'from': 'https://example.invalid/library.whl',
            'to': 'library.whl',
            'sha256': WHEEL_SHA256,
        }]
        with mock.patch.object(
                manager.requests, 'get',
                side_effect=[FakeResponse(raw=DroppedStream()),
                             FakeResponse(body=WHEEL_CONTENT)]) as request, \
                mock.patch.object(manager.time, 'sleep'):
            self.install_library(steps, check='library.whl')

        self.assertEqual(request.call_count, 2)
        self.assertEqual(self.destination.read_bytes(), WHEEL_CONTENT)
        self.assertEqual(os.listdir(self.destination_root), ['library.whl'])

    def test_http_error_preserves_existing_library(self):
        self.destination_root.mkdir(parents=True)
        self.destination.write_bytes(b'known good')

        with self.assertRaisesRegex(RuntimeError, '404'):
            self.install_download(FakeResponse(error=RuntimeError('404')))

        self.assertEqual(self.destination.read_bytes(), b'known good')
        self.assertEqual(os.listdir(self.destination_root), ['library.whl'])

    def test_checksum_mismatch_preserves_existing_library(self):
        self.destination_root.mkdir(parents=True)
        self.destination.write_bytes(b'known good')

        with self.assertRaisesRegex(RuntimeError, 'checksum mismatch'):
            self.install_download(FakeResponse(body=b'tampered contents'))

        self.assertEqual(self.destination.read_bytes(), b'known good')
        self.assertEqual(os.listdir(self.destination_root), ['library.whl'])

    def test_download_requires_sha256_digest(self):
        with self.assertRaisesRegex(RuntimeError, 'no sha256 digest'):
            self.install_download(FakeResponse(body=WHEEL_CONTENT), steps=[{
                'type': 'download',
                'from': 'https://example.invalid/library.whl',
                'to': 'library.whl',
            }])

        self.assertFalse(self.destination.exists())
        self.assertEqual(os.listdir(self.destination_root), [])

    def test_interrupted_download_does_not_publish_partial_file(self):
        with self.assertRaisesRegex(OSError, 'connection interrupted'):
            self.install_download(FakeResponse(raw=BrokenStream()), steps=[{
                'type': 'download',
                'from': 'https://example.invalid/library.whl',
                'to': 'library.whl',
                'sha256': WHEEL_SHA256,
            }])

        self.assertFalse(self.destination.exists())
        self.assertEqual(os.listdir(self.destination_root), [])


class ManagerTransactionTests(ManagerTestCase):
    def test_replace_text_without_the_expected_text_fails_without_a_marker(self):
        source = self.config_root / 'payload.txt'
        source.write_text('actual text', encoding='utf-8')
        broken = self.library([
            {'type': 'copy', 'from': 'payload.txt', 'to': '.installed'},
            {'type': 'replaceText', 'file': '.installed',
             'old': 'expected text', 'new': 'replacement'},
        ], clean=['.installed'])

        with self.assertRaisesRegex(RuntimeError, 'not found'):
            self.run_manager('install', broken)

        # The check file exists, but without the versioned marker the library
        # is still reported as not installed and the next run retries it.
        self.assertFalse(self.marker().exists())
        self.assertFalse(manager.is_installed(broken, self.destination_root, self.state_root))
        self.assertEqual(source.read_text(encoding='utf-8'), 'actual text')

        with self.assertRaisesRegex(RuntimeError, 'not found'):
            self.run_manager('install', broken)
        self.assertFalse(self.marker().exists())

        fixed = self.library([
            {'type': 'copy', 'from': 'payload.txt', 'to': '.installed'},
            {'type': 'replaceText', 'file': '.installed',
             'old': 'actual text', 'new': 'replacement'},
        ], clean=['.installed'])
        self.run_manager('install', fixed)

        self.assertEqual(
            (self.destination_root / '.installed').read_text(encoding='utf-8'), 'replacement')
        self.assertTrue(manager.is_installed(fixed, self.destination_root, self.state_root))
        self.assertFalse(self.journal().exists())
        self.assertEqual(source.read_text(encoding='utf-8'), 'actual text')

    def test_replace_text_applies_the_expected_substitution(self):
        source = self.config_root / 'payload.txt'
        source.write_text('yield import(url)', encoding='utf-8')

        self.install_library([
            {'type': 'copy', 'from': 'payload.txt', 'to': '.installed'},
            {'type': 'replaceText', 'file': '.installed',
             'old': 'yield import(url)', 'new': 'yield import(/* @vite-ignore */url)'},
        ])

        self.assertEqual(
            (self.destination_root / '.installed').read_text(encoding='utf-8'),
            'yield import(/* @vite-ignore */url)',
        )


class LibraryManifestTests(unittest.TestCase):
    def test_every_download_has_a_sha256_digest(self):
        manifest_path = Path(__file__).resolve().parents[2] / 'third_party' / 'library.json'
        manifest = json.loads(manifest_path.read_text(encoding='utf-8'))
        downloads = [
            step
            for library in manifest['library']
            for step in library['install']
            if step['type'] == 'download'
        ]
        self.assertGreater(len(downloads), 0)
        for step in downloads:
            self.assertRegex(
                step.get('sha256', ''),
                r'^[0-9a-f]{64}$',
                f'{step["from"]} must declare a SHA-256 digest',
            )


class ManagerExtractTests(ManagerTestCase):
    def setUp(self):
        super().setUp()
        self.destination_root.mkdir(parents=True)
        self.archive_path = self.destination_root / 'payload.tar'
        self.destination = self.destination_root / 'payload'
        self.destination.mkdir()

    def install_archive(self):
        self.install_library([{
            'type': 'extract',
            'from': 'payload.tar',
            'to': 'payload',
        }])

    def test_extract_rejects_sibling_path_with_common_prefix(self):
        with tarfile.open(self.archive_path, 'w') as archive:
            data = b'not allowed'
            member = tarfile.TarInfo('../payload-escape/file.txt')
            member.size = len(data)
            archive.addfile(member, io.BytesIO(data))

        with self.assertRaisesRegex(Exception, 'Path Traversal'):
            self.install_archive()

        self.assertFalse((self.destination_root / 'payload-escape').exists())

    def test_extract_rejects_symlink_escaping_destination(self):
        outside = self.root / 'outside'
        outside.mkdir()
        outside_file = outside / 'file.txt'
        outside_file.write_text('unchanged', encoding='utf-8')
        with tarfile.open(self.archive_path, 'w') as archive:
            link = tarfile.TarInfo('link')
            link.type = tarfile.SYMTYPE
            link.linkname = os.path.relpath(outside, self.destination)
            archive.addfile(link)
            data = b'not allowed'
            member = tarfile.TarInfo('link/file.txt')
            member.size = len(data)
            archive.addfile(member, io.BytesIO(data))

        with self.assertRaisesRegex(Exception, 'Link Traversal'):
            self.install_archive()

        self.assertEqual(outside_file.read_text(encoding='utf-8'), 'unchanged')


def tar_bytes(files):
    """Return an uncompressed tar archive containing the given files."""
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode='w') as archive:
        for name, data in files.items():
            member = tarfile.TarInfo(name)
            member.size = len(data)
            archive.addfile(member, io.BytesIO(data))
    return buffer.getvalue()


def sha256(data):
    return hashlib.sha256(data).hexdigest()


class FakeServer:
    """Serve fixed bodies for URLs and fail the URLs listed in `failing`."""

    def __init__(self, bodies):
        self.bodies = dict(bodies)
        self.failing = set()
        self.requested = []

    def get(self, url, stream, timeout):
        self.requested.append(url)
        if url in self.failing:
            raise requests.ConnectTimeout(f'{url} timed out')
        return FakeResponse(body=self.bodies[url])


class ManagerResumeTests(ManagerTestCase):
    """Resumable installs, versioned markers and configurable retries."""

    CORE_URL = 'https://example.invalid/core-1.tar'
    WHEEL_URLS = [f'https://example.invalid/wheel{index}.whl' for index in range(3)]

    def setUp(self):
        super().setUp()
        self.core = tar_bytes({
            'runtime/runtime.js': b'runtime 1',
            'runtime/stale.txt': b'only in version 1',
        })
        self.wheels = [f'wheel {index}'.encode() for index in range(3)]
        bodies = {self.CORE_URL: self.core}
        bodies.update(zip(self.WHEEL_URLS, self.wheels))
        self.server = FakeServer(bodies)
        sleep = mock.patch.object(manager.time, 'sleep')
        sleep.start()
        self.addCleanup(sleep.stop)

    def runtime_library(self, name='runtime@1', core_url=None, core=None):
        core_url = core_url or self.CORE_URL
        core = core if core is not None else self.core
        archive = PurePosixPath(core_url).name
        steps = [
            {'type': 'download', 'from': core_url, 'to': archive, 'sha256': sha256(core)},
            {'type': 'extract', 'from': archive, 'to': '.'},
            {'type': 'remove', 'path': archive},
        ]
        for url, body in zip(self.WHEEL_URLS, self.wheels):
            steps.append({
                'type': 'download',
                'from': url,
                'to': 'runtime/' + PurePosixPath(url).name,
                'sha256': sha256(body),
            })
        return self.library(
            steps, clean=[archive, 'runtime'], check='runtime/runtime.js', name=name)

    def install(self, *libraries):
        with mock.patch.object(manager.requests, 'get', side_effect=self.server.get):
            self.run_manager('install', *libraries)

    def wheel_path(self, index):
        return self.destination_root / 'runtime' / f'wheel{index}.whl'

    def leftover_temporaries(self):
        return [
            path for path in self.destination_root.rglob('*')
            if path.name.startswith(('.download-', '.extract-'))
        ]

    def fail_last_wheel(self, library):
        self.server.failing.add(self.WHEEL_URLS[-1])
        with self.assertRaises(requests.ConnectTimeout):
            self.install(library)
        self.server.failing.clear()

    def test_last_download_failure_keeps_verified_files_and_no_marker(self):
        library = self.runtime_library()

        self.fail_last_wheel(library)

        self.assertEqual(self.server.requested.count(self.WHEEL_URLS[-1]), 3)
        self.assertEqual(
            (self.destination_root / 'runtime' / 'runtime.js').read_bytes(), b'runtime 1')
        for index in range(2):
            self.assertEqual(self.wheel_path(index).read_bytes(), self.wheels[index])
        self.assertFalse(self.wheel_path(2).exists())
        self.assertFalse((self.destination_root / 'core-1.tar').exists())
        self.assertEqual(self.leftover_temporaries(), [])
        self.assertFalse(self.marker('runtime@1').exists())
        self.assertTrue(self.journal('runtime@1').exists())
        self.assertFalse(
            manager.is_installed(library, self.destination_root, self.state_root))

    def test_second_run_downloads_only_missing_files(self):
        library = self.runtime_library()
        self.fail_last_wheel(library)
        self.server.requested.clear()

        self.install(library)

        self.assertEqual(self.server.requested, [self.WHEEL_URLS[-1]])
        for index in range(3):
            self.assertEqual(self.wheel_path(index).read_bytes(), self.wheels[index])
        self.assertTrue(manager.is_installed(library, self.destination_root, self.state_root))
        self.assertFalse(self.journal('runtime@1').exists())

        self.server.requested.clear()
        self.install(library)
        self.assertEqual(self.server.requested, [])

    def test_resume_discards_a_journal_whose_files_are_gone(self):
        library = self.runtime_library()
        self.fail_last_wheel(library)
        self.wheel_path(0).unlink()
        self.server.requested.clear()

        self.install(library)

        # A journal that no longer matches the disk is not trusted: the core
        # is downloaded and extracted again, and the fresh extraction replaces
        # the whole runtime tree, so every wheel inside it is fetched again.
        self.assertEqual(self.server.requested, [self.CORE_URL] + self.WHEEL_URLS)
        self.assertEqual(self.leftover_temporaries(), [])
        self.assertTrue(manager.is_installed(library, self.destination_root, self.state_root))

    def test_rerun_removes_temporaries_of_a_killed_run(self):
        library = self.runtime_library()
        self.fail_last_wheel(library)
        stale_download = self.destination_root / 'runtime' / '.download-killed'
        stale_download.write_bytes(b'partial')
        stale_extract = self.destination_root / '.extract-killed'
        stale_extract.mkdir()
        unrelated = self.destination_root / 'runtime' / '.keep'
        unrelated.write_bytes(b'keep')

        self.install(library)

        self.assertFalse(stale_download.exists())
        self.assertFalse(stale_extract.exists())
        self.assertTrue(unrelated.exists())

    def test_manifest_version_change_reinstalls(self):
        old_library = self.runtime_library()
        self.install(old_library)
        self.assertTrue((self.destination_root / 'runtime' / 'stale.txt').exists())

        new_core = tar_bytes({'runtime/runtime.js': b'runtime 2'})
        new_url = 'https://example.invalid/core-2.tar'
        self.server.bodies[new_url] = new_core
        new_library = self.runtime_library(name='runtime@2', core_url=new_url, core=new_core)
        self.server.requested.clear()

        self.install(new_library)

        self.assertEqual(
            (self.destination_root / 'runtime' / 'runtime.js').read_bytes(), b'runtime 2')
        self.assertFalse((self.destination_root / 'runtime' / 'stale.txt').exists())
        self.assertEqual(self.server.requested, [new_url] + self.WHEEL_URLS)
        self.assertFalse(self.marker('runtime@1').exists())
        self.assertTrue(manager.is_installed(new_library, self.destination_root, self.state_root))

    def test_changed_wheel_in_an_unchanged_library_name_reinstalls(self):
        def wheel_library(version):
            body = f'wheel {version}'.encode()
            url = f'https://example.invalid/wheel-{version}.whl'
            self.server.bodies[url] = body
            name = f'wheel-{version}.whl'
            return self.library(
                [{'type': 'download', 'from': url, 'to': name, 'sha256': sha256(body)}],
                clean=[name], check=name, name='wheel')

        self.install(wheel_library('1.0'))
        self.install(wheel_library('2.0'))

        self.assertFalse((self.destination_root / 'wheel-1.0.whl').exists())
        self.assertEqual(
            (self.destination_root / 'wheel-2.0.whl').read_bytes(), b'wheel 2.0')

    def test_library_removed_from_the_manifest_is_cleaned(self):
        self.install(self.runtime_library())

        self.install()

        self.assertFalse((self.destination_root / 'runtime').exists())
        self.assertFalse(self.marker('runtime@1').exists())

    def test_files_without_install_state_are_verified_and_reused(self):
        self.destination_root.mkdir(parents=True)
        body = self.wheels[0]
        (self.destination_root / 'wheel0.whl').write_bytes(body)
        library = self.library([{
            'type': 'download', 'from': self.WHEEL_URLS[0], 'to': 'wheel0.whl',
            'sha256': sha256(body)}], clean=['wheel0.whl'], check='wheel0.whl')

        self.install(library)

        self.assertEqual(self.server.requested, [])
        self.assertTrue(manager.is_installed(library, self.destination_root, self.state_root))

    def test_failed_extraction_keeps_the_published_tree(self):
        self.destination_root.mkdir(parents=True)
        published = self.destination_root / 'runtime'
        published.mkdir()
        (published / 'runtime.js').write_bytes(b'previous runtime')
        (self.destination_root / 'core.tar').write_bytes(b'not a tar archive')
        library = self.library([{'type': 'extract', 'from': 'core.tar', 'to': '.'}])

        with self.assertRaises(tarfile.TarError):
            self.run_manager('install', library)

        self.assertEqual((published / 'runtime.js').read_bytes(), b'previous runtime')
        self.assertEqual(self.leftover_temporaries(), [])

    def test_clean_removes_outputs_and_install_state(self):
        library = self.runtime_library()
        self.fail_last_wheel(library)

        self.run_manager('clean', library)

        self.assertFalse((self.destination_root / 'runtime').exists())
        self.assertFalse(self.journal('runtime@1').exists())
        self.assertFalse(self.marker('runtime@1').exists())

    def test_attempts_and_timeouts_follow_the_environment(self):
        library = self.runtime_library()
        environment = {
            'ACRN_DOWNLOAD_ATTEMPTS': '1',
            'ACRN_DOWNLOAD_CONNECT_TIMEOUT': '5',
            'ACRN_DOWNLOAD_READ_TIMEOUT': '7.5',
        }
        self.server.failing.add(self.CORE_URL)
        with mock.patch.dict(os.environ, environment), \
                mock.patch.object(
                    manager.requests, 'get', side_effect=self.server.get) as request, \
                self.assertRaises(requests.ConnectTimeout):
            self.run_manager('install', library)

        request.assert_called_once_with(self.CORE_URL, stream=True, timeout=(5.0, 7.5))

    def test_default_attempts_and_timeouts_are_unchanged(self):
        with mock.patch.dict(os.environ, {}, clear=True):
            self.assertEqual(manager.download_settings(), (3, (30, 300)))

    def test_invalid_environment_settings_are_rejected(self):
        for name, value in [
                ('ACRN_DOWNLOAD_ATTEMPTS', '0'),
                ('ACRN_DOWNLOAD_ATTEMPTS', 'three'),
                ('ACRN_DOWNLOAD_CONNECT_TIMEOUT', '-1'),
                ('ACRN_DOWNLOAD_READ_TIMEOUT', 'inf')]:
            with self.subTest(name=name, value=value), \
                    mock.patch.dict(os.environ, {name: value}), \
                    self.assertRaisesRegex(ValueError, name):
                manager.download_settings()


if __name__ == '__main__':
    unittest.main()

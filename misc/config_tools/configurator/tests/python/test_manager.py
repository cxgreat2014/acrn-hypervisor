import importlib.util
import io
import os
from pathlib import Path
import tarfile
import tempfile
import unittest
from unittest import mock


MANAGER_PATH = Path(__file__).resolve().parents[2] / 'scripts' / 'third_party_manager.py'
SPEC = importlib.util.spec_from_file_location('configurator_third_party_manager', MANAGER_PATH)
manager = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(manager)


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

    def install_library(self, steps):
        library_info = {
            'library': [{
                'name': 'test-library',
                'check': {'type': 'file', 'path': '.installed'},
                'clean': [],
                'install': steps,
            }],
        }
        original_cwd = os.getcwd()
        manager.manager(
            'install',
            library_info,
            project_root=self.project_root,
            config_root=self.config_root,
        )
        self.assertEqual(os.getcwd(), original_cwd)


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
            }]
        with mock.patch.object(manager.requests, 'get', return_value=response) as request:
            self.install_library(steps)
        request.assert_called_once_with(
            'https://example.invalid/library.whl', stream=True, timeout=(10, 30))

    def test_download_without_content_length_succeeds(self):
        local_source = self.config_root / 'local.whl'
        local_source.write_bytes(b'local wheel')
        self.install_download(FakeResponse(body=b'wheel contents'), steps=[
            {
                'type': 'copy',
                'from': 'local.whl',
                'to': 'copied.whl',
            },
            {
                'type': 'download',
                'from': 'https://example.invalid/library.whl',
                'to': 'library.whl',
            },
        ])

        self.assertEqual(self.destination.read_bytes(), b'wheel contents')
        self.assertEqual((self.destination_root / 'copied.whl').read_bytes(), b'local wheel')

    def test_http_error_preserves_existing_library(self):
        self.destination_root.mkdir(parents=True)
        self.destination.write_bytes(b'known good')

        with self.assertRaisesRegex(RuntimeError, '404'):
            self.install_download(FakeResponse(error=RuntimeError('404')))

        self.assertEqual(self.destination.read_bytes(), b'known good')
        self.assertEqual(os.listdir(self.destination_root), ['library.whl'])

    def test_interrupted_download_does_not_publish_partial_file(self):
        with self.assertRaisesRegex(OSError, 'connection interrupted'):
            self.install_download(FakeResponse(raw=BrokenStream()))

        self.assertFalse(self.destination.exists())
        self.assertEqual(os.listdir(self.destination_root), [])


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


if __name__ == '__main__':
    unittest.main()

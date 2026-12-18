#!/usr/bin/env python3
#
# SPDX-License-Identifier: BSD-3-Clause
#
"""Install and clean the Configurator's generated third-party assets.

Install state lives in build/third-party-state/ under the project root rather
than in public/, because Vite copies every file under public/, dotfiles
included, into the bundled frontend.

* ``<library>.installed`` is the versioned install marker. It stores the
  SHA-256 digest of the library's manifest entry and the entry's clean list,
  and it is written only after every install step succeeded and the check file
  exists.
* ``<library>.partial`` is the resume journal of an unfinished install. It
  stores the same entry digest, the indexes of the completed steps and the
  files those steps produced.

A failed install removes only unverified temporary files and leaves the
journal and every verified output in place, so the next run resumes where the
previous one stopped. A marker or journal whose entry digest no longer matches
the manifest (for example after a Pyodide or wheel upgrade) cleans the outputs
it recorded before the library is installed again.
"""
import argparse
import hashlib
import json
import math
import os
import re
import shutil
import tarfile
import tempfile
import time
from pathlib import Path, PurePosixPath

import requests
import urllib3
from tqdm.auto import tqdm


PROJECT_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_CONFIG = PROJECT_ROOT / 'third_party' / 'library.json'
STATE_DIRECTORY = Path('build') / 'third-party-state'
MARKER_SUFFIX = '.installed'
JOURNAL_SUFFIX = '.partial'
DOWNLOAD_PREFIX = '.download-'
EXTRACT_PREFIX = '.extract-'

DEFAULT_DOWNLOAD_ATTEMPTS = 3
DEFAULT_CONNECT_TIMEOUT = 30
DEFAULT_READ_TIMEOUT = 300


def resolve_path(root, path):
    """Resolve a manifest path against an explicit root."""
    path = Path(path)
    return path if path.is_absolute() else Path(root) / path


def sha256_file(path):
    """Return the hexadecimal SHA-256 digest of a file."""
    digest = hashlib.sha256()
    with open(path, 'rb') as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b''):
            digest.update(chunk)
    return digest.hexdigest()


def environment_number(name, default, convert, is_valid, requirement):
    """Read a numeric setting from the environment, or return the default."""
    value = os.environ.get(name)
    if value is None or not value.strip():
        return default
    try:
        number = convert(value.strip())
    except ValueError:
        number = None
    if number is None or not is_valid(number):
        raise ValueError(f'{name} must be {requirement}, got {value!r}')
    return number


def download_settings():
    """Return the attempt count and the (connect, read) timeouts in seconds."""
    attempts = environment_number(
        'ACRN_DOWNLOAD_ATTEMPTS', DEFAULT_DOWNLOAD_ATTEMPTS, int,
        lambda number: number >= 1, 'a positive integer')

    def positive(number):
        return math.isfinite(number) and number > 0

    connect_timeout = environment_number(
        'ACRN_DOWNLOAD_CONNECT_TIMEOUT', DEFAULT_CONNECT_TIMEOUT, float,
        positive, 'a positive number of seconds')
    read_timeout = environment_number(
        'ACRN_DOWNLOAD_READ_TIMEOUT', DEFAULT_READ_TIMEOUT, float,
        positive, 'a positive number of seconds')
    return attempts, (connect_timeout, read_timeout)


def entry_digest(library):
    """Return the SHA-256 digest of a canonical manifest entry."""
    canonical = json.dumps(library, sort_keys=True, separators=(',', ':'))
    return hashlib.sha256(canonical.encode('utf-8')).hexdigest()


def state_name(library_name):
    """Map a library name to a file name stem for its install state."""
    return re.sub(r'[^A-Za-z0-9._-]', '_', library_name)


def marker_path(state_root, library_name):
    return Path(state_root) / (state_name(library_name) + MARKER_SUFFIX)


def journal_path(state_root, library_name):
    return Path(state_root) / (state_name(library_name) + JOURNAL_SUFFIX)


def read_record(path):
    """Return a JSON state record, or None if it is missing or unreadable."""
    try:
        with open(path, encoding='utf-8') as stream:
            record = json.load(stream)
    except (OSError, ValueError):
        return None
    return record if isinstance(record, dict) else None


def write_record(path, record):
    """Atomically write a JSON state record."""
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(
            mode='w', encoding='utf-8', dir=path.parent, prefix='.state-',
            delete=False) as stream:
        temporary_path = stream.name
        json.dump(record, stream, indent=2, sort_keys=True)
        stream.write('\n')
    os.replace(temporary_path, path)


def remove_file(path):
    try:
        os.remove(path)
    except FileNotFoundError:
        pass


def remove_path(path):
    """Remove a file, symbolic link or directory tree if it exists."""
    path = Path(path)
    if path.is_symlink() or path.is_file():
        os.remove(path)
        return True
    if path.is_dir():
        shutil.rmtree(path)
        return True
    return False


def is_within(root, path):
    root = os.path.abspath(root)
    return os.path.commonpath([root, os.path.abspath(path)]) == root


def temporary_directories(library):
    """Return the directories in which a library's steps create temporaries."""
    directories = set()
    for step in library['install']:
        if step['type'] == 'download':
            directories.add(('download', PurePosixPath(step['to']).parent))
        elif step['type'] == 'extract':
            directories.add(('extract', PurePosixPath(step['to'])))
    return sorted(directories)


def remove_stale_temporaries(library, destination_root):
    """Remove temporaries that an interrupted earlier run left behind."""
    for kind, directory in temporary_directories(library):
        directory = resolve_path(destination_root, directory)
        if not directory.is_dir():
            continue
        prefix = DOWNLOAD_PREFIX if kind == 'download' else EXTRACT_PREFIX
        for entry in sorted(directory.iterdir()):
            if entry.name.startswith(prefix) and remove_path(entry):
                print(f'remove: stale temporary {entry}')


def is_installed(library, destination_root, state_root):
    """Return True if the marker matches the manifest entry and the check file exists."""
    check_file = resolve_path(destination_root, library['check']['path'])
    marker = read_record(marker_path(state_root, library['name']))
    return (
        marker is not None
        and marker.get('name') == library['name']
        and marker.get('entry_sha256') == entry_digest(library)
        and check_file.is_file()
    )


def reconcile_state(libraries, destination_root, state_root):
    """Clean the outputs recorded by markers and journals that are out of date.

    A record is out of date when its library was removed from the manifest or
    the library's manifest entry changed, for example after a version upgrade.
    """
    state_root = Path(state_root)
    if not state_root.is_dir():
        return
    current = {state_name(library['name']): library for library in libraries}
    for path in sorted(state_root.iterdir()):
        if path.name.startswith('.state-'):
            # A record write that was interrupted before its rename.
            remove_file(path)
            continue
        if path.suffix not in (MARKER_SUFFIX, JOURNAL_SUFFIX):
            continue
        library = current.get(path.stem)
        record = read_record(path)
        if (record is not None and library is not None
                and record.get('name') == library['name']
                and record.get('entry_sha256') == entry_digest(library)):
            continue

        recorded_clean = record.get('clean') if record is not None else None
        if isinstance(recorded_clean, list) and all(
                isinstance(item, str) for item in recorded_clean):
            clean_paths = recorded_clean
        elif library is not None:
            clean_paths = library['clean']
        else:
            clean_paths = []
        # Recorded paths come from a file outside the manifest; never let
        # them reach outside the third-party directory.
        clean_paths = [
            item for item in clean_paths
            if is_within(destination_root, resolve_path(destination_root, item))
        ]
        label = record.get('name') if record is not None else None
        label = label if isinstance(label, str) else path.stem
        print(f'Outdated install state: {path.name}')
        clean(label, clean_paths, destination_root=destination_root)
        remove_file(path)


def check(library_info, operation, project_root, config_root):
    project_root = Path(project_root)
    destination_root = project_root / 'public' / 'third-party'
    state_root = project_root / STATE_DIRECTORY
    libraries = library_info['library']
    if operation == 'install':
        destination_root.mkdir(parents=True, exist_ok=True)
    if operation in ('install', 'clean'):
        reconcile_state(libraries, destination_root, state_root)

    if operation == 'check':
        print('Check:')
    for library in libraries:
        library_name = library['name']

        check_type = library['check']['type']
        if check_type != 'file':
            continue
        installed = is_installed(library, destination_root, state_root)

        if operation == 'check':
            print(f'{library_name}: {installed}')
        elif operation == 'install' and not installed:
            # Drop the marker first so that an interrupted run never leaves
            # one behind for a library whose files are being replaced.
            remove_file(marker_path(state_root, library_name))
            try:
                install(
                    library,
                    config_root=config_root,
                    destination_root=destination_root,
                    state_root=state_root,
                )
            except Exception:
                print(
                    f'Install: {library_name} failed; verified files were kept '
                    'and the next install resumes from them')
                raise
        elif operation == 'clean':
            state_files = [
                marker_path(state_root, library_name),
                journal_path(state_root, library_name),
            ]
            outputs = [resolve_path(destination_root, library['check']['path'])]
            outputs += [resolve_path(destination_root, item) for item in library['clean']]
            if any(os.path.lexists(item) for item in state_files + outputs):
                remove_stale_temporaries(library, destination_root)
                clean(library_name, library['clean'], destination_root=destination_root)
                for state_file in state_files:
                    remove_file(state_file)


def load_journal(library, destination_root, state_root):
    """Return the resume journal of a library, or a fresh one.

    A journal is reused only if every file it records still exists and every
    recorded download still has its expected digest.
    """
    fresh = {
        'name': library['name'],
        'entry_sha256': entry_digest(library),
        'clean': library['clean'],
        'completed': [],
        'outputs': {},
    }
    record = read_record(journal_path(state_root, library['name']))
    if record is None:
        return fresh
    completed = record.get('completed')
    outputs = record.get('outputs')
    valid = (
        record.get('name') == fresh['name']
        and record.get('entry_sha256') == fresh['entry_sha256']
        and isinstance(completed, list)
        and all(isinstance(index, int) and 0 <= index < len(library['install'])
                for index in completed)
        and isinstance(outputs, dict)
        and all(isinstance(path, str) and (digest is None or isinstance(digest, str))
                for path, digest in outputs.items())
    )
    if valid:
        for path, digest in outputs.items():
            output = resolve_path(destination_root, path)
            if not os.path.lexists(output) or (
                    digest is not None
                    and (not output.is_file() or sha256_file(output) != digest)):
                valid = False
                break
    if not valid:
        print(f'Install: {library["name"]} journal does not match the files on disk; '
              'starting over')
        return fresh
    record['clean'] = library['clean']
    return record


def install(library, config_root, destination_root, state_root):
    library_name = library['name']
    steps = library['install']
    journal_file = journal_path(state_root, library_name)
    journal = load_journal(library, destination_root, state_root)
    completed = set(journal['completed'])

    print(f'Install: {library_name}')
    if completed:
        print(f'Install: resuming {library_name}; {len(completed)} of {len(steps)} '
              'steps were already completed')
    remove_stale_temporaries(library, destination_root)
    write_record(journal_file, journal)

    for index, step in enumerate(steps):
        if index in completed:
            print(f'skip: step {index + 1} ({step["type"]}) already completed')
            continue
        produced, removed = run_step(step, config_root, destination_root)
        outputs = journal['outputs']
        for removed_path in removed:
            removed_path = resolve_path(destination_root, removed_path)
            for path in list(outputs):
                if is_within(removed_path, resolve_path(destination_root, path)):
                    del outputs[path]
        outputs.update(produced)
        completed.add(index)
        journal['completed'] = sorted(completed)
        write_record(journal_file, journal)

    check_file = resolve_path(destination_root, library['check']['path'])
    if not check_file.is_file():
        raise RuntimeError(
            f'Install: {library_name} did not produce its check file {check_file}')
    write_record(marker_path(state_root, library_name), {
        'name': library_name,
        'entry_sha256': journal['entry_sha256'],
        'clean': library['clean'],
    })
    remove_file(journal_file)
    print(f'Install: {library_name} success')


def run_step(step, config_root, destination_root):
    """Run one install step.

    Return the produced paths, as a mapping from manifest path to SHA-256
    digest (None if the content is not pinned), and the removed paths.
    """
    step_type = step['type']
    if step_type == 'copy':
        copy_from = resolve_path(config_root, step['from'])
        copy_to = resolve_path(destination_root, step['to'])
        shutil.copyfile(copy_from, copy_to)
        print(f'copy: {copy_to} success')
        return {step['to']: None}, []
    if step_type == 'download':
        download_from = step['from']
        download_to = resolve_path(destination_root, step['to'])
        expected_sha256 = step.get('sha256')
        if not expected_sha256:
            raise RuntimeError(f'download: {download_from} has no sha256 digest')
        expected_sha256 = expected_sha256.lower()
        if download_to.is_file() and sha256_file(download_to) == expected_sha256:
            print(f'download: {download_to} already present and verified; skipping')
        else:
            download(download_from, download_to, expected_sha256)
            print(f'download: {download_to} success')
        return {step['to']: expected_sha256}, []
    if step_type == 'extract':
        return extract(step, destination_root), []
    if step_type == 'remove':
        removed = resolve_path(destination_root, step['path'])
        if remove_path(removed):
            print(f'remove: {removed} success')
        else:
            print(f'remove: {removed} already absent')
        return {}, [step['path']]
    if step_type == 'replaceText':
        filename = resolve_path(destination_root, step['file'])
        with open(filename, encoding='utf-8') as source:
            file_content = source.read()
        replace_old = step['old']
        replace_new = step['new']
        if replace_old not in file_content:
            raise RuntimeError(
                f'replaceText: {replace_old!r} not found in {filename}')
        file_content = file_content.replace(replace_old, replace_new)
        with open(filename, 'w', encoding='utf-8') as destination:
            destination.write(file_content)
        print(f'replaceText: {filename} success')
        return {step['file']: None}, []
    print(step)
    raise ValueError


def download(download_from, download_to, expected_sha256):
    """Download a file and publish it only after its digest was verified."""
    attempts, timeout = download_settings()
    destination_dir = os.path.dirname(os.path.abspath(download_to))
    os.makedirs(destination_dir, exist_ok=True)
    for attempt in range(attempts):
        temporary_path = None
        try:
            with requests.get(download_from, stream=True, timeout=timeout) as r:
                r.raise_for_status()
                # Decode transport encoding before writing, otherwise a
                # gzip-encoded response is stored as compressed bytes.
                r.raw.decode_content = True
                content_length = r.headers.get('Content-Length')
                total_length = int(content_length) if content_length is not None else None
                with tempfile.NamedTemporaryFile(
                        mode='wb', dir=destination_dir, prefix=DOWNLOAD_PREFIX,
                        delete=False) as output:
                    temporary_path = output.name
                    with tqdm.wrapattr(r.raw, 'read', total=total_length, desc='') as raw:
                        shutil.copyfileobj(raw, output)
            actual_sha256 = sha256_file(temporary_path)
            if actual_sha256 != expected_sha256:
                raise RuntimeError(
                    f'download: {download_from} checksum mismatch: '
                    f'expected {expected_sha256}, got {actual_sha256}')
            os.replace(temporary_path, download_to)
            return
        # The body is read from the urllib3 stream, which reports a dropped
        # connection or a read timeout with its own exceptions.
        except (requests.RequestException, urllib3.exceptions.HTTPError, OSError):
            if temporary_path is not None and os.path.isfile(temporary_path):
                os.remove(temporary_path)
            if attempt + 1 == attempts:
                raise
            print(
                f'download: {download_from} failed (attempt {attempt + 1}/{attempts}); '
                'retrying')
            time.sleep(2 ** attempt)
        except BaseException:
            if temporary_path is not None and os.path.isfile(temporary_path):
                os.remove(temporary_path)
            raise


def safe_extract(tar, path):
    """Extract an archive after rejecting members that escape the path."""
    for member in tar.getmembers():
        member_path = os.path.join(path, member.name)
        if not is_within(path, member_path):
            raise Exception('Attempted Path Traversal in Tar File')
        if member.issym() or member.islnk():
            link_base = os.path.dirname(member_path) if member.issym() else path
            link_path = os.path.join(link_base, member.linkname)
            if not is_within(path, link_path):
                raise Exception('Attempted Link Traversal in Tar File')

    extract_options = {}
    if hasattr(tarfile, 'data_filter'):
        # Reject device nodes, absolute paths, and links that escape the
        # extraction root in addition to the checks above.
        extract_options['filter'] = 'data'
    tar.extractall(path, **extract_options)


def extract(step, destination_root):
    """Extract an archive into a temporary directory, then move it into place.

    Every top-level entry of the archive replaces the entry of the same name
    in the target directory, so an interrupted extraction never leaves a
    half-written tree at the published path.
    """
    tar_file = resolve_path(destination_root, step['from'])
    tar_mode = str(tar_file).split('.')[-1]
    assert tar_mode in ['gz', 'bz2', 'xz', 'tar']
    extract_to = resolve_path(destination_root, step['to'])
    print(f'extract: {tar_file}')
    extract_to.mkdir(parents=True, exist_ok=True)
    temporary_dir = Path(tempfile.mkdtemp(prefix=EXTRACT_PREFIX, dir=extract_to))
    try:
        with tarfile.open(tar_file, 'r') as tar:
            safe_extract(tar, str(temporary_dir))
        entries = sorted(entry.name for entry in temporary_dir.iterdir())
        for entry in entries:
            target = extract_to / entry
            remove_path(target)
            os.replace(temporary_dir / entry, target)
    finally:
        shutil.rmtree(temporary_dir, ignore_errors=True)
    print(f'extract: {tar_file} success')
    return {str(PurePosixPath(step['to']) / entry): None for entry in entries}


def clean(library_name, library_clean, destination_root):
    print(f'Clean: {library_name}')
    for clean_path in library_clean:
        clean_path = resolve_path(destination_root, clean_path)
        if not remove_path(clean_path):
            continue
        print(f'remove: {clean_path} success')
    print(f'Clean: {library_name} success')


def manager(operation, library_info, project_root, config_root):
    if operation in ['check', 'install', 'clean']:
        check(
            library_info,
            operation,
            project_root=Path(project_root).resolve(),
            config_root=Path(config_root).resolve(),
        )


def main():
    parser = argparse.ArgumentParser(
        description='ACRN Configurator third part library manager.',
        epilog=(
            'Downloads honor ACRN_DOWNLOAD_ATTEMPTS (default '
            f'{DEFAULT_DOWNLOAD_ATTEMPTS}), ACRN_DOWNLOAD_CONNECT_TIMEOUT (default '
            f'{DEFAULT_CONNECT_TIMEOUT} seconds) and ACRN_DOWNLOAD_READ_TIMEOUT '
            f'(default {DEFAULT_READ_TIMEOUT} seconds).'),
    )
    parser.add_argument('operation', choices=['check', 'install', 'clean'])
    parser.add_argument('-c', '--config', dest='config', default=DEFAULT_CONFIG)
    parser.add_argument('--project-root', dest='project_root', default=PROJECT_ROOT)

    args = parser.parse_args()
    config_path = Path(args.config).resolve()
    with open(config_path, encoding='utf-8') as config_file:
        library_info = json.load(config_file)

    manager(
        args.operation,
        library_info,
        project_root=args.project_root,
        config_root=config_path.parent,
    )


if __name__ == '__main__':
    main()

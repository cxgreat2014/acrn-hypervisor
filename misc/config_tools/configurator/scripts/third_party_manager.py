#!/usr/bin/env python3
"""Install and clean the Configurator's generated third-party assets."""
import argparse
import hashlib
import json
import os
import shutil
import tarfile
import tempfile
import time
from pathlib import Path

import requests
from tqdm.auto import tqdm


PROJECT_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_CONFIG = PROJECT_ROOT / 'third_party' / 'library.json'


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


def check(library_info, operation, project_root, config_root):
    destination_root = Path(project_root) / 'public' / 'third-party'
    if operation == 'install':
        destination_root.mkdir(parents=True, exist_ok=True)

    if operation == 'check':
        print('Check:')
    for library in library_info['library']:
        library_name = library['name']

        check_type = library['check']['type']
        if check_type == 'file':
            check_file = resolve_path(destination_root, library['check']['path'])
            check_result = os.path.isfile(check_file)

            if operation == 'check':
                print(f'{library_name}: {check_result}')
            elif operation == 'install' and not check_result:
                try:
                    install(
                        library_name,
                        library['install'],
                        config_root=config_root,
                        destination_root=destination_root,
                    )
                except Exception:
                    # A partial install must not leave behind the sentinel that
                    # makes the next run believe the library is complete.
                    clean(library_name, library['clean'], destination_root=destination_root)
                    raise
            elif operation == 'clean' and check_result:
                clean(library_name, library['clean'], destination_root=destination_root)


def install(library_name, library_install, config_root, destination_root):
    print(f'Install: {library_name}')
    for step in library_install:
        step_type = step['type']
        if step_type == 'copy':
            copy_from = resolve_path(config_root, step['from'])
            copy_to = resolve_path(destination_root, step['to'])
            shutil.copyfile(copy_from, copy_to)
            print(f'copy: {copy_to} success')
        elif step_type == 'download':
            download_from = step['from']
            download_to = resolve_path(destination_root, step['to'])
            expected_sha256 = step.get('sha256')
            if not expected_sha256:
                raise RuntimeError(f'download: {download_from} has no sha256 digest')

            attempts = 3
            for attempt in range(attempts):
                temporary_path = None
                try:
                    with requests.get(
                            download_from, stream=True, timeout=(30, 300)) as r:
                        r.raise_for_status()
                        # Decode transport encoding before writing, otherwise a
                        # gzip-encoded response is stored as compressed bytes.
                        r.raw.decode_content = True
                        content_length = r.headers.get('Content-Length')
                        total_length = int(content_length) if content_length is not None else None
                        destination_dir = os.path.dirname(os.path.abspath(download_to))
                        with tempfile.NamedTemporaryFile(
                                mode='wb', dir=destination_dir, prefix='.download-', delete=False) as output:
                            temporary_path = output.name
                            with tqdm.wrapattr(r.raw, 'read', total=total_length, desc='') as raw:
                                shutil.copyfileobj(raw, output)
                    actual_sha256 = sha256_file(temporary_path)
                    if actual_sha256 != expected_sha256.lower():
                        raise RuntimeError(
                            f'download: {download_from} checksum mismatch: '
                            f'expected {expected_sha256}, got {actual_sha256}')
                    os.replace(temporary_path, download_to)
                    break
                except (requests.RequestException, OSError):
                    if temporary_path is not None and os.path.isfile(temporary_path):
                        os.remove(temporary_path)
                    if attempt + 1 == attempts:
                        raise
                    print(
                        f'download: {download_from} failed (attempt {attempt + 1}/{attempts}); '
                        'retrying')
                    time.sleep(2 ** attempt)
                except Exception:
                    if temporary_path is not None and os.path.isfile(temporary_path):
                        os.remove(temporary_path)
                    raise
            print(f'download: {download_to} success')
        elif step_type == 'extract':
            tar_file = resolve_path(destination_root, step['from'])
            tar_mode = str(tar_file).split('.')[-1]
            assert tar_mode in ['gz', 'bz2', 'xz', 'tar']
            print(f'extract: {tar_file}')
            with tarfile.open(tar_file, 'r') as tar:
                def is_within_directory(directory, target):
                    abs_directory = os.path.abspath(directory)
                    abs_target = os.path.abspath(target)

                    prefix = os.path.commonpath([abs_directory, abs_target])

                    return prefix == abs_directory

                def safe_extract(tar, path='.', members=None, *, numeric_owner=False):
                    for member in tar.getmembers():
                        member_path = os.path.join(path, member.name)
                        if not is_within_directory(path, member_path):
                            raise Exception('Attempted Path Traversal in Tar File')
                        if member.issym() or member.islnk():
                            link_base = os.path.dirname(member_path) if member.issym() else path
                            link_path = os.path.join(link_base, member.linkname)
                            if not is_within_directory(path, link_path):
                                raise Exception('Attempted Link Traversal in Tar File')

                    extract_options = {'numeric_owner': numeric_owner}
                    if hasattr(tarfile, 'data_filter'):
                        # Reject device nodes, absolute paths, and links that
                        # escape the extraction root in addition to the checks
                        # above.
                        extract_options['filter'] = 'data'
                    tar.extractall(
                        path, members, **extract_options)

                safe_extract(
                    tar,
                    path=resolve_path(destination_root, step['to']),
                    members=tar,
                )
            print(f'extract: {tar_file} success')
        elif step_type == 'remove':
            remove_path = resolve_path(destination_root, step['path'])
            if os.path.isfile(remove_path):
                os.remove(remove_path)
            else:
                shutil.rmtree(remove_path)
            print(f'remove: {remove_path} success')
        elif step_type == 'replaceText':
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
        else:
            print(step)
            raise ValueError
    print(f'Install: {library_name} success')


def clean(library_name, library_clean, destination_root):
    print(f'Clean: {library_name}')
    for clean_path in library_clean:
        clean_path = resolve_path(destination_root, clean_path)
        if os.path.isfile(clean_path):
            os.remove(clean_path)
        elif os.path.isdir(clean_path):
            shutil.rmtree(clean_path)
        else:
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
        description='ACRN Configurator third part library manager.'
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

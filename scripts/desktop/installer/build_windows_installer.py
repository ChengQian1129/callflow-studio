"""Compile the per-user Windows installer from a verified Studio package."""
import argparse
import hashlib
import json
from pathlib import Path, PureWindowsPath
import re
import shutil
import subprocess
from tempfile import TemporaryDirectory
from zipfile import ZIP_DEFLATED, ZipFile


SCRIPT = Path(__file__).with_name('CallflowStudio.nsi')
REQUIRED = {
    'Callflow Studio.exe', 'LICENSE.Callflow-Studio.txt', 'LICENSE',
    'LICENSES.chromium.html', 'resources/app/main.cjs', 'studio/start.py',
    'studio/python/python.exe', 'studio/decoder/tshark.exe',
}


def valid_version(value):
    parts = value.split('.')
    return len(parts) == 3 and all(re.fullmatch('[0-9]{1,5}', part) and int(part) <= 65535 for part in parts)


def sha256(path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def nsis_quote(value):
    text = str(value)
    if any(character in text for character in '"\r\n\0'):
        raise ValueError(f'Unsupported character in installer path: {text!r}')
    return '"' + text.replace('$', '$$') + '"'


def install_path(relative):
    return '"$INSTDIR\\' + str(PureWindowsPath(relative)).replace('$', '$$') + '"'


def payload_entries(root):
    manifest_path = root / 'manifest.json'
    manifest = json.loads(manifest_path.read_bytes())
    expected = manifest['files']
    if manifest.get('electron') is None or not REQUIRED <= expected.keys():
        raise ValueError('Use a complete Windows Electron payload with its original manifest.')
    files = {'manifest.json': manifest_path}
    total_bytes = manifest_path.stat().st_size
    seen = {'manifest.json', 'uninstall callflow studio.exe'}
    for relative, expected_digest in expected.items():
        parts = relative.split('/')
        if any(not part or part in ('.', '..') or part.endswith((' ', '.'))
               or re.search(r'[<>:"\\|?*\x00-\x1f]', part) for part in parts):
            raise ValueError(f'Invalid Windows payload path: {relative!r}')
        if relative.casefold() in seen:
            raise ValueError(f'Duplicate Windows payload path: {relative!r}')
        seen.add(relative.casefold())
        source = root.joinpath(*parts)
        if not source.is_file() or source.is_symlink() or not source.resolve().is_relative_to(root):
            raise ValueError(f'Missing regular file in payload: {relative}')
        if sha256(source) != expected_digest:
            raise ValueError(f'Payload file differs from manifest: {relative}')
        files[relative] = source
        total_bytes += source.stat().st_size
    unexpected = []
    for path in root.rglob('*'):
        if not path.is_file() or path.relative_to(root).as_posix() in files:
            continue
        # Python may have cached bytecode after a local smoke test.
        if (path.is_relative_to(root / 'studio' / 'python')
                and path.parent.name == '__pycache__' and path.suffix == '.pyc'):
            continue
        unexpected.append(path.relative_to(root).as_posix())
    if unexpected:
        raise ValueError(f'Unlisted payload files: {sorted(unexpected)[:5]}')
    return files, total_bytes


def write_include(path, output, files, total_bytes, version):
    longest_relative_name = max(len(str(PureWindowsPath(relative)).encode('utf-16-le')) // 2
                                for relative in (*files, 'Uninstall Callflow Studio.exe'))
    lines = [
        f'!define INSTALLER_OUTPUT {nsis_quote(output)}',
        f'!define STUDIO_PROJECT_LICENSE {nsis_quote(files["LICENSE.Callflow-Studio.txt"])}',
        f'!define PRODUCT_VERSION "{version}"',
        f'!define INSTALL_DIRECTORY_LIMIT {259 - longest_relative_name - 1}',
        f'!define PAYLOAD_SIZE_KIB {(total_bytes + 1023) // 1024}',
        f'!define PAYLOAD_SIZE_BYTES {total_bytes}',
        f'!define PAYLOAD_SIZE_MIB {(total_bytes + 1024**2 - 1) // 1024**2}',
    ]
    directories = set()
    for relative in files:
        directories.update(str(directory) for directory in PureWindowsPath(relative).parents
                           if str(directory) != '.')
    lines.append('!macro RemovePayloadFiles')
    for relative in sorted(files):
        location = install_path(relative)
        lines += [f'IfFileExists {location} 0 +2', f'Delete {location}']
    lines += ['!macroend', '!macro RemoveEmptyPayloadFolders']
    for directory in sorted(directories, key=lambda name: (-name.count('\\'), name)):
        lines.append('RMDir ' + install_path(directory))
    lines.append('!macroend')
    path.write_text('\n'.join(lines) + '\n', encoding='utf-8-sig')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for setting in ('makensis', 'payload', 'output'):
        parser.add_argument('--' + setting, type=lambda value: Path(value).resolve(), required=True)
    parser.add_argument('--version', required=True, help='Installer version in major.minor.patch format')
    args = parser.parse_args()
    if not valid_version(args.version):
        parser.error('Version must be three 16-bit integer components.')
    if (args.output.suffix.lower() != '.exe' or args.output.exists()
            or not args.output.parent.is_dir() or args.output.is_relative_to(args.payload)):
        parser.error('Specify a new .exe in an existing directory outside the payload.')
    if not args.makensis.is_file():
        parser.error('Specify the path to the NSIS makensis executable.')
    checksum = args.output.with_suffix('.exe.sha256')
    if checksum.exists():
        parser.error('The output checksum file already exists.')

    try:
        files, total_bytes = payload_entries(args.payload)
        with (TemporaryDirectory(prefix='studio-nsis-') as temporary,
              TemporaryDirectory(prefix='studio-setup-', dir=args.output.parent) as pending):
            workspace = Path(temporary)
            candidate = Path(pending) / args.output.name
            stub = workspace / 'CallflowStudio-installer.exe'
            shutil.copyfile(SCRIPT, workspace / SCRIPT.name)
            write_include(workspace / 'payload.nsh', stub, files, total_bytes, args.version)
            subprocess.run([str(args.makensis), '/V2', '/INPUTCHARSET', 'UTF8', SCRIPT.name],
                           cwd=workspace, check=True)
            # Windows tar supports a ZIP after an executable prefix. Appending its
            # records avoids NSIS mapping the whole desktop payload while building.
            with candidate.open('xb') as setup:
                setup.write(stub.read_bytes())
            with ZipFile(candidate, 'a', compression=ZIP_DEFLATED, compresslevel=3) as bundle:
                for relative, source in sorted(files.items()):
                    bundle.write(source, relative)
            pending_checksum = candidate.with_suffix('.exe.sha256')
            pending_checksum.write_text(f'{sha256(candidate)}  {args.output.name}\n', encoding='ascii')
            candidate.rename(args.output)
            pending_checksum.rename(checksum)
    except (OSError, KeyError, ValueError, subprocess.CalledProcessError) as error:
        parser.exit(1, f'{error}\n')
    print(f'{args.output} ({len(files)} verified payload files)')
    print(checksum.read_text(encoding='ascii').strip())


if __name__ == '__main__':
    main()

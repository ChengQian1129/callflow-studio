"""Exercise the real Windows installer with a small generated payload on CI."""

import argparse
import json
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import time
import winreg

from build_windows_installer import REQUIRED, sha256


ARP_KEY = r'Software\Microsoft\Windows\CurrentVersion\Uninstall\CallflowStudio'
USER_DATA = Path(os.environ['LOCALAPPDATA']) / 'CallflowStudio'
START_SHORTCUT = (Path(os.environ['APPDATA']) / 'Microsoft/Windows/Start Menu/Programs'
                  / 'Callflow Studio/Callflow Studio.lnk')


def registration():
    try:
        key = winreg.OpenKey(winreg.HKEY_CURRENT_USER, ARP_KEY)
    except FileNotFoundError:
        return None
    with key:
        return winreg.QueryValueEx(key, 'InstallLocation')[0]


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def smoke(makensis, root):
    payload = root / 'fixture'
    install_dir = root / 'Studio Install'
    setup = root / 'Studio Setup.exe'
    extra = 'studio/frontend/résumé.txt'
    files = {}
    for relative in sorted(REQUIRED | {extra}):
        path = payload / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(f'Installer smoke fixture for {relative}\n', encoding='utf-8')
        files[relative] = sha256(path)
    manifest = payload / 'manifest.json'
    manifest.write_text(json.dumps({'electron': 'fixture', 'files': files}), encoding='utf-8')
    files['manifest.json'] = sha256(manifest)

    builder = Path(__file__).with_name('build_windows_installer.py')
    subprocess.run(
        [sys.executable, '-B', str(builder), '--makensis', makensis, '--payload', str(payload),
         '--output', str(setup), '--version', '0.0.1'],
        check=True, timeout=90,
    )
    checksum = setup.with_suffix('.exe.sha256').read_text(encoding='ascii').split()[0]
    require(checksum == sha256(setup), 'Setup checksum differs from the generated checksum.')

    USER_DATA.mkdir()
    sentinel = USER_DATA / 'keep-project.txt'
    sentinel.write_text('Project data must survive uninstall.', encoding='utf-8')
    try:
        # NSIS expects /D last, with no quotes around its value in the raw command line.
        subprocess.run(f'"{setup}" /S /D={install_dir}', check=True, timeout=90)
        require(registration() == str(install_dir), 'Setup registered a different install path.')
        require(START_SHORTCUT.is_file(), 'Start Menu shortcut was not created.')
        for relative, expected in files.items():
            require(sha256(install_dir / relative) == expected, f'Installed file differs: {relative}')
        print(f'Installed and verified {len(files)} fixture files and the Start Menu shortcut.', flush=True)

        uninstall = install_dir / 'Uninstall Callflow Studio.exe'
        subprocess.run([str(uninstall), '/S'], check=True, timeout=90)
        deadline = time.monotonic() + 40
        while install_dir.exists() and time.monotonic() < deadline:
            time.sleep(0.25)
        require(not install_dir.exists(), 'Uninstall left the program directory.')
        require(registration() is None, 'Uninstall left the Windows registration.')
        require(not START_SHORTCUT.exists(), 'Uninstall left the Start Menu shortcut.')
        require(sentinel.read_text(encoding='utf-8') == 'Project data must survive uninstall.',
                'Uninstall changed user data.')
        print('Uninstalled the fixture and verified that user data survived.', flush=True)
    finally:
        sentinel.unlink(missing_ok=True)
        USER_DATA.rmdir()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--makensis', required=True)
    args = parser.parse_args()
    require(os.environ.get('GITHUB_ACTIONS') == 'true' and registration() is None
            and not USER_DATA.exists() and not START_SHORTCUT.exists(),
            'Use a clean Windows CI profile.')
    with TemporaryDirectory(prefix='studio-setup-check-') as workspace:
        smoke(str(Path(args.makensis).resolve()), Path(workspace))


if __name__ == '__main__':
    main()

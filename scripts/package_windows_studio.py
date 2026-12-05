"""Assemble a standalone Windows x64 Studio from explicit runtime inputs."""
import argparse
import ast
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import sys
from zipfile import ZIP_DEFLATED, ZipFile

from check_content_distribution import audit
from desktop.installer.build_windows_installer import valid_version

ROOT = Path(__file__).resolve().parents[1]
ELECTRON_VERSION = '45.6.1'
ELECTRON_WIN_X64_SHA256 = 'e7677a96d51a3c6f4eb6b3d9fc68600f50720e31b9d9ce2f5afab1bbe091348d'


class StudioExport(ast.NodeTransformer):
    """Exclude development model runners and their routes from the Studio export."""

    def visit_Expr(self, node):
        call = node.value
        if isinstance(call, ast.Call) and ast.unparse(call) == 'app.register_blueprint(aat_cases_bp)':
            return None
        if isinstance(call, ast.Call) and isinstance(call.func, ast.Name) and call.func.id == 'ensure_preflight_worker':
            # Portable capture AI contacts its provider only on explicit requests.
            return None
        return self.generic_visit(node)

    def visit_FunctionDef(self, node):
        if 'codex' in node.name.lower() or node.name in {
            'generate_ai_ie_truth', 'aat_reproduced', 'aat_reproduced_detail',
        }:
            return None
        if node.name == '_shared_candidate_source_pcap':
            # This resolver reads original lab recordings and their source bindings.
            node.body = [ast.Return(ast.Constant(None))]
            return node
        if node.name == '_ai_chat_provider':
            node.body = [ast.Return(ast.Constant('upstream'))]
            return node
        return self.generic_visit(node)

    def visit_ImportFrom(self, node):
        if node.module in {'utils.captured_ie_truth_candidate', 'blueprints.aat_cases'}:
            return None
        return node

    def visit_Assign(self, node):
        if any(isinstance(target, ast.Subscript) and isinstance(target.slice, ast.Constant)
               and target.slice.value == 'CAPTURE_DESCRIPTION_CODEX' for target in node.targets):
            return None
        if any(isinstance(target, ast.Name) and target.id == 'use_codex' for target in node.targets):
            return None
        return self.generic_visit(node)

    def visit_Call(self, node):
        if ast.unparse(node) == "current_app.config.get('CAPTURE_DESCRIPTION_CODEX')":
            return ast.Constant(False)
        return self.generic_visit(node)

    def visit_If(self, node):
        test = ast.unparse(node.test)
        if (test == 'use_codex' or test.startswith('use_codex and ')
                or test == "current_app.config.get('CAPTURE_DESCRIPTION_CODEX')"
                or test == "_ai_chat_provider() == 'codex'"):
            return [self.visit(statement) for statement in node.orelse]
        return self.generic_visit(node)

    def visit_BoolOp(self, node):
        if isinstance(node.op, ast.Or):
            node.values = [value for value in node.values
                           if ast.unparse(value) != "current_app.config.get('CAPTURE_DESCRIPTION_CODEX')"]
            if len(node.values) == 1:
                return self.visit(node.values[0])
        return self.generic_visit(node)


def source_modules():
    pipeline = ROOT / 'specs' / 'truth_pipeline'
    pending = [ROOT / 'server.py']
    sources = {}
    projected = {'server.py', 'blueprints/ai_chat.py', 'utils/capture_description_focus.py',
                 'blueprints/procedures.py', 'utils/content_access.py'}
    while pending:
        file = pending.pop()
        if file in sources:
            continue
        source = file.read_text(encoding='utf-8-sig')
        tree = ast.parse(source, filename=str(file))
        if file.relative_to(ROOT).as_posix() in projected:
            tree = StudioExport().visit(tree)
            ast.fix_missing_locations(tree)
            source = ast.unparse(tree) + '\n'
            compile(source, str(file), 'exec')
        sources[file] = source
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                names = [item.name for item in node.names]
            elif isinstance(node, ast.ImportFrom):
                parts = list(file.relative_to(ROOT).parent.parts) if node.level else []
                if node.level > 1:
                    parts = parts[:1 - node.level]
                prefix = '.'.join(parts + ([node.module] if node.module else []))
                names = [prefix, *['.'.join(filter(None, (prefix, item.name))) for item in node.names]]
            else:
                continue
            for name in filter(None, names):
                for root in (ROOT, pipeline):
                    base = root.joinpath(*name.split('.'))
                    for candidate in (base.with_suffix('.py'), base / '__init__.py'):
                        if candidate.is_file():
                            pending.append(candidate)
                    pending.extend(parent / '__init__.py' for parent in base.parents
                                   if parent.is_relative_to(ROOT) and parent != ROOT
                                   and (parent / '__init__.py').is_file())
    forbidden = {'agent_provider.py', 'ai_codex_agent.py', 'codex_semantic_candidate.py',
                 'captured_ie_truth_candidate.py'}
    if any(file.name in forbidden for file in sources):
        raise ValueError('The portable Studio dependency graph includes a development model runner.')
    restricted = {'aat_cases.py', 'aat_reproduced_gui.py', 'build_aat_suci_b_nonzero_pdu_study.py'}
    if any(file.name in restricted for file in sources):
        raise ValueError('The portable Studio dependency graph includes a protected source Case reader.')
    return sources


def copy(source, target):
    target.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(source, target)


def hash_file(path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


PROCEDURE_CATALOGS = {
    '5gc_procedures.json': None,
    'lt_topologies_complete.json': 'services',
    'sut_topologies.json': 'topologies',
}


def procedure_catalogs(directory):
    files = []
    for name, key in PROCEDURE_CATALOGS.items():
        path = directory / name
        content = json.loads(path.read_bytes())
        entries = content.get(key) if key and isinstance(content, dict) else content
        if not isinstance(entries, list) or not entries or not all(isinstance(row, dict) for row in entries):
            raise ValueError(f'{path} must contain a nonempty list of catalog entries')
        files.append(path)
    return files


def copy_studio_application(frontend, out, distribution, reviews=(), *,
                            catalog=ROOT / 'messages.jsonl', procedure_data=()):
    modules = source_modules()
    backend = modules[ROOT / 'utils/capture_description_focus.py']
    if 'CAPTURE_DESCRIPTION_VERIFIED_ONLY' not in backend or 'harness.restore_notes' not in backend:
        raise ValueError('The maintained verified capture-description harness is required')
    out.mkdir(parents=True)
    for file, source in modules.items():
        target = out / 'app' / file.relative_to(ROOT)
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(source, encoding='utf-8', newline='\n')
    copy(ROOT / 'ueransim_rls.lua', out / 'app' / 'ueransim_rls.lua')
    if catalog is not None:
        copy(catalog, out / 'app' / 'messages.jsonl')
    for source in procedure_data:
        copy(source, out / 'app' / 'specs' / 'procedures' / source.name)
    for review in reviews:
        copy(review, out / 'app' / review.relative_to(ROOT))
    for row in distribution['publicFiles']:
        copy(frontend / row['file'], out / 'app' / 'dist' / row['file'])
    copy(ROOT / 'scripts/portable_windows_start.py', out / 'start.py')


def copy_studio_packages(packages, out):
    runtime_packages = out / 'packages'
    shutil.copytree(packages, runtime_packages, ignore=shutil.ignore_patterns(
        '__pycache__', 'bin', 'Scripts', 'scapy', 'scapy-*.dist-info'))
    flask_cors_metadata = runtime_packages / 'flask_cors-6.0.5.dist-info'
    if flask_cors_metadata.is_dir():
        # The wheel omits the license present in this version's source archive.
        copy(ROOT / 'docs/third-party/Flask-Cors-6.0.5-LICENSE.txt', flask_cors_metadata / 'LICENSE')


def write_studio_manifest(out, frontend, install_report, **runtime):
    installs = json.loads(install_report.read_bytes())['install']
    manifest = {
        **runtime,
        'requirements_sha256': hash_file(ROOT / 'requirements.txt'),
        'frontend_index_sha256': hash_file(frontend / 'index.html'),
        'dependency_wheels': [
            {'name': row['metadata']['name'], 'version': row['metadata']['version'],
             'hashes': row['download_info']['archive_info'].get('hashes', {})}
            for row in installs if row['metadata']['name'].lower() != 'scapy'],
        'files': {path.relative_to(out).as_posix(): hash_file(path)
                  for path in sorted(out.rglob('*')) if path.is_file()},
    }
    (out / 'manifest.json').write_text(json.dumps(manifest, indent=2) + '\n', encoding='utf-8')


def install_electron(archive, out):
    with ZipFile(archive) as bundle:
        bundle.extractall(out)
    (out / 'electron.exe').rename(out / 'Callflow Studio.exe')
    for name in (
        'main.cjs', 'preload.cjs', 'package.json', 'workspace.cjs',
        'ai-settings.cjs', 'ai-settings-preload.cjs', 'ai-settings.html',
        'ai-settings.css', 'ai-settings-page.js',
    ):
        copy(ROOT / 'scripts' / 'desktop' / name, out / 'resources' / 'app' / name)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ('frontend', 'python-home', 'packages', 'install-report', 'decoder', 'out'):
        parser.add_argument('--' + name, type=lambda value: Path(value).resolve(), required=True)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument('--electron-zip', type=Path,
                      help=f'Official Electron {ELECTRON_VERSION} Windows x64 release ZIP')
    mode.add_argument('--browser-only', action='store_true', help='Build the browser-based QA package')
    catalog = parser.add_mutually_exclusive_group()
    catalog.add_argument('--message-catalog', type=Path, help='Use an explicitly selected message library')
    catalog.add_argument('--omit-message-catalog', action='store_true', help='Build without a bundled message library')
    parser.add_argument('--procedure-data', type=Path,
                        help='Directory with the selected Procedure registry and both Topology catalogs')
    parser.add_argument('--project-license', type=Path, help='Copy the project license separately from runtime licenses')
    parser.add_argument('--makensis', type=lambda value: Path(value).resolve(),
                        help='Build the graphical installer with this NSIS compiler')
    parser.add_argument('--installer-version', help='Installer version in major.minor.patch format')
    parser.add_argument('--installer-only', action='store_true', help='Skip the portable ZIP when building setup')
    parser.add_argument('--include-map-role-review', action='append', default=[], metavar='PCAP_SHA256',
                        help='Include a selected, maintained MAP participant review in an internal build')
    args = parser.parse_args()
    out = args.out
    archive = out.with_suffix('.zip')
    setup = out.with_name(out.name + '-Setup.exe')
    if out.exists() or (not args.installer_only and (archive.exists() or archive.with_suffix('.zip.sha256').exists())):
        parser.error('Use a new output path')
    if args.makensis:
        if not (args.electron_zip and args.project_license and args.installer_version and args.makensis.is_file()):
            parser.error('Setup requires Electron, the project license, a version, and a valid makensis path')
        if not valid_version(args.installer_version):
            parser.error('Installer version must be three 16-bit integer components')
        if setup.exists() or setup.with_suffix('.exe.sha256').exists():
            parser.error('Use a new setup output path')
    elif args.installer_only or args.installer_version:
        parser.error('Installer options require --makensis')
    if args.electron_zip and (not args.electron_zip.is_file() or
                              hash_file(args.electron_zip) != ELECTRON_WIN_X64_SHA256):
        parser.error(f'Expected the official Electron {ELECTRON_VERSION} Windows x64 ZIP and matching SHA-256')
    if args.project_license and not args.project_license.is_file():
        parser.error('The project license file could not be read')
    message_catalog = None if args.omit_message_catalog else args.message_catalog or ROOT / 'messages.jsonl'
    if message_catalog is not None and not message_catalog.is_file():
        parser.error('Specify the message library with --message-catalog or pass --omit-message-catalog')
    procedure_data = []
    if args.procedure_data:
        try:
            procedure_data = procedure_catalogs(args.procedure_data)
        except (OSError, ValueError) as error:
            parser.error(str(error))
    if not (args.packages / 'pcapng' / '__init__.py').is_file():
        parser.error('Install the pinned python-pcapng wheel into the packages directory')
    distribution = audit(args.frontend)
    if distribution['errors']:
        parser.error('\n'.join(distribution['errors']))
    reviews = []
    review_dir = ROOT / 'lab-data' / 'map-participant-reviews'
    for capture_hash in dict.fromkeys(args.include_map_role_review):
        if len(capture_hash) != 64 or any(char not in '0123456789abcdef' for char in capture_hash):
            parser.error('Use a lowercase PCAP SHA-256 for each MAP participant review')
        review = review_dir / (capture_hash + '.json')
        if not review.is_file():
            parser.error(f'No maintained MAP participant review for {capture_hash}')
        contents = json.loads(review.read_bytes())
        if contents.get('version') != 1 or contents.get('pcapSha256') != capture_hash or not contents.get('observations'):
            parser.error(f'Invalid maintained MAP participant review for {capture_hash}')
        reviews.append(review)
    python_version = subprocess.check_output([str(args.python_home / 'python.exe'), '-I', '-c',
        'import platform,sys; assert sys.version_info[:2] == (3,12) and platform.machine() == "AMD64"; print(platform.python_version())'],
        text=True).strip()
    decoder_version = subprocess.check_output([str(args.decoder / 'tshark.exe'), '--version'],
                                              text=True, encoding='utf-8', errors='replace').splitlines()[0]
    studio = out / 'studio' if args.electron_zip else out
    copy_studio_application(args.frontend, studio, distribution, reviews,
                            catalog=message_catalog, procedure_data=procedure_data)

    runtime = studio / 'python'
    for name in ('python.exe', 'python3.dll', 'python312.dll', 'vcruntime140.dll', 'vcruntime140_1.dll', 'LICENSE.txt'):
        copy(args.python_home / name, runtime / name)
    shutil.copytree(args.python_home / 'DLLs', runtime / 'DLLs')
    shutil.copytree(args.python_home / 'Lib', runtime / 'Lib', ignore=shutil.ignore_patterns(
        'site-packages', '__pycache__', 'test', 'tests', 'idlelib', 'tkinter', 'turtledemo'))
    (runtime / 'Lib' / 'site-packages').mkdir()
    copy_studio_packages(args.packages, studio)
    shutil.copytree(args.decoder, studio / 'decoder', ignore=shutil.ignore_patterns(
        'Wireshark.exe', 'Stratoshark.exe', 'Qt6*.dll', 'opengl32sw.dll',
        'imageformats', 'iconengines', 'platforms', 'styles', 'translations', 'multimedia', 'networkinformation'))
    runtime_manifest = {'python': python_version, 'decoder': decoder_version,
                        'message_catalog_sha256': hash_file(message_catalog) if message_catalog is not None else None}
    if args.electron_zip:
        install_electron(args.electron_zip, out)
        runtime_manifest.update(electron=ELECTRON_VERSION, electron_archive_sha256=ELECTRON_WIN_X64_SHA256)
        copy(ROOT / 'docs/windows-desktop-studio.md', out / 'README.md')
        frontend_notices = args.frontend / 'FRONTEND-THIRD-PARTY-NOTICES.txt'
        if frontend_notices.is_file():
            copy(frontend_notices, out / frontend_notices.name)
    else:
        copy(ROOT / 'docs/windows-portable-studio.md', out / 'README.md')
        (out / 'Start Callflow.cmd').write_text(
            '@echo off\nsetlocal\n"%~dp0python\\python.exe" -I -B "%~dp0start.py" %*\n'
            'if errorlevel 1 pause\n', encoding='ascii')
        (out / 'Configure AI.cmd').write_text(
            '@echo off\nsetlocal\n"%~dp0python\\python.exe" -I -B '
            '"%~dp0start.py" --configure-ai %*\npause\n', encoding='ascii')
    if args.project_license:
        copy(args.project_license, out / 'LICENSE.Callflow-Studio.txt')
    write_studio_manifest(out, args.frontend, args.install_report, **runtime_manifest)
    if args.makensis:
        subprocess.run([
            sys.executable, '-B', str(ROOT / 'scripts/desktop/installer/build_windows_installer.py'),
            '--makensis', str(args.makensis), '--payload', str(out), '--output', str(setup),
            '--version', args.installer_version,
        ], check=True)
    if args.installer_only:
        return
    with ZipFile(archive, 'x', compression=ZIP_DEFLATED, compresslevel=3) as bundle:
        for path in sorted(out.rglob('*')):
            if path.is_file():
                bundle.write(path, out.name + '/' + path.relative_to(out).as_posix())
    archive_hash = hash_file(archive)
    archive.with_suffix('.zip.sha256').write_text(f'{archive_hash}  {archive.name}\n', encoding='ascii')
    print(f'{archive}  SHA-256 {archive_hash}', flush=True)


if __name__ == '__main__':
    main()

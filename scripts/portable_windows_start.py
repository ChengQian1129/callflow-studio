"""Run the maintained Callflow Studio from a private portable package."""
import argparse
from getpass import getpass
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import socket
import sys
from threading import Lock, Thread
import time
import webbrowser


ROOT = Path(__file__).resolve().parent
OPENAI_UPSTREAM = 'local-openai'


def contain_windows_process_tree():
    """Keep TShark and other worker processes tied to the desktop backend."""
    import ctypes
    from ctypes import wintypes

    class BasicLimits(ctypes.Structure):
        _fields_ = [
            ('process_time', ctypes.c_int64), ('job_time', ctypes.c_int64),
            ('flags', wintypes.DWORD), ('min_working_set', ctypes.c_size_t),
            ('max_working_set', ctypes.c_size_t), ('active_processes', wintypes.DWORD),
            ('affinity', ctypes.c_size_t), ('priority', wintypes.DWORD),
            ('scheduling', wintypes.DWORD),
        ]

    class ExtendedLimits(ctypes.Structure):
        _fields_ = [
            ('basic', BasicLimits), ('io', ctypes.c_uint64 * 6),
            ('process_memory', ctypes.c_size_t), ('job_memory', ctypes.c_size_t),
            ('peak_process_memory', ctypes.c_size_t), ('peak_job_memory', ctypes.c_size_t),
        ]

    kernel = ctypes.WinDLL('kernel32', use_last_error=True)
    kernel.CreateJobObjectW.argtypes = (ctypes.c_void_p, wintypes.LPCWSTR)
    kernel.CreateJobObjectW.restype = wintypes.HANDLE
    kernel.SetInformationJobObject.argtypes = (wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD)
    kernel.AssignProcessToJobObject.argtypes = (wintypes.HANDLE, wintypes.HANDLE)
    kernel.GetCurrentProcess.restype = wintypes.HANDLE
    kernel.CloseHandle.argtypes = (wintypes.HANDLE,)

    job = kernel.CreateJobObjectW(None, None)
    if not job:
        raise ctypes.WinError(ctypes.get_last_error())
    limits = ExtendedLimits()
    limits.basic.flags = 0x2000  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    if (not kernel.SetInformationJobObject(job, 9, ctypes.byref(limits), ctypes.sizeof(limits))
            or not kernel.AssignProcessToJobObject(job, kernel.GetCurrentProcess())):
        error = ctypes.get_last_error()
        kernel.CloseHandle(job)
        raise ctypes.WinError(error)
    # The OS closes this non-inherited handle on backend exit, including a crash.


def desktop_message(kind, **fields):
    print(json.dumps({'type': kind, **fields}), flush=True)


def watch_desktop_host():
    stdin_fd = sys.stdin.fileno()
    while os.read(stdin_fd, 4096):
        pass
    os._exit(0)


def write_openai_configuration(directory, model, key):
    if not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}', model):
        raise SystemExit('Enter an OpenAI model ID.')
    if not key or len(key) > 1024 or not key.isascii() or not all(33 <= ord(character) <= 126 for character in key):
        raise SystemExit('Enter an API key without spaces.')
    directory.mkdir(parents=True, exist_ok=True)
    configuration = {
        'upstreams': [{'name': OPENAI_UPSTREAM, 'url': 'https://api.openai.com/v1',
                       'key': key, 'mode': 'responses_only', 'preferred_model': model}],
        'preflight': {'enabled': False},
    }
    for name, payload in (('ai_model_map.json', {'canonical_models': [model]}),
                          ('ai_upstreams.json', configuration)):
        temporary = directory / (name + '.tmp')
        temporary.write_text(json.dumps(payload) + '\n', encoding='utf-8')
        temporary.replace(directory / name)


def desktop_ai_directory(default_data, workspace):
    workspace_key = hashlib.sha256(os.path.normcase(str(workspace)).encode()).hexdigest()
    return default_data / 'desktop-ai' / workspace_key


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--port', type=int, default=18740)
    parser.add_argument('--data-dir', type=Path)
    launch_mode = parser.add_mutually_exclusive_group()
    launch_mode.add_argument('--no-browser', action='store_true')
    launch_mode.add_argument('--desktop', action='store_true', help=argparse.SUPPRESS)
    configuration = parser.add_mutually_exclusive_group()
    configuration.add_argument('--configure-ai', action='store_true', help='Set up your OpenAI API key and model')
    configuration.add_argument('--configure-desktop-ai', action='store_true', help=argparse.SUPPRESS)
    args = parser.parse_args()
    if not 1024 <= args.port <= 65535:
        parser.error('Port must be between 1024 and 65535')
    if args.desktop:
        if sys.platform != 'win32' or args.configure_ai or args.configure_desktop_ai:
            parser.error('Desktop mode is supported by the Windows app launcher')
        try:
            contain_windows_process_tree()
        except OSError:
            desktop_message('error', message='Could not create the local decoder process group.')
            return 1
        Thread(target=watch_desktop_host, daemon=True).start()
    if sys.platform == 'win32':
        default_data = Path(os.environ['LOCALAPPDATA']) / 'CallflowStudio'
        decoder = ROOT / 'decoder' / 'tshark.exe'
    else:
        os.umask(0o077)
        xdg_data = Path(os.environ.get('XDG_DATA_HOME') or Path.home() / '.local' / 'share')
        default_data = (xdg_data if xdg_data.is_absolute() else Path.home() / '.local' / 'share') / 'CallflowStudio'
        decoder = shutil.which('tshark')
    data = (args.data_dir or default_data).resolve()
    data.mkdir(parents=True, exist_ok=True)
    ai_config = data / 'ai'
    if args.configure_desktop_ai:
        if sys.platform != 'win32' or not args.data_dir or not args.data_dir.is_absolute():
            parser.error('The Windows AI settings dialog requires an absolute project path')
        try:
            payload = json.loads(sys.stdin.buffer.read(4097))
            model, key = payload['model'], payload['key']
            if not isinstance(model, str) or not isinstance(key, str):
                raise ValueError
        except (KeyError, TypeError, ValueError):
            raise SystemExit('Invalid AI configuration.') from None
        write_openai_configuration(desktop_ai_directory(default_data, data), model.strip(), key.strip())
        return
    if args.configure_ai:
        model = input('OpenAI model ID available to your API project: ').strip()
        key = getpass('OpenAI API key: ').strip()
        write_openai_configuration(ai_config, model, key)
        print('Model configuration saved on this computer. Start Callflow again to use it.')
        return
    if args.desktop:
        local_ai = desktop_ai_directory(default_data, data)
        if (local_ai / 'ai_upstreams.json').is_file():
            ai_config = local_ai
    if not decoder:
        parser.error('TShark is required. Install the Ubuntu tshark package and start Callflow again.')
    listener = None
    if args.desktop:
        listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        try:
            listener.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
            listener.bind(('127.0.0.1', args.port))
        except OSError as error:
            listener.close()
            if getattr(error, 'winerror', None) in (10013, 10048):
                desktop_message('error', message=f'Port {args.port} is unavailable. Close any other local service using it and reopen Callflow Studio.')
            else:
                desktop_message('error', message=f'Could not start the local service on port {args.port}.')
            return 1
    app_root = ROOT / 'app'
    sys.path[:0] = [str(app_root), str(ROOT / 'packages')]
    os.chdir(data)
    for key in tuple(os.environ):
        if key.startswith(('CALLFLOW_', 'VITE_')):
            os.environ.pop(key)
    host = f'127.0.0.1:{args.port}'
    origin = f'http://{host}'
    os.environ.update({
        'DATABASE_URL': 'sqlite:///' + (data / 'studio.sqlite3').as_posix(),
        'SECRET_KEY': secrets.token_hex(32),
        'FRONTEND_BASE_URL': origin,
        'ALLOWED_ORIGINS': origin,
        'CALLFLOW_LOAD_DOTENV': '0',
        'CALLFLOW_RUNTIME_DIR': str(data),
        'CALLFLOW_APP_SETTINGS_PATH': str(data / 'settings.json'),
        'CALLFLOW_CAPTURE_IMPORT_DIR': str(data / 'captures'),
        'CALLFLOW_TSHARK_PATH': str(decoder),
        'CALLFLOW_UPLOAD_DIR': str(data / 'uploads'),
        'CALLFLOW_CAPTURE_DESCRIPTION_VERIFIED_ONLY': '1',
        'CALLFLOW_AI_CONFIGURATION_DIR': str(ai_config),
    })
    if args.desktop:
        os.environ['CALLFLOW_TSHARK_TIME_ZONE'] = 'UTC'
    for key in ('OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GEMINI_API_KEY'):
        os.environ.pop(key, None)

    from flask import Response, abort, jsonify, request, send_from_directory
    from waitress import create_server
    from database import User, db
    from server import app, bcrypt
    from utils.auth_helpers import issue_jwt_for_user_id, set_read_session

    if args.desktop:
        app.config['SECRET_KEY'] = os.environ['SECRET_KEY']
    if args.desktop:
        app.config['AI_UPSTREAM_SETUP_MESSAGE'] = 'Open File > Configure AI in Callflow Studio to set up a model.'
    else:
        ai_setup = 'Configure AI.cmd' if sys.platform == 'win32' else './start-callflow.sh --configure-ai'
        app.config['AI_UPSTREAM_SETUP_MESSAGE'] = f'Run {ai_setup} from the Studio folder, then restart Studio.'
    upstream_file = ai_config / 'ai_upstreams.json'
    if upstream_file.is_file():
        from utils.capture_description_focus import check_provider_configuration
        try:
            upstream, = json.loads(upstream_file.read_bytes())['upstreams']
            app.config.update(CAPTURE_DESCRIPTION_AI_UPSTREAM=OPENAI_UPSTREAM,
                              CAPTURE_DESCRIPTION_AI_MODEL=upstream['preferred_model'])
            with app.app_context():
                check_provider_configuration()
        except (OSError, ValueError, TypeError, KeyError, RuntimeError):
            app.config.update(CAPTURE_DESCRIPTION_AI_UPSTREAM='', CAPTURE_DESCRIPTION_AI_MODEL='')
            print('Capture AI configuration is unavailable. Import and field reading are ready.')
        else:
            print(f'Capture AI configured for OpenAI model {upstream["preferred_model"]}.')

    with app.app_context():
        owner = User.query.filter_by(email='local-studio@callflow.invalid').first()
        if owner is None:
            owner = User(email='local-studio@callflow.invalid', role='user', is_verified=True,
                         password_hash=bcrypt.generate_password_hash(secrets.token_urlsafe(32)).decode())
            db.session.add(owner)
            db.session.commit()
        owner_id = owner.id

    ticket = secrets.token_urlsafe(32)
    expiry = time.monotonic() + 180
    redemption = Lock()
    dist = app_root / 'dist'

    @app.before_request
    def local_request():
        if request.host != host or request.remote_addr != '127.0.0.1':
            abort(403)
        if request.method not in ('GET', 'HEAD', 'OPTIONS') and request.headers.get('Origin', origin) != origin:
            abort(403)
        if args.desktop and (
            request.path == '/reset-password'
            or request.path == '/api/admin/users'
            or request.path.startswith('/api/admin/users/')
            or (request.path.startswith('/api/auth/') and request.path != '/api/auth/me')
        ):
            abort(404)

    @app.get('/_studio/start')
    def launch():
        return Response("""<!doctype html><html lang="en"><meta charset="utf-8">
<title>Callflow Studio</title><p id="status">Opening Callflow Studio…</p>
<script src="/_studio/open.js"></script></html>""", content_type='text/html; charset=utf-8', headers={
            'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer',
            'Content-Security-Policy': "default-src 'none'; script-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'",
        })

    @app.get('/_studio/open.js')
    def launch_script():
        return Response("""const ticket = location.hash.slice(1);
history.replaceState(null, '', location.pathname);
fetch('/_studio/session', {
  method: 'POST', headers: {'Content-Type': 'application/json'},
  body: JSON.stringify({ticket}),
}).then(async response => {
  if (!response.ok) throw new Error('Launch session expired.');
  const {token, user} = await response.json();
  localStorage.setItem('token', token);
  localStorage.setItem('user', JSON.stringify(user));
  location.replace('/?workspace=studio&view=build');
}).catch(() => {
  document.getElementById('status').textContent = 'Restart the Callflow Studio launcher to open a fresh session.';
});""", content_type='text/javascript; charset=utf-8')

    @app.post('/_studio/session')
    def session():
        nonlocal ticket
        supplied = (request.get_json(silent=True) or {}).get('ticket')
        with redemption:
            if (request.headers.get('Origin') != origin or not ticket or time.monotonic() > expiry
                    or not isinstance(supplied, str) or not secrets.compare_digest(supplied, ticket)):
                abort(403)
            owner = db.session.get(User, owner_id)
            # The random signing key limits desktop sessions to this backend process.
            token = issue_jwt_for_user_id(owner_id, ttl_hours=None if args.desktop else 24)
            ticket = ''
        response = jsonify(token=token, user=owner.to_dict())
        return set_read_session(response, token, max_age=None) if args.desktop else set_read_session(response, token)

    @app.get('/')
    def studio_index():
        return send_from_directory(dist, 'index.html')

    @app.get('/spec_viewer.html')
    @app.get('/assets/<path:asset>')
    @app.get('/fonts/<path:asset>')
    def studio_asset(asset=None):
        return send_from_directory(dist, request.path.lstrip('/'))

    bind_options = {'sockets': [listener]} if listener else {'host': '127.0.0.1', 'port': args.port}
    http = create_server(app, threads=6, clear_untrusted_proxy_headers=True, **bind_options)
    url = f'{origin}/_studio/start#{ticket}'
    if args.desktop:
        desktop_message('ready', url=url)
    else:
        print(f'Callflow Studio  {origin}\nData  {data}\nKeep this window open. Press Ctrl+C to stop.', flush=True)
        if args.no_browser or not webbrowser.open(url):
            print('Open this one-time link in your browser:', url, flush=True)
    try:
        http.run()
    except KeyboardInterrupt:
        pass
    finally:
        http.close()


if __name__ == '__main__':
    sys.exit(main())

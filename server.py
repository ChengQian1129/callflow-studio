from flask import Flask, request, jsonify, Response, stream_with_context, has_request_context, has_app_context, g
from flask_cors import CORS
import glob
import os
import time
import uuid
import json
import math
import random
import hashlib
import base64
import binascii
import mimetypes
import re
import socket
import threading
from concurrent.futures import ThreadPoolExecutor, TimeoutError, as_completed
import sys
if __name__ == '__main__':
    sys.modules.setdefault('server', sys.modules[__name__])
import ipaddress
from contextlib import contextmanager
import jwt
import datetime
import secrets
import smtplib
from email.message import EmailMessage
from email.utils import formataddr, parsedate_to_datetime
from functools import wraps
from collections import deque, defaultdict
from urllib.parse import urlparse, urlencode
from werkzeug.utils import secure_filename
import html
from message_id_rules import build_message_id_from_key, parse_message_id, validate_message_id
from flask_bcrypt import Bcrypt
import subprocess
import tempfile
import platform
import stat
from pathlib import Path
import importlib.util
try:
    if getattr(platform, '_wmi_query', None) is not None:

        def _callflow_wmi_query_disabled(*_args, **_kwargs):
            raise OSError('WMI query disabled by callflow server')
        platform._wmi_query = _callflow_wmi_query_disabled
except Exception:
    pass
from database import db, User, TestCase, AuditLog, ChatMessageLog, AIPreviewHistory, AIConversation, PendingGeneration, AIUpstreamModelStat, AIUpstreamMinuteStat, AIUpstreamErrorEvent, AIUpstreamModelCatalog, AppSetting
from ai_engine import AIEngine
from ai_upstreams import AIUpstream, AIUpstreamHealth, AIUpstreamPool, default_upstream_keys, default_upstream_urls
from selection_utils import normalize_selection, selection_to_prompt_block
import requests
from typing import Optional, Dict, Any, List, Tuple, Callable, Mapping, Sequence
from sqlalchemy import func, text, or_, case
from specs.truth_pipeline.publication_guard import is_canonical_l0_mutation_path

def _load_dotenv_if_present() -> None:
    """
    Lightweight .env loader (avoids adding python-dotenv dependency).

    NOTE: Disabled by default to keep configuration explicit and file-driven.
    To opt in, set `CALLFLOW_LOAD_DOTENV=1` in the real process environment.
    """
    enabled = str(os.getenv('CALLFLOW_LOAD_DOTENV') or '').strip().lower() in ('1', 'true', 'yes', 'on')
    if not enabled:
        return
    try:
        candidates = [Path(__file__).resolve().parents[1] / '.env', Path(__file__).resolve().parent / '.env']
        env_path = next((path for path in candidates if path.is_file()), None)
        if not env_path:
            return
        for raw_line in env_path.read_text(encoding='utf-8', errors='ignore').splitlines():
            line = raw_line.strip()
            if not line or line.startswith('#'):
                continue
            if line.startswith('export '):
                line = line[len('export '):].strip()
            if '=' not in line:
                continue
            key, value = line.split('=', 1)
            key = key.strip()
            if not key:
                continue
            value = value.strip()
            if len(value) >= 2 and value[0] == value[-1] and (value[0] in ('"', "'")):
                value = value[1:-1]
            os.environ.setdefault(key, value)
    except Exception:
        return
_load_dotenv_if_present()
APP_SETTINGS_LOCK = threading.Lock()
APP_SETTINGS_STATE: Dict[str, Any] = {'mtime': None, 'settings': {}, 'schema_version': None}
APP_SETTINGS_APPLY_LOCK = threading.Lock()
APP_SETTINGS_BASELINE_LOCK = threading.Lock()
APP_SETTINGS_BASELINE: Dict[str, Any] = {}

def _app_settings_file_path() -> Path:
    override = str(os.getenv('CALLFLOW_APP_SETTINGS_PATH') or '').strip()
    if override:
        return Path(override)
    return Path(__file__).resolve().parents[1] / 'data' / 'app_settings.json'

def _read_app_settings_file_raw() -> Dict[str, Any]:
    """
    Read `data/app_settings.json` once and cache by mtime.

    File format:
      - Either a flat dict of settings (keys like DATABASE_URL), OR
      - {"schema_version": 1, "settings": {...}}
    """
    path = _app_settings_file_path()
    try:
        mtime = path.stat().st_mtime if path.exists() else None
    except Exception:
        mtime = None
    with APP_SETTINGS_LOCK:
        if APP_SETTINGS_STATE.get('mtime') == mtime:
            cached = APP_SETTINGS_STATE.get('settings')
            return dict(cached) if isinstance(cached, dict) else {}
    data: Dict[str, Any] = {}
    schema_version: Optional[int] = None
    if mtime is not None:
        try:
            raw_text = path.read_text(encoding='utf-8', errors='replace')
            parsed = json.loads(raw_text) if raw_text.strip() else {}
            if isinstance(parsed, dict):
                settings = parsed.get('settings')
                raw_schema = parsed.get('schema_version')
                try:
                    schema_version = int(raw_schema) if raw_schema is not None else None
                except Exception:
                    schema_version = None
                data = settings if isinstance(settings, dict) else parsed
        except Exception:
            data = {}
    with APP_SETTINGS_LOCK:
        APP_SETTINGS_STATE['mtime'] = mtime
        APP_SETTINGS_STATE['settings'] = dict(data) if isinstance(data, dict) else {}
        APP_SETTINGS_STATE['schema_version'] = schema_version
    return dict(data) if isinstance(data, dict) else {}

def _read_app_settings_file_payload() -> Dict[str, Any]:
    path = _app_settings_file_path()
    try:
        if not path.is_file():
            return {'schema_version': 1, 'settings': {}}
        raw_text = path.read_text(encoding='utf-8', errors='replace')
        parsed = json.loads(raw_text) if raw_text.strip() else {}
        if not isinstance(parsed, dict):
            return {'schema_version': 1, 'settings': {}}
        if isinstance(parsed.get('settings'), dict):
            schema_version = parsed.get('schema_version')
            try:
                schema_version = int(schema_version) if schema_version is not None else 1
            except Exception:
                schema_version = 1
            return {'schema_version': int(schema_version), 'settings': dict(parsed.get('settings') or {})}
        return {'schema_version': 1, 'settings': dict(parsed)}
    except Exception:
        return {'schema_version': 1, 'settings': {}}

def _write_app_settings_file_payload(payload: Dict[str, Any]) -> None:
    path = _app_settings_file_path()
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
    except Exception:
        pass
    schema_version = payload.get('schema_version')
    try:
        schema_version = int(schema_version) if schema_version is not None else 1
    except Exception:
        schema_version = 1
    settings = payload.get('settings')
    settings_obj = settings if isinstance(settings, dict) else {}
    normalized = {'schema_version': int(schema_version), 'settings': settings_obj}
    serialized = json.dumps(normalized, ensure_ascii=True, indent=2) + '\n'
    try:
        tmp = path.with_suffix(path.suffix + '.tmp')
        tmp.write_text(serialized, encoding='utf-8')
        tmp.replace(path)
    except Exception:
        return
    try:
        _read_app_settings_file_raw()
    except Exception:
        pass
APP_SETTINGS_SENSITIVE_KEYS = {'secret_key', 'database_url', 'smtp_password', 'bootstrap_admin_password'}

def _redact_app_settings(settings: Dict[str, Any]) -> Tuple[Dict[str, Any], Dict[str, bool]]:
    """
    Redact secrets for admin APIs while still indicating whether a secret is present.
    """
    redacted: Dict[str, Any] = {}
    present: Dict[str, bool] = {}
    for key, value in (settings or {}).items():
        key_norm = str(key).strip().lower()
        is_sensitive = key_norm in APP_SETTINGS_SENSITIVE_KEYS or any((token in key_norm for token in ('password', 'secret', 'token', 'api_key', 'access_key')))
        if is_sensitive:
            has_value = False
            if value is not None:
                if isinstance(value, str):
                    has_value = bool(value.strip())
                else:
                    has_value = True
            present[key] = bool(has_value)
            redacted[key] = '***redacted***' if has_value else ''
        else:
            present[key] = bool(value is not None and str(value).strip() != '')
            redacted[key] = value
    return (redacted, present)

def _effective_app_settings_summary() -> Dict[str, Any]:
    frontend_base_url = _get_app_setting_str('FRONTEND_BASE_URL', 'http://localhost:5173').rstrip('/')
    allowed_origins = _get_app_setting_value('ALLOWED_ORIGINS', None)
    if allowed_origins is None:
        allowed_origins = frontend_base_url
    if isinstance(allowed_origins, list):
        allowed_origins = ','.join([str(o).strip() for o in allowed_origins if str(o).strip()])
    allowed_origins = str(allowed_origins or '').strip() or frontend_base_url
    upload_max_mb = int(_get_app_setting_int('UPLOAD_MAX_MB', 50))
    upload_allowed_ext = _get_app_setting_value('UPLOAD_ALLOWED_EXT', 'png,jpg,jpeg,bmp')
    if isinstance(upload_allowed_ext, list):
        upload_allowed_ext_list = [str(p).strip().lower() for p in upload_allowed_ext if str(p).strip()]
    else:
        upload_allowed_ext_list = [p.strip().lower() for p in str(upload_allowed_ext or '').split(',') if p.strip()]
    trust_proxy = _get_app_setting_bool('TRUST_X_FORWARDED_FOR', False)
    auth_rate_limit_enabled = _get_app_setting_bool('AUTH_RATE_LIMIT_ENABLED', True)
    optimize_max_items = max(0, int(_get_app_setting_int('OPTIMIZE_MAX_ITEMS', 2000)))
    return {'frontend_base_url': frontend_base_url, 'allowed_origins': allowed_origins, 'upload_max_mb': int(upload_max_mb), 'upload_allowed_ext': upload_allowed_ext_list, 'trust_x_forwarded_for': bool(trust_proxy), 'auth_rate_limit_enabled': bool(auth_rate_limit_enabled), 'auth_rate_limits': {'login': {'window': max(0, int(_get_app_setting_int('AUTH_RATE_LIMIT_LOGIN_WINDOW_SECS', 60))), 'max_requests': max(0, int(_get_app_setting_int('AUTH_RATE_LIMIT_LOGIN_MAX', 30)))}, 'register': {'window': max(0, int(_get_app_setting_int('AUTH_RATE_LIMIT_REGISTER_WINDOW_SECS', 3600))), 'max_requests': max(0, int(_get_app_setting_int('AUTH_RATE_LIMIT_REGISTER_MAX', 10)))}, 'forgot_password': {'window': max(0, int(_get_app_setting_int('AUTH_RATE_LIMIT_FORGOT_WINDOW_SECS', 3600))), 'max_requests': max(0, int(_get_app_setting_int('AUTH_RATE_LIMIT_FORGOT_MAX', 10)))}, 'resend_verification': {'window': max(0, int(_get_app_setting_int('AUTH_RATE_LIMIT_RESEND_WINDOW_SECS', 3600))), 'max_requests': max(0, int(_get_app_setting_int('AUTH_RATE_LIMIT_RESEND_MAX', 10)))}}, 'email': {'require_verification': bool(_get_app_setting_bool('REQUIRE_EMAIL_VERIFICATION', True)), 'smtp_configured': bool(email_service_configured())}}
APP_SETTINGS_RESTART_REQUIRED_KEYS = ('DATABASE_URL', 'SECRET_KEY', 'ALLOWED_ORIGINS')

def apply_app_settings_runtime() -> Dict[str, Any]:
    """
    Best-effort runtime reload for settings that are safe to apply without restart.

    Notes:
    - CORS (`ALLOWED_ORIGINS`) and SQLAlchemy database URL are initialized at startup and require restart.
    - `SECRET_KEY` changes can invalidate existing JWTs; treat as restart-required.
    """
    with APP_SETTINGS_APPLY_LOCK:
        applied: List[str] = []
        warnings: List[str] = []
        global FRONTEND_BASE_URL
        global EMAIL_VERIFICATION_URL
        global PASSWORD_RESET_URL
        global EMAIL_TOKEN_TTL_HOURS
        global EMAIL_RESEND_INTERVAL_SECS
        global SMTP_SERVER
        global SMTP_PORT
        global SMTP_USERNAME
        global SMTP_PASSWORD
        global SMTP_SENDER_NAME
        global EMAIL_FROM
        global EMAIL_VERIFICATION_SUBJECT
        global REQUIRE_EMAIL_VERIFICATION
        global SMTP_DEBUG_LEVEL
        global PASSWORD_RESET_TOKEN_TTL_HOURS
        global PASSWORD_MIN_LENGTH
        global TRUST_X_FORWARDED_FOR
        global AUTH_RATE_LIMIT_ENABLED
        global AUTH_RATE_LIMITS
        global MAX_FILE_MB
        global ALLOWED_EXTENSIONS
        next_frontend = _get_app_setting_str('FRONTEND_BASE_URL', FRONTEND_BASE_URL or 'http://localhost:5173').rstrip('/')
        if next_frontend != (FRONTEND_BASE_URL or ''):
            FRONTEND_BASE_URL = next_frontend
            applied.append('FRONTEND_BASE_URL')
        next_verify_url = _get_app_setting_str('EMAIL_VERIFICATION_URL', '')
        next_verify_url = next_verify_url or None
        if next_verify_url != EMAIL_VERIFICATION_URL:
            EMAIL_VERIFICATION_URL = next_verify_url
            applied.append('EMAIL_VERIFICATION_URL')
        next_reset_url = _get_app_setting_str('PASSWORD_RESET_URL', '')
        next_reset_url = next_reset_url or None
        if next_reset_url != PASSWORD_RESET_URL:
            PASSWORD_RESET_URL = next_reset_url
            applied.append('PASSWORD_RESET_URL')
        next_email_ttl = int(_get_app_setting_int('EMAIL_VERIFICATION_TTL_HOURS', int(EMAIL_TOKEN_TTL_HOURS or 24)))
        if next_email_ttl != int(EMAIL_TOKEN_TTL_HOURS or 24):
            EMAIL_TOKEN_TTL_HOURS = next_email_ttl
            applied.append('EMAIL_VERIFICATION_TTL_HOURS')
        next_resend = int(_get_app_setting_int('EMAIL_RESEND_INTERVAL_SECS', int(EMAIL_RESEND_INTERVAL_SECS or 120)))
        if next_resend != int(EMAIL_RESEND_INTERVAL_SECS or 120):
            EMAIL_RESEND_INTERVAL_SECS = next_resend
            applied.append('EMAIL_RESEND_INTERVAL_SECS')
        next_smtp_server = _get_app_setting_str('SMTP_SERVER', SMTP_SERVER or '', env_aliases=('SMTP_HOST',))
        if next_smtp_server != (SMTP_SERVER or ''):
            SMTP_SERVER = next_smtp_server
            applied.append('SMTP_SERVER')
        next_smtp_port = int(_get_app_setting_int('SMTP_PORT', int(SMTP_PORT or 465)))
        if next_smtp_port != int(SMTP_PORT or 0):
            SMTP_PORT = next_smtp_port
            applied.append('SMTP_PORT')
        next_smtp_user = _get_app_setting_str('SMTP_USERNAME', SMTP_USERNAME or '', env_aliases=('SMTP_USER',))
        if next_smtp_user != (SMTP_USERNAME or ''):
            SMTP_USERNAME = next_smtp_user
            applied.append('SMTP_USERNAME')
        next_smtp_password = _get_app_setting_str('SMTP_PASSWORD', SMTP_PASSWORD or '')
        if next_smtp_password != (SMTP_PASSWORD or ''):
            SMTP_PASSWORD = next_smtp_password
            applied.append('SMTP_PASSWORD')
        next_sender_name = _get_app_setting_str('SMTP_SENDER_NAME', SMTP_SENDER_NAME or 'CallFlow AI')
        if next_sender_name != (SMTP_SENDER_NAME or ''):
            SMTP_SENDER_NAME = next_sender_name
            applied.append('SMTP_SENDER_NAME')
        next_email_from = _get_app_setting_str('EMAIL_FROM', EMAIL_FROM or '')
        if next_email_from != (EMAIL_FROM or ''):
            EMAIL_FROM = next_email_from
            applied.append('EMAIL_FROM')
        next_subject = _get_app_setting_str('EMAIL_VERIFICATION_SUBJECT', EMAIL_VERIFICATION_SUBJECT or 'Verify your CallFlow account')
        if next_subject != (EMAIL_VERIFICATION_SUBJECT or ''):
            EMAIL_VERIFICATION_SUBJECT = next_subject
            applied.append('EMAIL_VERIFICATION_SUBJECT')
        next_require_verify = _get_app_setting_bool('REQUIRE_EMAIL_VERIFICATION', bool(REQUIRE_EMAIL_VERIFICATION))
        if bool(next_require_verify) != bool(REQUIRE_EMAIL_VERIFICATION):
            REQUIRE_EMAIL_VERIFICATION = bool(next_require_verify)
            applied.append('REQUIRE_EMAIL_VERIFICATION')
        next_debug_level = int(_get_app_setting_int('SMTP_DEBUG_LEVEL', int(SMTP_DEBUG_LEVEL or 0)))
        if next_debug_level != int(SMTP_DEBUG_LEVEL or 0):
            SMTP_DEBUG_LEVEL = next_debug_level
            applied.append('SMTP_DEBUG_LEVEL')
        next_reset_ttl = int(_get_app_setting_int('PASSWORD_RESET_TOKEN_TTL_HOURS', int(PASSWORD_RESET_TOKEN_TTL_HOURS or 2)))
        if next_reset_ttl != int(PASSWORD_RESET_TOKEN_TTL_HOURS or 0):
            PASSWORD_RESET_TOKEN_TTL_HOURS = next_reset_ttl
            applied.append('PASSWORD_RESET_TOKEN_TTL_HOURS')
        next_min_len = int(_get_app_setting_int('PASSWORD_MIN_LENGTH', int(PASSWORD_MIN_LENGTH or 6)))
        if next_min_len != int(PASSWORD_MIN_LENGTH or 0):
            PASSWORD_MIN_LENGTH = next_min_len
            applied.append('PASSWORD_MIN_LENGTH')
        next_trust_proxy = _get_app_setting_bool('TRUST_X_FORWARDED_FOR', bool(TRUST_X_FORWARDED_FOR))
        if bool(next_trust_proxy) != bool(TRUST_X_FORWARDED_FOR):
            TRUST_X_FORWARDED_FOR = bool(next_trust_proxy)
            applied.append('TRUST_X_FORWARDED_FOR')
        next_auth_enabled = _get_app_setting_bool('AUTH_RATE_LIMIT_ENABLED', bool(AUTH_RATE_LIMIT_ENABLED))
        if bool(next_auth_enabled) != bool(AUTH_RATE_LIMIT_ENABLED):
            AUTH_RATE_LIMIT_ENABLED = bool(next_auth_enabled)
            applied.append('AUTH_RATE_LIMIT_ENABLED')
        next_auth_rates: Dict[str, Dict[str, int]] = {'login': {'window': max(0, int(_get_app_setting_int('AUTH_RATE_LIMIT_LOGIN_WINDOW_SECS', 60))), 'max_requests': max(0, int(_get_app_setting_int('AUTH_RATE_LIMIT_LOGIN_MAX', 30)))}, 'register': {'window': max(0, int(_get_app_setting_int('AUTH_RATE_LIMIT_REGISTER_WINDOW_SECS', 3600))), 'max_requests': max(0, int(_get_app_setting_int('AUTH_RATE_LIMIT_REGISTER_MAX', 10)))}, 'forgot_password': {'window': max(0, int(_get_app_setting_int('AUTH_RATE_LIMIT_FORGOT_WINDOW_SECS', 3600))), 'max_requests': max(0, int(_get_app_setting_int('AUTH_RATE_LIMIT_FORGOT_MAX', 10)))}, 'resend_verification': {'window': max(0, int(_get_app_setting_int('AUTH_RATE_LIMIT_RESEND_WINDOW_SECS', 3600))), 'max_requests': max(0, int(_get_app_setting_int('AUTH_RATE_LIMIT_RESEND_MAX', 10)))}}
        if next_auth_rates != AUTH_RATE_LIMITS:
            AUTH_RATE_LIMITS = next_auth_rates
            applied.append('AUTH_RATE_LIMITS')
        next_max_file_mb = int(_get_app_setting_int('UPLOAD_MAX_MB', int(MAX_FILE_MB or 50)))
        if next_max_file_mb != int(MAX_FILE_MB or 0):
            MAX_FILE_MB = next_max_file_mb
            try:
                app.config['MAX_CONTENT_LENGTH'] = int(MAX_FILE_MB) * 1024 * 1024
            except Exception:
                warnings.append('Failed to update MAX_CONTENT_LENGTH')
            applied.append('UPLOAD_MAX_MB')
        upload_allowed_ext = _get_app_setting_value('UPLOAD_ALLOWED_EXT', None)
        if upload_allowed_ext is not None:
            if isinstance(upload_allowed_ext, list):
                parts = [str(p).strip() for p in upload_allowed_ext if str(p).strip()]
            else:
                parts = [p.strip() for p in str(upload_allowed_ext or '').split(',') if p.strip()]
            next_allowed = {ext.strip().lower() for ext in parts if ext.strip()}
            if next_allowed and next_allowed != ALLOWED_EXTENSIONS:
                ALLOWED_EXTENSIONS = next_allowed
                applied.append('UPLOAD_ALLOWED_EXT')
        return {'applied': applied, 'warnings': warnings, 'restart_required_keys': list(APP_SETTINGS_RESTART_REQUIRED_KEYS), 'applied_at_epoch': time.time()}

def _parse_boolish(raw: Any) -> Optional[bool]:
    if raw is None:
        return None
    if isinstance(raw, bool):
        return raw
    text = str(raw).strip().lower()
    if not text:
        return None
    if text in ('1', 'true', 'yes', 'on'):
        return True
    if text in ('0', 'false', 'no', 'off'):
        return False
    return None

def _get_app_setting_value(key: str, default: Any=None, *, env_aliases: Sequence[str]=()) -> Any:
    settings = _read_app_settings_file_raw()
    if isinstance(settings, dict) and key in settings:
        return settings.get(key)
    for env_key in (key, *tuple(env_aliases or ())):
        try:
            if os.getenv(env_key) is not None:
                return os.getenv(env_key)
        except Exception:
            continue
    return default

def _get_app_setting_str(key: str, default: str='', *, env_aliases: Sequence[str]=()) -> str:
    value = _get_app_setting_value(key, default, env_aliases=env_aliases)
    text = str(value or '').strip()
    return text if text else str(default or '').strip()

def _get_app_setting_int(key: str, default: int, *, env_aliases: Sequence[str]=()) -> int:
    value = _get_app_setting_value(key, None, env_aliases=env_aliases)
    if value is None or str(value).strip() == '':
        return int(default)
    try:
        return int(str(value).strip())
    except Exception:
        return int(default)

def _get_app_setting_bool(key: str, default: bool, *, env_aliases: Sequence[str]=()) -> bool:
    parsed = _parse_boolish(_get_app_setting_value(key, None, env_aliases=env_aliases))
    return bool(parsed) if parsed is not None else bool(default)
APP_SETTINGS_BOOL_KEYS = {'FLASK_DEBUG', 'TRUST_X_FORWARDED_FOR', 'AUTH_RATE_LIMIT_ENABLED', 'REQUIRE_EMAIL_VERIFICATION'}
APP_SETTINGS_INT_KEYS = {'PORT', 'UPLOAD_MAX_MB', 'SMTP_PORT', 'SMTP_DEBUG_LEVEL', 'EMAIL_VERIFICATION_TTL_HOURS', 'EMAIL_RESEND_INTERVAL_SECS', 'PASSWORD_RESET_TOKEN_TTL_HOURS', 'PASSWORD_MIN_LENGTH', 'OPTIMIZE_MAX_ITEMS', 'SECONDARY_INTENT_TIMEOUT_SECS', 'AUTH_RATE_LIMIT_LOGIN_WINDOW_SECS', 'AUTH_RATE_LIMIT_LOGIN_MAX', 'AUTH_RATE_LIMIT_REGISTER_WINDOW_SECS', 'AUTH_RATE_LIMIT_REGISTER_MAX', 'AUTH_RATE_LIMIT_FORGOT_WINDOW_SECS', 'AUTH_RATE_LIMIT_FORGOT_MAX', 'AUTH_RATE_LIMIT_RESEND_WINDOW_SECS', 'AUTH_RATE_LIMIT_RESEND_MAX'}
APP_SETTINGS_LIST_OR_CSV_KEYS = {'UPLOAD_ALLOWED_EXT', 'ALLOWED_ORIGINS', 'BOOTSTRAP_ADMIN_EMAILS'}
APP_SETTINGS_STR_KEYS = {'DATABASE_URL', 'SECRET_KEY', 'FRONTEND_BASE_URL', 'EMAIL_VERIFICATION_URL', 'PASSWORD_RESET_URL', 'SMTP_SERVER', 'SMTP_USERNAME', 'SMTP_PASSWORD', 'SMTP_SENDER_NAME', 'EMAIL_FROM', 'EMAIL_VERIFICATION_SUBJECT', 'BOOTSTRAP_ADMIN_PASSWORD', 'TRUTH_ENRICH_WRAPPER'}
APP_SETTINGS_KNOWN_KEYS = APP_SETTINGS_BOOL_KEYS | APP_SETTINGS_INT_KEYS | APP_SETTINGS_LIST_OR_CSV_KEYS | APP_SETTINGS_STR_KEYS

def _normalize_csv_or_list(value: Any) -> Tuple[str, List[str]]:
    warnings: List[str] = []
    if value is None:
        return ('', warnings)
    if isinstance(value, list):
        parts = []
        for entry in value:
            if entry is None:
                continue
            text = str(entry).strip()
            if not text:
                continue
            parts.append(text)
        return (','.join(parts), warnings)
    text = str(value).strip()
    return (text, warnings)

def _validate_app_settings_patch(incoming: Dict[str, Any]) -> Tuple[Dict[str, Any], List[Dict[str, str]], List[str]]:
    """
    Validate and normalize an incoming settings patch.
    Returns: (normalized_patch, errors, warnings)
    """
    normalized: Dict[str, Any] = {}
    errors: List[Dict[str, str]] = []
    warnings: List[str] = []
    for raw_key, raw_value in (incoming or {}).items():
        key = str(raw_key or '').strip()
        if not key:
            continue
        if key not in APP_SETTINGS_KNOWN_KEYS:
            warnings.append(f'Unknown setting key: {key}')
            normalized[key] = raw_value
            continue
        if raw_value is None:
            normalized[key] = None
            continue
        if key in APP_SETTINGS_BOOL_KEYS:
            parsed = _parse_boolish(raw_value)
            if parsed is None:
                errors.append({'key': key, 'error': 'Expected boolean (true/false) value.'})
                continue
            normalized[key] = bool(parsed)
            continue
        if key in APP_SETTINGS_INT_KEYS:
            try:
                num = int(str(raw_value).strip())
            except Exception:
                errors.append({'key': key, 'error': 'Expected integer value.'})
                continue
            if key == 'PORT' and (not 1 <= num <= 65535):
                errors.append({'key': key, 'error': 'PORT must be between 1 and 65535.'})
                continue
            if key == 'SMTP_PORT' and (not 1 <= num <= 65535):
                errors.append({'key': key, 'error': 'SMTP_PORT must be between 1 and 65535.'})
                continue
            if key == 'UPLOAD_MAX_MB' and (not 1 <= num <= 2048):
                errors.append({'key': key, 'error': 'UPLOAD_MAX_MB must be between 1 and 2048.'})
                continue
            if key == 'PASSWORD_MIN_LENGTH' and (not 4 <= num <= 128):
                errors.append({'key': key, 'error': 'PASSWORD_MIN_LENGTH must be between 4 and 128.'})
                continue
            if key.endswith('_WINDOW_SECS') and num < 0:
                errors.append({'key': key, 'error': 'Window seconds must be >= 0.'})
                continue
            if key.endswith('_MAX') and num < 0:
                errors.append({'key': key, 'error': 'Max requests must be >= 0.'})
                continue
            normalized[key] = int(num)
            continue
        if key in APP_SETTINGS_LIST_OR_CSV_KEYS:
            csv, _ = _normalize_csv_or_list(raw_value)
            if key in ('UPLOAD_ALLOWED_EXT',):
                if isinstance(raw_value, list):
                    normalized[key] = [str(p).strip().lower() for p in raw_value if str(p).strip()]
                else:
                    normalized[key] = ','.join([p.strip().lower() for p in csv.split(',') if p.strip()])
            elif key in ('BOOTSTRAP_ADMIN_EMAILS',):
                if isinstance(raw_value, list):
                    normalized[key] = [str(p).strip().lower() for p in raw_value if str(p).strip()]
                else:
                    normalized[key] = ','.join([p.strip().lower() for p in csv.split(',') if p.strip()])
            elif key in ('ALLOWED_ORIGINS',):
                if isinstance(raw_value, list):
                    normalized[key] = [str(p).strip() for p in raw_value if str(p).strip()]
                else:
                    normalized[key] = ','.join([p.strip() for p in csv.split(',') if p.strip()])
            else:
                normalized[key] = raw_value
            continue
        text = str(raw_value)
        if key == 'FRONTEND_BASE_URL':
            normalized[key] = text.strip().rstrip('/')
        else:
            normalized[key] = text.strip()
    return (normalized, errors, warnings)

def _app_settings_sources_summary() -> Dict[str, Any]:
    settings = _read_app_settings_file_raw()
    file_keys = {str(k) for k in (settings or {}).keys()} if isinstance(settings, dict) else set()

    def pick(key: str, *, env_aliases: Sequence[str]=()) -> str:
        if key in file_keys:
            return 'file'
        for env_key in (key, *tuple(env_aliases or ())):
            try:
                if os.getenv(env_key) is not None:
                    return 'env'
            except Exception:
                continue
        return 'default'
    secret_key_source = pick('SECRET_KEY')
    if secret_key_source == 'default':
        try:
            if _secret_key_file_path().is_file():
                secret_key_source = 'instance_file'
            else:
                secret_key_source = 'generated'
        except Exception:
            secret_key_source = 'generated'
    return {'DATABASE_URL': pick('DATABASE_URL'), 'SECRET_KEY': secret_key_source, 'FRONTEND_BASE_URL': pick('FRONTEND_BASE_URL'), 'ALLOWED_ORIGINS': pick('ALLOWED_ORIGINS'), 'UPLOAD_MAX_MB': pick('UPLOAD_MAX_MB'), 'UPLOAD_ALLOWED_EXT': pick('UPLOAD_ALLOWED_EXT'), 'SMTP_SERVER': pick('SMTP_SERVER', env_aliases=('SMTP_HOST',)), 'SMTP_USERNAME': pick('SMTP_USERNAME', env_aliases=('SMTP_USER',)), 'SMTP_PASSWORD': pick('SMTP_PASSWORD'), 'EMAIL_FROM': pick('EMAIL_FROM'), 'REQUIRE_EMAIL_VERIFICATION': pick('REQUIRE_EMAIL_VERIFICATION'), 'BOOTSTRAP_ADMIN_EMAILS': pick('BOOTSTRAP_ADMIN_EMAILS'), 'BOOTSTRAP_ADMIN_PASSWORD': pick('BOOTSTRAP_ADMIN_PASSWORD'), 'TRUST_X_FORWARDED_FOR': pick('TRUST_X_FORWARDED_FOR'), 'AUTH_RATE_LIMIT_ENABLED': pick('AUTH_RATE_LIMIT_ENABLED'), 'OPTIMIZE_MAX_ITEMS': pick('OPTIMIZE_MAX_ITEMS')}

def _secret_key_file_path() -> Path:
    return Path(__file__).resolve().parents[1] / 'instance' / 'secret_key.txt'

def _get_or_create_secret_key() -> str:
    from_settings = _get_app_setting_str('SECRET_KEY', '')
    if from_settings:
        return from_settings
    path = _secret_key_file_path()
    try:
        if path.is_file():
            existing = path.read_text(encoding='utf-8', errors='ignore').strip()
            if existing:
                return existing
    except Exception:
        pass
    generated = secrets.token_urlsafe(48)
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(generated + '\n', encoding='utf-8')
    except Exception:
        pass
    return generated

def _snapshot_app_settings_baseline(*, allowed_origins_raw: Optional[str]=None) -> None:
    try:
        baseline: Dict[str, Any] = {}
        baseline['sqlalchemy_database_uri'] = str(app.config.get('SQLALCHEMY_DATABASE_URI') or '')
        try:
            baseline['secret_key_sha256'] = hashlib.sha256(str(app.config.get('SECRET_KEY') or '').encode('utf-8')).hexdigest()
        except Exception:
            baseline['secret_key_sha256'] = ''
        if allowed_origins_raw is not None:
            baseline['allowed_origins_raw'] = str(allowed_origins_raw or '')
        with APP_SETTINGS_BASELINE_LOCK:
            APP_SETTINGS_BASELINE.update(baseline)
    except Exception:
        return

def _restart_needed_against_baseline() -> Tuple[bool, List[str]]:
    reasons: List[str] = []
    desired_db = _get_app_setting_str('DATABASE_URL', '')
    desired_db = normalize_database_url(desired_db) if desired_db else None
    desired_db_uri = str(desired_db or '')
    desired_secret = _get_app_setting_str('SECRET_KEY', '')
    if not desired_secret:
        try:
            desired_secret = _secret_key_file_path().read_text(encoding='utf-8', errors='ignore').strip()
        except Exception:
            desired_secret = ''
    desired_secret_sha = ''
    try:
        desired_secret_sha = hashlib.sha256(str(desired_secret or '').encode('utf-8')).hexdigest()
    except Exception:
        desired_secret_sha = ''
    desired_allowed = _get_app_setting_value('ALLOWED_ORIGINS', None)
    if desired_allowed is None:
        desired_allowed = _get_app_setting_str('FRONTEND_BASE_URL', 'http://localhost:5173').rstrip('/')
    if isinstance(desired_allowed, list):
        desired_allowed = ','.join([str(o).strip() for o in desired_allowed if str(o).strip()])
    desired_allowed_raw = str(desired_allowed or '').strip()
    with APP_SETTINGS_BASELINE_LOCK:
        baseline_db = str(APP_SETTINGS_BASELINE.get('sqlalchemy_database_uri') or '')
        baseline_secret_sha = str(APP_SETTINGS_BASELINE.get('secret_key_sha256') or '')
        baseline_allowed = str(APP_SETTINGS_BASELINE.get('allowed_origins_raw') or '')
    if desired_db_uri and baseline_db and (desired_db_uri != baseline_db):
        reasons.append('DATABASE_URL')
    if desired_secret_sha and baseline_secret_sha and (desired_secret_sha != baseline_secret_sha):
        reasons.append('SECRET_KEY')
    if desired_allowed_raw and baseline_allowed and (desired_allowed_raw != baseline_allowed):
        reasons.append('ALLOWED_ORIGINS')
    return (bool(reasons), reasons)
app = Flask(__name__)
app.config['VISIO_SOURCE_CASES_PATH'] = os.environ.get('CALLFLOW_VISIO_SOURCE_CASES_PATH') or str(Path(__file__).resolve().parent / 'lab-data' / 'visio-source-cases' / 'catalogue.json')
if (walkthrough_review_path := os.environ.get('CALLFLOW_WALKTHROUGH_REVIEW_PATH')):
    from utils.walkthrough_review import install_walkthrough_reviews
    install_walkthrough_reviews(app, walkthrough_review_path, os.environ.get('CALLFLOW_WALKTHROUGH_REVIEW_SHA256'))
SHARED_PROJECTION_DIR = os.environ.get('CALLFLOW_SHARED_PROJECTION_DIR', '').strip()
if SHARED_PROJECTION_DIR:
    app.config['SHARED_PROJECTION_DIR'] = SHARED_PROJECTION_DIR
SHARED_CASE_CATALOG_PATH = os.environ.get('CALLFLOW_SHARED_CASE_CATALOG_PATH', '').strip()
if SHARED_CASE_CATALOG_PATH:
    app.config['SHARED_CASE_CATALOG_PATH'] = SHARED_CASE_CATALOG_PATH
CAPTURE_IMPORT_ROOT = os.environ.get('CALLFLOW_CAPTURE_IMPORT_DIR', '').strip()
if CAPTURE_IMPORT_ROOT:
    app.config['CAPTURE_IMPORT_ROOT'] = CAPTURE_IMPORT_ROOT
for _capture_ai_key in ('CAPTURE_DESCRIPTION_AI_UPSTREAM', 'CAPTURE_DESCRIPTION_AI_MODEL'):
    app.config[_capture_ai_key] = os.environ.get('CALLFLOW_' + _capture_ai_key, '').strip()
app.config['CAPTURE_DESCRIPTION_VERIFIED_ONLY'] = os.environ.get('CALLFLOW_CAPTURE_DESCRIPTION_VERIFIED_ONLY', '').strip() == '1'
_CALLFLOW_RUNTIME_DIR = os.environ.get('CALLFLOW_RUNTIME_DIR', '').strip()
AI_LOG_DIR = os.environ.get('CALLFLOW_LOG_DIR', '').strip()
if not AI_LOG_DIR and _CALLFLOW_RUNTIME_DIR:
    AI_LOG_DIR = os.path.join(_CALLFLOW_RUNTIME_DIR, 'logs')
AI_LOG_DIR = AI_LOG_DIR or os.path.join(os.path.dirname(__file__), 'logs')
UPLOAD_FOLDER = os.environ.get('CALLFLOW_UPLOAD_DIR', '').strip() or os.path.join(os.path.dirname(__file__), 'uploads')
SERVER_ROOT = Path(__file__).resolve().parent
DATA_PATH = os.path.join(os.path.dirname(__file__), 'messages.jsonl')
AI_DATA_PATH = os.path.join(os.path.dirname(__file__), 'messages_ai.jsonl')
AI_CUSTOM_DEFAULT_PATH = SERVER_ROOT / 'messages_custom.jsonl'
AI_CUSTOM_STORAGE_ROOT = SERVER_ROOT / 'runtime_data' / 'ai_custom'
AI_CUSTOM_DATA_PATH = str(AI_CUSTOM_DEFAULT_PATH)
DB_PATH = os.path.join(os.path.dirname(__file__), 'app.db')
PROJECT_ROOT = Path(__file__).resolve().parents[1]

def _ai_custom_path_has_parent_traversal(value: os.PathLike[str] | str) -> bool:
    """Reject raw ``..`` components before filesystem resolution can reinterpret them."""
    return any((component == '..' for component in os.fspath(value).replace('/', '\\').split('\\')))

def _ai_custom_path_is_link_or_reparse_point(path: Path) -> bool:
    """Return whether an existing path component redirects filesystem traversal."""
    try:
        if path.is_symlink():
            return True
        metadata = path.lstat()
    except (OSError, ValueError):
        return False
    reparse_flag = getattr(stat, 'FILE_ATTRIBUTE_REPARSE_POINT', 0)
    attributes = getattr(metadata, 'st_file_attributes', 0)
    return bool(reparse_flag and attributes & reparse_flag)

def _reject_ai_custom_reparse_ancestors(path: Path) -> None:
    """Fail closed on symlink/junction components, including a target file itself."""
    current = Path(os.path.abspath(os.fspath(path)))
    while True:
        if _ai_custom_path_is_link_or_reparse_point(current):
            raise ValueError(f'custom_messages_path_symlink_or_reparse_point:{current}')
        parent = current.parent
        if parent == current:
            return
        current = parent

def _reject_ai_custom_hardlink(path: Path) -> None:
    """Reject an existing queue file that aliases another file by inode."""
    try:
        metadata = path.stat()
    except (OSError, ValueError):
        return
    if stat.S_ISREG(metadata.st_mode) and int(getattr(metadata, 'st_nlink', 1) or 1) > 1:
        raise ValueError(f'custom_messages_path_hardlink:{path}')

def _path_is_within(candidate: Path, root: Path) -> bool:
    """Containment check that does not treat a shared string prefix as a child path."""
    try:
        candidate.relative_to(root)
        return True
    except ValueError:
        return False

def resolve_ai_custom_data_path(value: Any=None) -> Path:
    """Resolve the custom-message storage target under a strict non-L0 allowlist.

    The exact legacy queue file is retained for compatibility.  Every other
    target must be a JSONL file below ``runtime_data/ai_custom``.  This is a
    write-boundary function, so it rejects lexical parent traversal and every
    existing symlink or Windows junction rather than allowing ``resolve()`` to
    decide the target later.
    """
    if value is None:
        raw = ''
    elif isinstance(value, (str, os.PathLike)):
        raw_value = os.fspath(value)
        if not isinstance(raw_value, str):
            raise ValueError('custom_messages_path_invalid_type')
        raw = raw_value.strip()
    else:
        raise ValueError('custom_messages_path_invalid_type')
    if _ai_custom_path_has_parent_traversal(raw):
        raise ValueError('custom_messages_path_parent_traversal')
    requested = Path(raw) if raw else AI_CUSTOM_DEFAULT_PATH
    if requested.drive and (not requested.is_absolute()):
        raise ValueError('custom_messages_path_drive_relative')
    if not requested.is_absolute():
        requested = SERVER_ROOT / requested
    requested = Path(os.path.abspath(os.fspath(requested)))
    if is_canonical_l0_mutation_path(requested):
        raise ValueError('custom_messages_path_targets_canonical_l0')
    default_lexical = Path(os.path.abspath(os.fspath(AI_CUSTOM_DEFAULT_PATH)))
    storage_root_lexical = Path(os.path.abspath(os.fspath(AI_CUSTOM_STORAGE_ROOT)))
    is_default_target = requested == default_lexical
    is_runtime_target = _path_is_within(requested, storage_root_lexical)
    if not is_default_target and (not is_runtime_target):
        raise ValueError('custom_messages_path_outside_allowlisted_storage')
    if requested.suffix.lower() != '.jsonl':
        raise ValueError('custom_messages_path_requires_jsonl')
    _reject_ai_custom_reparse_ancestors(requested)
    _reject_ai_custom_hardlink(requested)
    if is_default_target:
        _reject_ai_custom_reparse_ancestors(default_lexical)
    else:
        _reject_ai_custom_reparse_ancestors(storage_root_lexical)
    try:
        resolved = requested.resolve(strict=False)
        default_resolved = default_lexical.resolve(strict=False)
        storage_root_resolved = storage_root_lexical.resolve(strict=False)
    except (OSError, RuntimeError) as exc:
        raise ValueError(f'custom_messages_path_unresolvable:{exc}') from exc
    if is_canonical_l0_mutation_path(resolved):
        raise ValueError('custom_messages_path_targets_canonical_l0')
    if is_default_target:
        if resolved != default_resolved:
            raise ValueError('custom_messages_path_default_resolution_mismatch')
    elif not _path_is_within(resolved, storage_root_resolved):
        raise ValueError('custom_messages_path_outside_allowlisted_storage')
    return resolved

def validate_ai_upstreams_runtime_configuration(document: Dict[str, Any]) -> None:
    """Reject a persisted runtime config that can redirect AI writes into L0."""
    runtime = document.get('runtime') if isinstance(document, dict) else None
    if not isinstance(runtime, dict):
        return
    for key in ('custom_messages_path', 'customMessagesPath'):
        if key in runtime:
            resolve_ai_custom_data_path(runtime.get(key))
DATABASE_URL = _get_app_setting_str('DATABASE_URL', '')
DATABASE_URL = DATABASE_URL or None
os.makedirs(UPLOAD_FOLDER, exist_ok=True)

def normalize_database_url(raw_url: Optional[str]) -> Optional[str]:
    """
    Normalize DATABASE_URL so it works regardless of the current working directory.

    Common pitfall (Windows): DATABASE_URL=sqlite:///backend/app.db works when started from
    repo root, but fails when started from backend/ because it resolves to backend/backend/app.db.
    """
    if not raw_url:
        return raw_url
    url = str(raw_url).strip()
    if not url:
        return None
    lower = url.lower()
    if not lower.startswith('sqlite:///'):
        return url
    remainder = url[len('sqlite:///'):]
    if remainder == ':memory:' or not remainder:
        return url
    path_part, query = (remainder.split('?', 1) + [None])[:2]
    path_part = (path_part or '').strip()
    if not path_part:
        return url
    if path_part.startswith('/') or re.match('^[A-Za-z]:[\\\\/]', path_part):
        return url
    absolute_path = (PROJECT_ROOT / path_part).resolve()
    normalized = f'sqlite:///{absolute_path.as_posix()}'
    if query:
        normalized = f'{normalized}?{query}'
    return normalized
if DATABASE_URL:
    app.config['SQLALCHEMY_DATABASE_URI'] = normalize_database_url(DATABASE_URL)
else:
    app.config['SQLALCHEMY_DATABASE_URI'] = f'sqlite:///{DB_PATH}'
app.config['SQLALCHEMY_TRACK_MODIFICATIONS'] = False
app.config['SECRET_KEY'] = _get_or_create_secret_key()
_snapshot_app_settings_baseline()
db.init_app(app)
from utils.content_access import install_content_boundary
install_content_boundary(app)
bcrypt = Bcrypt(app)
AI_ENGINE_MUTEX = threading.Lock()
TRUST_X_FORWARDED_FOR = _get_app_setting_bool('TRUST_X_FORWARDED_FOR', False)
AI_DUMP_PAYLOADS = False
AI_DUMP_PAYLOAD_MAX_FILES = 20
AI_LOG_REQUESTS = True
AI_LOG_MAX_CHARS = 0
AI_LOG_MAX_BYTES = 200 * 1024 * 1024
AI_LOG_MAX_FILES = 50
AI_ERROR_LOG_MAX_BYTES = 50 * 1024 * 1024
AI_ERROR_LOG_MAX_FILES = 20

def maybe_dump_ai_payload(body: dict, *, prefix: str, suffix: str) -> None:
    if not AI_DUMP_PAYLOADS:
        return
    try:
        debug_dir = AI_LOG_DIR
        os.makedirs(debug_dir, exist_ok=True)
        safe_prefix = re.sub('[^A-Za-z0-9_.-]+', '_', prefix or 'ai')
        safe_suffix = re.sub('[^A-Za-z0-9_.-]+', '_', suffix or str(int(time.time())))
        fname = os.path.join(debug_dir, f'{safe_prefix}_{safe_suffix}.json')
        with open(fname, 'w', encoding='utf-8') as handle:
            json.dump(body, handle, ensure_ascii=False, indent=2)
        if AI_DUMP_PAYLOAD_MAX_FILES <= 0:
            return
        candidates = glob.glob(os.path.join(debug_dir, 'ai_payload_*.json'))
        candidates.extend(glob.glob(os.path.join(debug_dir, 'ai_payload_attempt*.json')))
        candidates.extend(glob.glob(os.path.join(debug_dir, f'{safe_prefix}_*.json')))
        candidates = sorted(set(candidates), key=lambda path: os.path.getmtime(path), reverse=True)
        for old_path in candidates[AI_DUMP_PAYLOAD_MAX_FILES:]:
            try:
                os.remove(old_path)
            except OSError:
                pass
    except Exception:
        return

def reload_ai_engine_locked():
    """
    Reload the AI engine and lookup. Caller must hold AI_ENGINE_MUTEX.
    """
    global ai_engine, MESSAGE_LOOKUP, AI_CUSTOM_DATA_PATH
    AI_CUSTOM_DATA_PATH = str(resolve_ai_custom_data_path(AI_CUSTOM_DATA_PATH))
    ai_engine = AIEngine(DATA_PATH, ai_path=AI_DATA_PATH, custom_path=AI_CUSTOM_DATA_PATH)
    MESSAGE_LOOKUP = build_message_lookup()

def reload_ai_engine():
    with AI_ENGINE_MUTEX:
        reload_ai_engine_locked()

def ensure_schema_upgrades():
    with app.app_context():
        db.create_all()
        from utils.case_persistence import ensure_case_persistence_schema
        ensure_case_persistence_schema(db.engine)
        try:
            if getattr(db.engine.dialect, 'name', None) != 'sqlite':
                return
        except Exception:
            return

        def inspect_columns(table: str) -> set[str]:
            try:
                result = db.session.execute(text(f'PRAGMA table_info({table})')).fetchall()
                return {row[1] for row in result}
            except Exception as exc:
                app.logger.warning('Failed to inspect %s schema: %s', table, exc)
                return set()

        def ensure_columns(table: str, required: Dict[str, str]) -> None:
            existing = inspect_columns(table)
            for column_name, column_type in required.items():
                if column_name in existing:
                    continue
                try:
                    db.session.execute(text(f'ALTER TABLE {table} ADD COLUMN {column_name} {column_type}'))
                    db.session.commit()
                except Exception as exc:
                    db.session.rollback()
                    app.logger.warning('Failed to add column %s to %s: %s', column_name, table, exc)
        chat_required = {'context_snapshot': 'TEXT', 'preview_snapshot': 'TEXT', 'control_json': 'TEXT', 'session_summary': 'TEXT', 'history_summary': 'TEXT', 'focus_summary': 'TEXT', 'focus_ie': 'TEXT', 'attachments': 'TEXT', 'attachment_summary': 'TEXT', 'message_data': 'TEXT', 'sequence_number': 'INTEGER', 'client_timestamp': 'BIGINT'}
        ensure_columns('chat_messages', chat_required)
        preview_required = {'natural_language': 'TEXT', 'source': "VARCHAR(32) NOT NULL DEFAULT 'chat'", 'source_message_id': 'VARCHAR(128)', 'source_message_index': 'INTEGER', 'attachments': 'TEXT', 'ie_suggestions': 'TEXT', 'clarifying_questions': 'TEXT', 'meta_payload': 'TEXT', 'client_created_at': 'VARCHAR(64)'}
        ensure_columns('ai_preview_history', preview_required)
        convo_required = {'title': 'VARCHAR(160)', 'summary': 'TEXT', 'last_message_at': 'DATETIME', 'last_intent': 'VARCHAR(32)', 'message_count': 'INTEGER NOT NULL DEFAULT 0', 'is_archived': 'BOOLEAN NOT NULL DEFAULT 0', 'created_at': 'DATETIME', 'updated_at': 'DATETIME'}
        ensure_columns('ai_conversations', convo_required)
        pending_required = {'auth_header': 'TEXT', 'status': "VARCHAR(32) NOT NULL DEFAULT 'pending'", 'attempt_count': 'INTEGER NOT NULL DEFAULT 0', 'last_error': 'TEXT', 'last_attempt_at': 'DATETIME', 'created_at': 'DATETIME', 'updated_at': 'DATETIME'}
        ensure_columns('pending_generations', pending_required)
        ai_upstream_minute_required = {'elapsed_sum_ms': 'INTEGER NOT NULL DEFAULT 0', 'elapsed_count': 'INTEGER NOT NULL DEFAULT 0'}
        ensure_columns('ai_upstream_minute_stats', ai_upstream_minute_required)
        user_required = {'password_changed_at': 'DATETIME'}
        ensure_columns('user', user_required)
ensure_schema_upgrades()

def utcnow() -> datetime.datetime:
    return datetime.datetime.now(datetime.timezone.utc).replace(tzinfo=None)

def issue_jwt_for_user_id(user_id: int, *, ttl_hours: int=24) -> str:
    token = jwt.encode({'user_id': int(user_id), 'iat': utcnow(), 'exp': utcnow() + datetime.timedelta(hours=ttl_hours)}, app.config['SECRET_KEY'], algorithm='HS256')
    if isinstance(token, bytes):
        return token.decode('utf-8')
    return token

def _extract_request_token() -> Optional[str]:
    auth_header = request.headers.get('Authorization', '')
    if auth_header.startswith('Bearer '):
        return auth_header.split(' ', 1)[1]
    return None

def _decode_user_from_request() -> User:
    token = _extract_request_token()
    if not token:
        raise ValueError('Token is missing!')
    data = jwt.decode(token, app.config['SECRET_KEY'], algorithms=['HS256'])
    user = User.query.filter_by(id=data['user_id']).first()
    if not user:
        raise ValueError('User not found')
    if user.password_changed_at and data.get('iat'):
        issued_at = datetime.datetime.utcfromtimestamp(data['iat'])
        if issued_at < user.password_changed_at:
            raise ValueError('Token revoked due to password change')
    return user

def resolve_optional_user() -> Optional[User]:
    try:
        return _decode_user_from_request()
    except Exception:
        return None
AI_GENERATION_MUTEX = threading.Lock()
_AI_GENERATION_ACTIVE: Optional[Dict[str, Any]] = None
AI_CUSTOM_GENERATION_MUTEX = threading.Lock()
_AI_CUSTOM_GENERATION_IN_FLIGHT = 0

def _effective_default_ai_concurrency_cap() -> int:
    """
    Caps default-mode concurrency (in-flight requests) to avoid overload when many upstreams exist.

    - Default is 4 (experience-oriented but safe).
    - If routing.server_rate_limit_scale_cap is set (>0), it is reused as the cap to avoid introducing a new knob.
    """
    cap = 4
    try:
        routing, overrides = _read_ai_routing_from_file()
        if overrides.get('server_rate_limit_scale_cap'):
            parsed = _parse_non_negative_int(routing.get('server_rate_limit_scale_cap'))
            if parsed is not None and int(parsed) > 0:
                cap = int(parsed)
    except Exception:
        pass
    return max(1, int(cap))

def _effective_default_ai_concurrency_limit() -> int:
    """
    Returns the effective default-mode concurrency limit.

    - 0 when no upstreams are configured (so UI can show "not configured").
    - Otherwise scales with *available* upstreams, capped, and never below 1.
    """
    ensure_ai_upstream_dynamic_loaded()
    try:
        with AI_UPSTREAM_LOCK:
            upstreams = list(getattr(AI_UPSTREAM_POOL, 'upstreams', None) or [])
            health = dict(getattr(AI_UPSTREAM_POOL, 'health', None) or {})
    except Exception:
        upstreams = []
        health = {}
    total = 0
    available = 0
    now = time.time()
    for up in upstreams:
        if not up or not getattr(up, 'name', None):
            continue
        total += 1
        h = health.get(up.name)
        if not h:
            available += 1
            continue
        if bool(getattr(h, 'disabled', False)):
            continue
        if float(getattr(h, 'cooldown_until_epoch', 0.0) or 0.0) > now:
            continue
        available += 1
    if total <= 0:
        return 0
    if available <= 0:
        return 1
    cap = _effective_default_ai_concurrency_cap()
    return max(1, min(int(available), int(cap)))

def acquire_ai_generation_slot(user: Optional[User]) -> Tuple[bool, Optional[Dict[str, Any]]]:
    global _AI_GENERATION_ACTIVE
    limit = _effective_default_ai_concurrency_limit()
    if limit <= 0:
        return (True, {'enabled': False, 'limit': 0, 'in_flight': 0})
    with AI_GENERATION_MUTEX:
        active = dict(_AI_GENERATION_ACTIVE) if isinstance(_AI_GENERATION_ACTIVE, dict) else {}
        in_flight = int(active.get('in_flight') or 0)
        if in_flight >= limit:
            return (False, {'enabled': True, 'limit': int(limit), 'in_flight': int(in_flight), 'user_id': active.get('user_id'), 'email': active.get('email'), 'started_at': active.get('started_at')})
        started_at = float(active.get('started_at') or 0.0) if in_flight > 0 else 0.0
        if started_at <= 0:
            started_at = time.time()
        _AI_GENERATION_ACTIVE = {'enabled': True, 'limit': int(limit), 'in_flight': int(in_flight + 1), 'user_id': getattr(user, 'id', None), 'email': getattr(user, 'email', None), 'started_at': started_at}
        return (True, dict(_AI_GENERATION_ACTIVE))

def release_ai_generation_slot():
    global _AI_GENERATION_ACTIVE
    with AI_GENERATION_MUTEX:
        if not isinstance(_AI_GENERATION_ACTIVE, dict):
            _AI_GENERATION_ACTIVE = None
            return
        in_flight = max(0, int(_AI_GENERATION_ACTIVE.get('in_flight') or 0) - 1)
        if in_flight <= 0:
            _AI_GENERATION_ACTIVE = None
            return
        _AI_GENERATION_ACTIVE['in_flight'] = int(in_flight)

def _default_ai_busy_message(active_info: Optional[Dict[str, Any]]) -> str:
    limit = int((active_info or {}).get('limit') or 0)
    in_flight = int((active_info or {}).get('in_flight') or 0)
    started_at = (active_info or {}).get('started_at') or time.time()
    try:
        wait_secs = max(0, int(time.time() - float(started_at or time.time())))
    except Exception:
        wait_secs = 0
    occupant_label = f"ID {(active_info or {}).get('user_id') or 'unknown'}"
    if limit > 1:
        elapsed = f' ({wait_secs}s elapsed)' if wait_secs else ''
        return f'Default AI is busy ({in_flight}/{limit}){elapsed}. Please try again shortly.'
    return f'Another AI request is already running ({occupant_label}, {wait_secs}s elapsed). Please try again shortly.'

def acquire_custom_ai_generation_slot(user: Optional[User]) -> Tuple[bool, Dict[str, Any]]:
    limit = int(globals().get('AI_CUSTOM_MAX_IN_FLIGHT', 0) or 0)
    if limit <= 0:
        return (True, {'enabled': False, 'limit': 0, 'in_flight': 0})
    global _AI_CUSTOM_GENERATION_IN_FLIGHT
    with AI_CUSTOM_GENERATION_MUTEX:
        if _AI_CUSTOM_GENERATION_IN_FLIGHT >= limit:
            return (False, {'enabled': True, 'limit': limit, 'in_flight': _AI_CUSTOM_GENERATION_IN_FLIGHT})
        _AI_CUSTOM_GENERATION_IN_FLIGHT += 1
        return (True, {'enabled': True, 'limit': limit, 'in_flight': _AI_CUSTOM_GENERATION_IN_FLIGHT, 'user_id': getattr(user, 'id', None), 'email': getattr(user, 'email', None), 'started_at': time.time()})

def release_custom_ai_generation_slot():
    limit = int(globals().get('AI_CUSTOM_MAX_IN_FLIGHT', 0) or 0)
    if limit <= 0:
        return
    global _AI_CUSTOM_GENERATION_IN_FLIGHT
    with AI_CUSTOM_GENERATION_MUTEX:
        if _AI_CUSTOM_GENERATION_IN_FLIGHT > 0:
            _AI_CUSTOM_GENERATION_IN_FLIGHT -= 1

def token_required(f):

    @wraps(f)
    def decorated(*args, **kwargs):
        try:
            current_user = _decode_user_from_request()
            if has_request_context():
                g.auth_user_id = getattr(current_user, 'id', None)
                g.auth_user_email = getattr(current_user, 'email', None)
        except ValueError as err:
            return (jsonify({'message': str(err)}), 401)
        except Exception as exc:
            return (jsonify({'message': 'Token is invalid!', 'error': 'Token is invalid'}), 401)
        return f(current_user, *args, **kwargs)
    return decorated
MAX_FILE_MB = int(_get_app_setting_int('UPLOAD_MAX_MB', 50))
app.config['MAX_CONTENT_LENGTH'] = MAX_FILE_MB * 1024 * 1024
_upload_allowed_ext_raw = _get_app_setting_value('UPLOAD_ALLOWED_EXT', 'png,jpg,jpeg,bmp')
if isinstance(_upload_allowed_ext_raw, list):
    _upload_allowed_ext_parts = [str(p).strip() for p in _upload_allowed_ext_raw if str(p).strip()]
else:
    _upload_allowed_ext_parts = [p.strip() for p in str(_upload_allowed_ext_raw or '').split(',') if p.strip()]
ALLOWED_EXTENSIONS = {ext.strip().lower() for ext in _upload_allowed_ext_parts if ext.strip()}
AI_STREAM = True
AI_UPSTREAM_POOL = AIUpstreamPool(tuple(), strategy='priority', quota_cooldown_secs=300, error_cooldown_secs=30, quota_cooldown_max_secs=1800, error_cooldown_max_secs=1800)
DEFAULT_AI_UPSTREAM_URLS = default_upstream_urls(AI_UPSTREAM_POOL)
DEFAULT_AI_UPSTREAM_KEYS = default_upstream_keys(AI_UPSTREAM_POOL)
DEFAULT_AI_UPSTREAM_KEY_SET = {str(k).strip() for k in DEFAULT_AI_UPSTREAM_KEYS if str(k).strip()}
AI_UPSTREAM_LOCK = threading.Lock()
AI_UPSTREAM_BACKOFF_EXPONENT_CAP = 6
AI_UPSTREAM_RETRY_AFTER_FLOOR_SECS = 1
AI_UPSTREAM_HEALTH_SCORE_ENABLED = False
AI_UPSTREAM_HEALTH_PENALTY_WEIGHT = 100.0
AI_UPSTREAM_HEALTH_WINDOW_MINS = 30
AI_UPSTREAM_HEALTH_MIN_CALLS = 6
AI_UPSTREAM_PREFLIGHT_ENABLED = True
AI_UPSTREAM_PREFLIGHT_INTERVAL_SECS = 7200
AI_UPSTREAM_PREFLIGHT_MODELS_RAW = ''
AI_UPSTREAM_PREFLIGHT_PROBE_ENABLED = True
AI_UPSTREAM_PREFLIGHT_PROBE_PROMPT = 'Reply with exactly: pong'
AI_UPSTREAM_PREFLIGHT_PROBE_TIMEOUT_SECS = 20
AI_UPSTREAM_PREFLIGHT_PROBE_MAX_TOKENS = 4
AI_UPSTREAM_PREFLIGHT_PROBE_MAX_MODELS = 1
AI_UPSTREAM_MODEL_HEALTH_ENABLED = bool(AI_UPSTREAM_HEALTH_SCORE_ENABLED)
AI_UPSTREAM_MODEL_HEALTH_WINDOW_MINS = int(AI_UPSTREAM_HEALTH_WINDOW_MINS)
AI_UPSTREAM_MODEL_HEALTH_MIN_CALLS = int(AI_UPSTREAM_HEALTH_MIN_CALLS)
AI_UPSTREAM_MODEL_HEALTH_LATENCY_WEIGHT = 0.0
AI_UPSTREAM_MODEL_HEALTH_PROFILE = ''
AI_UPSTREAM_MODEL_HEALTH_TTL_SECS = 30
DEFAULT_ALLOWED_AI_MODELS = ('gpt-5.2', 'gpt-5.1', 'gpt-5', 'claude-sonnet-4-5', 'claude-opus-4-5', 'gemini-3-pro-high', 'gemini-2.5-pro-1m', 'gemini-3-flash-preview')
AI_ALLOWED_MODELS_RAW = ''
AI_MAX_MODEL_CANDIDATES_PER_UPSTREAM = 4

def _model_key_variants(raw: str) -> set[str]:
    value = str(raw or '').strip().lower()
    if not value:
        return set()
    tail = value.split('/')[-1].split(':')[0]
    variants: set[str] = set()
    for src in (value, tail):
        if not src:
            continue
        variants.add(src)
        variants.add(src.replace('-', ''))
        variants.add(src.replace('.', ''))
        variants.add(src.replace('_', ''))
        variants.add(src.replace('-', '').replace('.', '').replace('_', ''))
        variants.add(re.sub('[^a-z0-9]+', '', src))
    return {v for v in variants if v}

def parse_allowed_ai_models(raw: Optional[str]) -> Tuple[Tuple[str, ...], Dict[str, str]]:
    parts = [p.strip() for p in str(raw or '').split(',') if p.strip()]
    models = parts or list(DEFAULT_ALLOWED_AI_MODELS)
    out: List[str] = []
    lookup: Dict[str, str] = {}
    for m in models:
        canon = str(m).strip()
        if not canon:
            continue
        key = canon.lower()
        if key in lookup:
            continue
        out.append(canon)
        lookup[key] = canon
    for canon in out:
        for variant in _model_key_variants(canon):
            lookup.setdefault(variant, canon)
    if not out:
        out = list(DEFAULT_ALLOWED_AI_MODELS)
        lookup = {m.lower(): m for m in out}
    return (tuple(out), lookup)
ALLOWED_AI_MODELS, ALLOWED_AI_MODELS_LOOKUP = parse_allowed_ai_models(AI_ALLOWED_MODELS_RAW)
PREFERRED_AI_MODELS_HINT = list(ALLOWED_AI_MODELS)
AI_TIMEOUT_SECS = 300
AI_MAX_RETRY = 3
AI_THREE_STAGE_ENABLED = True
AI_INTENT_ROUTER_V2 = True
DEFAULT_AI_POOL_CONNECT_TIMEOUT_SECS = 10
DEFAULT_AI_POOL_UPSTREAM_TIMEOUT_SECS = 120
RATE_LIMIT_WINDOW_SECS = 300
RATE_LIMIT_MAX_REQUESTS = 20
AI_CUSTOM_MAX_IN_FLIGHT = 8
RATE_LIMIT_BUCKETS: Dict[str, deque] = defaultdict(deque)
RATE_LIMIT_LOCK = threading.Lock()
HOST_RATE_LIMIT_CAPS: Dict[str, Tuple[int, float]] = {}
HOST_RATE_LIMIT_LOCK = threading.Lock()
DEFAULT_SERVER_RATE_LIMIT_WINDOW_SECS = 0
DEFAULT_SERVER_RATE_LIMIT_MAX_REQUESTS = 0
DEFAULT_SERVER_RATE_LIMIT_SCALE_BY_AVAILABLE_UPSTREAMS = True
DEFAULT_SERVER_RATE_LIMIT_SCALE_CAP = 8
AI_MODEL_MAP_LOCK = threading.Lock()
AI_MODEL_MAP_STATE: Dict[str, Any] = {'mtime': None, 'canonical_models': ALLOWED_AI_MODELS, 'lookup': ALLOWED_AI_MODELS_LOOKUP, 'mappings': {}, 'updated_at': None}
AI_PREFLIGHT_LOCK = threading.Lock()
AI_PREFLIGHT_STATE: Dict[str, Any] = {'running': False, 'last_run_at': None, 'last_success_at': None, 'last_error': None, 'last_duration_ms': None, 'upstream_count': 0, 'ok_count': 0, 'models_count': 0, 'last_source': None}
AI_UPSTREAM_FILE_STATE: Dict[str, Any] = {'mtime': None}
AI_INVALID_PAYLOAD_COOLDOWN_SECS = 600
AI_UPSTREAM_HARD_ERROR_COOLDOWN_SECS = 600
AI_UPSTREAM_NOT_IMPLEMENTED_COOLDOWN_SECS = 3600
AI_UPSTREAM_AUTH_QUARANTINE_MAX_SECS = 6 * 3600
AI_UPSTREAM_HTML_QUARANTINE_MAX_SECS = 2 * 3600
AI_UPSTREAM_FORBIDDEN_QUARANTINE_MAX_SECS = 24 * 3600
AI_UPSTREAM_RESPONSES_UNSUPPORTED_TTL_SECS = 7 * 24 * 3600
AI_UPSTREAM_CHAT_UNSUPPORTED_TTL_SECS = 7 * 24 * 3600
UPSTREAM_ENDPOINT_CAP_LOCK = threading.Lock()
UPSTREAM_NO_RESPONSES_UNTIL: Dict[str, float] = {}
UPSTREAM_NO_CHAT_UNTIL: Dict[str, float] = {}
ENTRY_POINT_RATE_LIMITS: Dict[str, Dict[str, int]] = {'ie_drawer': {'window': 90, 'max_requests': 6}, 'preview_selection': {'window': 180, 'max_requests': 5}, 'workspace_toolbar': {'window': int(RATE_LIMIT_WINDOW_SECS), 'max_requests': int(RATE_LIMIT_MAX_REQUESTS)}}
PENDING_GENERATION_MAX_ATTEMPTS = 3
PENDING_GENERATION_RETRY_SECS = 30
PENDING_GENERATION_COOLDOWN_SECS = 20
PENDING_GENERATION_ENDPOINT = 'http://127.0.0.1:5001/api/ai/generate'
QUEUE_BEACON_MAX_MESSAGES = 25
_pending_worker_thread: Optional[threading.Thread] = None
_pending_worker_lock = threading.Lock()
_preflight_worker_thread: Optional[threading.Thread] = None
_preflight_worker_lock = threading.Lock()
TRUTH_REVIEW_LOCK = threading.Lock()
TRUTH_REVIEW_QUEUE: deque = deque()
TRUTH_REVIEW_JOBS: Dict[str, Dict[str, Any]] = {}
_truth_review_worker_thread: Optional[threading.Thread] = None
_truth_review_worker_lock = threading.Lock()
TRUTH_REVIEW_POLL_SECS = 2
_TRUTH_QUALITY_MODULE: Optional[Any] = None

def _load_truth_quality_module() -> Optional[Any]:
    global _TRUTH_QUALITY_MODULE
    if _TRUTH_QUALITY_MODULE is not None:
        return _TRUTH_QUALITY_MODULE
    try:
        scripts_dir = Path(__file__).resolve().parents[1] / 'scripts'
        module_path = scripts_dir / 'truth_quality_check.py'
        if not module_path.exists():
            return None
        spec = importlib.util.spec_from_file_location('truth_quality_check', str(module_path))
        if spec is None or spec.loader is None:
            return None
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        _TRUTH_QUALITY_MODULE = mod
        return mod
    except Exception:
        return None

def _truth_quality_issues(obj: Dict[str, Any], *, mode: str='strict') -> List[Dict[str, Any]]:
    mod = _load_truth_quality_module()
    if not mod:
        return []
    try:
        issues = mod.check_record(obj, mode=str(mode))
    except Exception:
        return []
    out: List[Dict[str, Any]] = []
    for iss in issues or []:
        if not hasattr(iss, '__dict__'):
            continue
        d = dict(getattr(iss, '__dict__', {}) or {})
        severity = str(d.get('severity') or '').strip().upper()
        if severity:
            d['severity'] = severity
        out.append(d)
    return out

def _extract_json_array_payload(text: str) -> Optional[str]:
    if not text:
        return None
    fenced = None
    if '```' in text:
        match = re.search('```json([\\s\\S]*?)```', text, re.IGNORECASE)
        if match:
            fenced = match.group(1).strip()
    if fenced:
        return fenced
    trimmed = text.strip()
    if trimmed.startswith('[') and trimmed.endswith(']'):
        return trimmed
    first = trimmed.find('[')
    last = trimmed.rfind(']')
    if first != -1 and last > first:
        return trimmed[first:last + 1]
    return None

def _json_pointer_tokens(path: str) -> List[str]:
    raw = str(path or '')
    if raw == '' or raw == '/':
        return []
    if not raw.startswith('/'):
        raise ValueError('json_pointer_must_start_with_slash')
    parts = raw.lstrip('/').split('/')
    return [p.replace('~1', '/').replace('~0', '~') for p in parts]

def _apply_json_patch(doc: Any, patch: Dict[str, Any]) -> Tuple[Any, Dict[str, Any]]:
    op = str(patch.get('op') or '').strip()
    path = str(patch.get('path') or '')
    tokens = _json_pointer_tokens(path)
    parent = doc
    for key in tokens[:-1]:
        if isinstance(parent, dict):
            if key not in parent or parent[key] is None:
                parent[key] = {}
            parent = parent[key]
        elif isinstance(parent, list):
            idx = int(key)
            while len(parent) <= idx:
                parent.append({})
            if parent[idx] is None:
                parent[idx] = {}
            parent = parent[idx]
        else:
            raise ValueError('patch_path_invalid')
    last = tokens[-1] if tokens else ''
    before = None
    if op in ('add', 'replace'):
        value = patch.get('value')
        if tokens == []:
            before = doc
            doc = value
        elif isinstance(parent, dict):
            before = parent.get(last)
            parent[last] = value
        elif isinstance(parent, list):
            idx = int(last)
            before = parent[idx] if 0 <= idx < len(parent) else None
            if op == 'add' and idx == len(parent):
                parent.append(value)
            else:
                while len(parent) <= idx:
                    parent.append(None)
                parent[idx] = value
        else:
            raise ValueError('patch_parent_invalid')
        return (doc, {'op': op, 'path': path, 'before': before, 'after': value})
    if op == 'remove':
        if tokens == []:
            before = doc
            doc = None
        elif isinstance(parent, dict):
            before = parent.get(last)
            parent.pop(last, None)
        elif isinstance(parent, list):
            idx = int(last)
            before = parent[idx] if 0 <= idx < len(parent) else None
            if 0 <= idx < len(parent):
                parent.pop(idx)
        else:
            raise ValueError('patch_parent_invalid')
        return (doc, {'op': op, 'path': path, 'before': before, 'after': None})
    raise ValueError('unsupported_patch_op')
TRUTH_REVIEW_ALLOWED_PREFIXES_DEFAULT = ('/doc', '/ie_dict')

def _truth_review_patch_allowed(path: str, *, allow_structural: bool) -> bool:
    p = str(path or '')
    if not p.startswith('/'):
        return False
    if p.startswith('/doc'):
        return True
    if not p.startswith('/ie_dict/'):
        return False
    if re.match('^/ie_dict/[^/]+/(doc|explain|constraints)(?:/|$)', p):
        return True
    if re.match('^/ie_dict/[^/]+/(format|len|default|example|enum|enum_doc)$', p):
        return True
    if allow_structural:
        if p.startswith('/primary_ref') or p.startswith('/ie_tree'):
            return True
    return False

def _truth_review_llm_patches(*, obj: Dict[str, Any], issues: List[Dict[str, Any]], allow_structural: bool) -> Tuple[List[Dict[str, Any]], Dict[str, Any]]:
    sys_prompt = 'You are a strict JSON Patch editor for telecom truth records.\nReturn ONLY a JSON array of patches (no code fences, no commentary).\nGoal: fix the provided truth_quality issues without changing the message identity (id/family/protocol/from/to/type/message/operation).\nAllowed patch paths:\n- /doc/*\n- /ie_dict/<anchor>/(doc|explain|constraints)/*\n- optionally legacy cleanup: /ie_dict/<anchor>/(format|len|default|example|enum|enum_doc)\n' + ('- manual structural mode: /primary_ref/* and /ie_tree/*\n' if allow_structural else '') + 'Do not invent new messages or rewrite the protocol/message. Prefer minimal changes.\n' + 'IE guidance:\n' + '- If you see IE.TREE_CONTAINER_LEAF: that $ref is container-like but appears as a leaf; expand it by adding children[] in /ie_tree and matching /ie_dict anchors. Container nodes do NOT need a default/example value.\n' + '- If you see IE.LEAF_HINT_MISSING: for that leaf IE, set constraints.example (or constraints.default) to a small, valid example consistent with constraints.format/len/enum.\n'
    task = {'object': obj, 'issues': issues, 'allow_structural': bool(allow_structural)}
    messages = [{'role': 'system', 'content': sys_prompt}, {'role': 'user', 'content': json.dumps(task, ensure_ascii=False)}]
    payload = {'messages': messages, 'temperature': 0.2, 'top_p': 1.0, 'stream': False}
    with AI_GENERATION_MUTEX:
        resp = forward_to_llm(payload, None, False)
    parsed = safe_json_object_from_response(resp)
    assistant_text = extract_assistant_text(parsed) if isinstance(parsed, dict) else ''
    block = _extract_json_array_payload(assistant_text or '')
    raw_info = {'assistant_chars': len(assistant_text or ''), 'assistant_head': (assistant_text or '')[:300]}
    if not block:
        return ([], {'error': 'no_json_array', **raw_info})
    try:
        patches = json.loads(block)
    except Exception as exc:
        return ([], {'error': 'json_parse_failed', 'message': str(exc), **raw_info})
    if not isinstance(patches, list):
        return ([], {'error': 'not_array', **raw_info})
    kept: List[Dict[str, Any]] = []
    dropped: List[Dict[str, Any]] = []
    for p in patches:
        if not isinstance(p, dict):
            dropped.append({'reason': 'not_object', 'patch': p})
            continue
        path = str(p.get('path') or '')
        if _truth_review_patch_allowed(path, allow_structural=allow_structural):
            kept.append(p)
        else:
            dropped.append({'reason': 'path_not_allowed', 'patch': p})
    return (kept, {'dropped': dropped, 'raw': raw_info})

def _truth_review_job_root(job_id: str) -> Path:
    base = Path(__file__).resolve().parent / 'logs' / 'truth_review_jobs'
    base.mkdir(parents=True, exist_ok=True)
    jid = secure_filename(str(job_id or '').strip()) or 'job'
    root = base / jid
    root.mkdir(parents=True, exist_ok=True)
    return root

def _truth_review_safe_name(value: str) -> str:
    s = secure_filename(str(value or '').strip())
    if not s:
        s = 'record'
    if len(s) > 120:
        s = s[:120]
    try:
        digest = hashlib.sha256(str(value or '').encode('utf-8', 'replace')).hexdigest()[:8]
    except Exception:
        digest = uuid.uuid4().hex[:8]
    return f'{s}_{digest}'

def _truth_review_write_job_snapshot(job_id: str, job: Dict[str, Any]) -> None:
    try:
        job_root = _truth_review_job_root(job_id)
        (job_root / 'job.json').write_text(json.dumps(job, ensure_ascii=False, indent=2), encoding='utf-8')
    except Exception:
        return

def _truth_review_job_root_rel(job_id: str) -> str:
    jid = secure_filename(str(job_id or '').strip()) or 'job'
    return f'logs/truth_review_jobs/{jid}'

def _truth_review_severity_counts(issues: List[Dict[str, Any]]) -> Dict[str, int]:
    counts: Dict[str, int] = {}
    for iss in issues or []:
        sev = str((iss or {}).get('severity') or '').strip().upper() or 'UNKNOWN'
        counts[sev] = counts.get(sev, 0) + 1
    return counts

def _truth_review_score(counts: Dict[str, int]) -> int:
    """
    Lower is better.
    P0 dominates (safety), then P1, then P2.
    """
    p0 = int(counts.get('P0', 0) or 0)
    p1 = int(counts.get('P1', 0) or 0)
    p2 = int(counts.get('P2', 0) or 0)
    return p0 * 1000000 + p1 * 1000 + p2

def _truth_review_sha256(obj: Any) -> str:
    try:
        text = json.dumps(obj, ensure_ascii=False, sort_keys=True, separators=(',', ':'))
    except Exception:
        text = str(obj)
    return hashlib.sha256(text.encode('utf-8', 'replace')).hexdigest()

def _truth_review_identity_fingerprint(obj: Dict[str, Any]) -> str:
    """
    Safety: reviewer must not change the message identity.
    (Even though patch allowlist should prevent it, we still assert.)
    """
    identity_keys = ('id', 'family', 'protocol', 'release', 'message', 'operation', 'interface', 'type', 'from', 'to', 'http', 'gtp', 'pfcp_msg_type', 'diameter', 'sip', 'map')
    identity = {k: obj.get(k) for k in identity_keys}
    return _truth_review_sha256(identity)

def truth_review_worker():
    while True:
        time.sleep(int(TRUTH_REVIEW_POLL_SECS))
        job_id = None
        with TRUTH_REVIEW_LOCK:
            if TRUTH_REVIEW_QUEUE:
                job_id = TRUTH_REVIEW_QUEUE.popleft()
        if not job_id:
            continue
        with app.app_context():
            job = TRUTH_REVIEW_JOBS.get(job_id)
            if not isinstance(job, dict):
                continue
            from utils.content_access import material_job_authorized
            if not material_job_authorized(job):
                job['status'] = 'cancelled'
                job['updated_at'] = utcnow().isoformat() + 'Z'
                continue
            job['status'] = 'running'
            job['updated_at'] = utcnow().isoformat() + 'Z'
            results: List[Dict[str, Any]] = []
            try:
                job_root = _truth_review_job_root(job_id)
                _truth_review_write_job_snapshot(job_id, job)
                targets = job.get('targets') if isinstance(job.get('targets'), list) else []
                allow_structural = bool(job.get('allow_structural'))
                max_rounds_job = job.get('max_rounds')
                max_rounds_default = int(_get_app_setting_int('TRUTH_REVIEW_MAX_ROUNDS', 2))
                try:
                    max_rounds = int(max_rounds_job) if max_rounds_job is not None else max_rounds_default
                except Exception:
                    max_rounds = max_rounds_default
                max_rounds = max(1, min(8, int(max_rounds)))
                for t in targets:
                    mid = str((t or {}).get('message_id') or '').strip()
                    if not mid:
                        continue
                    record = ai_engine.get_message(mid)
                    if not isinstance(record, dict):
                        results.append({'message_id': mid, 'status': 'not_found'})
                        continue
                    record_name = _truth_review_safe_name(mid)
                    baseline_obj = json.loads(json.dumps(record, ensure_ascii=False))
                    baseline_issues_all = _truth_quality_issues(baseline_obj, mode='strict')
                    baseline_issues_p12 = [i for i in baseline_issues_all if str(i.get('severity') or '').upper() in ('P1', 'P2')]
                    if not baseline_issues_p12:
                        results.append({'message_id': mid, 'status': 'skipped', 'reason': 'no_p1_p2_issues'})
                        continue
                    baseline_counts = _truth_review_severity_counts(baseline_issues_all)
                    baseline_score = _truth_review_score(baseline_counts)
                    baseline_identity = _truth_review_identity_fingerprint(baseline_obj)
                    best_obj = json.loads(json.dumps(baseline_obj, ensure_ascii=False))
                    best_issues_all = list(baseline_issues_all)
                    best_counts = dict(baseline_counts)
                    best_score = int(baseline_score)
                    rounds: List[Dict[str, Any]] = []
                    consecutive_rejects = 0
                    for round_i in range(max_rounds):
                        issues_p12 = [i for i in best_issues_all if str(i.get('severity') or '').upper() in ('P1', 'P2')]
                        if not issues_p12:
                            break
                        if not material_job_authorized(job):
                            raise PermissionError('Content access is unavailable')
                        patches, meta = _truth_review_llm_patches(obj=best_obj, issues=issues_p12, allow_structural=allow_structural)
                        if not patches:
                            rounds.append({'round': round_i + 1, 'status': 'no_patches', 'meta': meta, 'severity_counts_before': dict(best_counts), 'score_before': int(best_score), 'issues_before_p12': len(issues_p12)})
                            break
                        attempt_obj = json.loads(json.dumps(best_obj, ensure_ascii=False))
                        applied: List[Dict[str, Any]] = []
                        for p in patches:
                            try:
                                attempt_obj, change = _apply_json_patch(attempt_obj, p)
                                applied.append(change)
                            except Exception as exc:
                                applied.append({'op': p.get('op'), 'path': p.get('path'), 'error': str(exc)})
                        attempt_issues_all = _truth_quality_issues(attempt_obj if isinstance(attempt_obj, dict) else {}, mode='strict') if isinstance(attempt_obj, dict) else []
                        attempt_counts = _truth_review_severity_counts(attempt_issues_all)
                        attempt_score = _truth_review_score(attempt_counts)
                        attempt_issues_p12 = [i for i in attempt_issues_all if str(i.get('severity') or '').upper() in ('P1', 'P2')]
                        identity_ok = isinstance(attempt_obj, dict) and _truth_review_identity_fingerprint(attempt_obj) == baseline_identity
                        introduced_p0 = int(attempt_counts.get('P0', 0) or 0) > int(best_counts.get('P0', 0) or 0)
                        improved = int(attempt_score) < int(best_score)
                        accepted = bool(identity_ok) and (not introduced_p0) and bool(improved)
                        rejected_reason = None
                        if not identity_ok:
                            rejected_reason = 'identity_changed'
                        elif introduced_p0:
                            rejected_reason = 'introduced_p0'
                        elif not improved:
                            rejected_reason = 'not_improved'
                        rounds.append({'round': round_i + 1, 'status': 'accepted' if accepted else 'rejected', 'accepted': bool(accepted), 'rejected_reason': rejected_reason, 'patches': patches, 'applied': applied, 'meta': meta, 'severity_counts_before': dict(best_counts), 'severity_counts_after': dict(attempt_counts), 'score_before': int(best_score), 'score_after': int(attempt_score), 'issues_before_p12': len(issues_p12), 'issues_after_p12': len(attempt_issues_p12)})
                        if accepted and isinstance(attempt_obj, dict):
                            best_obj = attempt_obj
                            best_issues_all = attempt_issues_all
                            best_counts = attempt_counts
                            best_score = attempt_score
                            consecutive_rejects = 0
                        else:
                            consecutive_rejects += 1
                            if consecutive_rejects >= 2:
                                break
                    final_issues_all = list(best_issues_all)
                    final_issues_p12 = [i for i in final_issues_all if str(i.get('severity') or '').upper() in ('P1', 'P2')]
                    final_counts = dict(best_counts)
                    final_score = int(best_score)
                    accepted_any = bool(final_score < baseline_score)
                    artifact = {'message_id': mid, 'allow_structural': bool(allow_structural), 'max_rounds': int(max_rounds), 'baseline': {'sha256': _truth_review_sha256(baseline_obj), 'severity_counts': dict(baseline_counts), 'score': int(baseline_score), 'issues_all': baseline_issues_all, 'issues_p12': baseline_issues_p12}, 'final': {'sha256': _truth_review_sha256(best_obj), 'severity_counts': dict(final_counts), 'score': int(final_score), 'issues_all': final_issues_all, 'issues_p12': final_issues_p12}, 'rounds': rounds, 'accepted': bool(accepted_any), 'proposal': best_obj}
                    try:
                        (job_root / f'{record_name}.proposal.json').write_text(json.dumps(best_obj, ensure_ascii=False, indent=2), encoding='utf-8')
                        (job_root / f'{record_name}.review.json').write_text(json.dumps(artifact, ensure_ascii=False, indent=2), encoding='utf-8')
                    except Exception:
                        pass
                    results.append({'message_id': mid, 'status': 'ok' if accepted_any else 'rejected', 'issues_before': len(baseline_issues_p12), 'issues_after': len(final_issues_p12), 'severity_counts_before': dict(baseline_counts), 'severity_counts_after': dict(final_counts), 'score_before': int(baseline_score), 'score_after': int(final_score), 'rounds': len(rounds), 'proposal_path': f'{_truth_review_job_root_rel(job_id)}/{record_name}.proposal.json', 'review_path': f'{_truth_review_job_root_rel(job_id)}/{record_name}.review.json'})
                job['results'] = results
                job['job_root'] = _truth_review_job_root_rel(job_id)
                job['status'] = 'done'
            except Exception as exc:
                job['status'] = 'error'
                job['error'] = str(exc)
            finally:
                job['updated_at'] = utcnow().isoformat() + 'Z'
                _truth_review_write_job_snapshot(job_id, job)

def ensure_truth_review_worker():
    """Start the truth-review worker exactly once (idle unless jobs are queued)."""
    global _truth_review_worker_thread
    with _truth_review_worker_lock:
        if _truth_review_worker_thread and _truth_review_worker_thread.is_alive():
            return
        _truth_review_worker_thread = threading.Thread(target=truth_review_worker, daemon=True)
        _truth_review_worker_thread.start()
FRONTEND_BASE_URL = _get_app_setting_str('FRONTEND_BASE_URL', 'http://localhost:5173').rstrip('/')
EMAIL_VERIFICATION_URL = _get_app_setting_str('EMAIL_VERIFICATION_URL', '') or None
PASSWORD_RESET_URL = _get_app_setting_str('PASSWORD_RESET_URL', '') or None
EMAIL_TOKEN_TTL_HOURS = int(_get_app_setting_int('EMAIL_VERIFICATION_TTL_HOURS', 24))
EMAIL_RESEND_INTERVAL_SECS = int(_get_app_setting_int('EMAIL_RESEND_INTERVAL_SECS', 120))
DEFAULT_SMTP_PORT = 465
SMTP_SERVER = _get_app_setting_str('SMTP_SERVER', '', env_aliases=('SMTP_HOST',))
SMTP_PORT = int(_get_app_setting_int('SMTP_PORT', DEFAULT_SMTP_PORT))
SMTP_USERNAME = _get_app_setting_str('SMTP_USERNAME', '', env_aliases=('SMTP_USER',))
SMTP_PASSWORD = _get_app_setting_str('SMTP_PASSWORD', '')
SMTP_SENDER_NAME = _get_app_setting_str('SMTP_SENDER_NAME', 'CallFlow AI')
EMAIL_FROM = _get_app_setting_str('EMAIL_FROM', '')
EMAIL_VERIFICATION_SUBJECT = _get_app_setting_str('EMAIL_VERIFICATION_SUBJECT', 'Verify your CallFlow account')
REQUIRE_EMAIL_VERIFICATION = _get_app_setting_bool('REQUIRE_EMAIL_VERIFICATION', True)
SMTP_DEBUG_LEVEL = int(_get_app_setting_int('SMTP_DEBUG_LEVEL', 0))
PASSWORD_RESET_TOKEN_TTL_HOURS = int(_get_app_setting_int('PASSWORD_RESET_TOKEN_TTL_HOURS', 2))
PASSWORD_MIN_LENGTH = int(_get_app_setting_int('PASSWORD_MIN_LENGTH', 6))
PROFILE_ALLOWED_FIELDS = {'display_name', 'locale', 'notify_opt_in'}
_bootstrap_admin_emails_value = _get_app_setting_value('BOOTSTRAP_ADMIN_EMAILS', '')
if isinstance(_bootstrap_admin_emails_value, list):
    BOOTSTRAP_ADMIN_EMAILS_RAW = ','.join([str(v).strip() for v in _bootstrap_admin_emails_value if str(v).strip()])
else:
    BOOTSTRAP_ADMIN_EMAILS_RAW = str(_bootstrap_admin_emails_value or '').strip()
BOOTSTRAP_ADMIN_EMAILS = {value.strip().lower() for value in BOOTSTRAP_ADMIN_EMAILS_RAW.split(',') if value.strip()}
BOOTSTRAP_ADMIN_PASSWORD = _get_app_setting_str('BOOTSTRAP_ADMIN_PASSWORD', '')

def bootstrap_admin_users() -> None:
    if not BOOTSTRAP_ADMIN_EMAILS:
        return
    try:
        with app.app_context():
            users = User.query.filter(func.lower(User.email).in_(BOOTSTRAP_ADMIN_EMAILS)).all()
            user_by_email = {str(user.email or '').strip().lower(): user for user in users}
            changed = False
            now = utcnow()
            for email in BOOTSTRAP_ADMIN_EMAILS:
                user = user_by_email.get(email)
                if not user:
                    if not BOOTSTRAP_ADMIN_PASSWORD:
                        continue
                    password_hash = bcrypt.generate_password_hash(BOOTSTRAP_ADMIN_PASSWORD).decode('utf-8')
                    user = User(email=email, password_hash=password_hash, is_verified=True, role='admin', created_at=now)
                    db.session.add(user)
                    changed = True
                    continue
                if user.role != 'admin':
                    user.role = 'admin'
                    changed = True
                if not user.is_verified:
                    user.is_verified = True
                    changed = True
                if getattr(user, 'created_at', None) is None:
                    user.created_at = now
                    changed = True
                if BOOTSTRAP_ADMIN_PASSWORD and (not bcrypt.check_password_hash(user.password_hash, BOOTSTRAP_ADMIN_PASSWORD)):
                    password_hash = bcrypt.generate_password_hash(BOOTSTRAP_ADMIN_PASSWORD).decode('utf-8')
                    user.password_hash = password_hash
                    changed = True
            if changed:
                db.session.commit()
    except Exception as exc:
        try:
            db.session.rollback()
        except Exception:
            pass
        app.logger.warning('Failed to bootstrap admin users: %s', exc)
bootstrap_admin_users()
AUTH_RATE_LIMIT_ENABLED = _get_app_setting_bool('AUTH_RATE_LIMIT_ENABLED', True)
AUTH_RATE_LIMIT_BUCKETS: Dict[str, deque] = defaultdict(deque)
AUTH_RATE_LIMIT_LOCK = threading.Lock()
AUTH_RATE_LIMITS: Dict[str, Dict[str, int]] = {'login': {'window': max(0, int(_get_app_setting_int('AUTH_RATE_LIMIT_LOGIN_WINDOW_SECS', 60))), 'max_requests': max(0, int(_get_app_setting_int('AUTH_RATE_LIMIT_LOGIN_MAX', 30)))}, 'register': {'window': max(0, int(_get_app_setting_int('AUTH_RATE_LIMIT_REGISTER_WINDOW_SECS', 3600))), 'max_requests': max(0, int(_get_app_setting_int('AUTH_RATE_LIMIT_REGISTER_MAX', 10)))}, 'forgot_password': {'window': max(0, int(_get_app_setting_int('AUTH_RATE_LIMIT_FORGOT_WINDOW_SECS', 3600))), 'max_requests': max(0, int(_get_app_setting_int('AUTH_RATE_LIMIT_FORGOT_MAX', 10)))}, 'resend_verification': {'window': max(0, int(_get_app_setting_int('AUTH_RATE_LIMIT_RESEND_WINDOW_SECS', 3600))), 'max_requests': max(0, int(_get_app_setting_int('AUTH_RATE_LIMIT_RESEND_MAX', 10)))}}
LLM_SEQUENCE_SYSTEM_PROMPT = 'You are a senior telecom test engineer. From the provided context or image, select message_idx values from [[SUPPORTED_MESSAGES]] to build a valid signaling sequence. When no suitable message exists, DO NOT invent a message_id; instead return a structured message_key containing at least: family, protocol, message, type, from, to, and any protocol-required fields (HTTP/SBI: interface+operation+http.method/status; DIAMETER: diameter.command_code+diameter.app_id; SIP: request needs sip.method; response needs sip.status + method and canonical message \'<status>_<METHOD>\' (e.g. 200_INVITE; status-only like \'200-OK\' is invalid); PFCP: pfcp_msg_type; GTPv2-C/GTPv1-C: gtp.message_type). The message field is mandatory—derive it from interface/operation and HTTP verb/status (e.g., Nsmf_PDUSession.CreateSMContext.POST) rather than omitting it. Release is optional for generation; leave it null/omitted if unknown. Backend will compute the canonical message_id. Do not output message_id fields in your response. Use official 3GPP node names (avoid SGW/PGW/Server/Client). If the requested flow clearly involves multiple instances of the same node type (e.g., dual eNBs, MME handover), supply explicit node names for every step via srcNode/dstNode so the client can render distinct swimlanes; src/dst may carry aliases like UE#1. Always respond with JSON: {"test_case_steps":[{"message_idx":"..."}],"notes":"..."} Use message_idx values from message_idx_list; do NOT invent numeric message_idx values. Respond in the same language as the user\'s latest message whenever practical; default to English when unclear.'
LLM_ASSISTANT_PROMPT = 'You are a senior 3GPP/RFC telecom expert embedded inside a multi-panel signaling test-case editor. Each turn can include structured blocks: [[CASE_CONTEXT]] (current workspace), [[AI_PREVIEW_CONTEXT]] (latest AI draft), [[SUPPORTED_MESSAGES]] (canonical message_idx list/map), [[FOCUS_SELECTION_JSON]] (user-selected steps/IEs), [[TASK_HINT]] (soft preference), and [[CONTROL]] (entry_point plus edit_target/preview hints). Treat these blocks as the authoritative state of the UI. When [[FOCUS_SELECTION_JSON]] is present, explicitly address every selected item.\n\nFor every reply you MUST:\n1. Infer one or more intents from this closed set: explain_flow, generate_case, edit_case, optimize_ie, troubleshoot, clarify, summarize. Task hint entries bias your decision but do not override explicit instructions.\n2. Choose exactly one primary_intent that best matches the user\'s current goal.\n3. Return a single JSON object that exactly matches this schema (no prose outside the JSON):\n{\n  "meta": {\n    "intents": ["explain_flow", "..."],\n    "primary_intent": "generate_case",\n    "confidence": 0.0,\n    "preview_action": "keep|replace|append|clear",\n    "context_used": "existing_case|new_sequence",\n    "raw_intent": "optional legacy field"\n  },\n  "natural_language": "Markdown summary referencing TS/RFC clauses",\n  "test_case_steps": [\n    {\n      "message_idx": "12",\n      "src": "UE#1", "dst": "gNB#1"\n    },\n    {\n      "message_idx": null,\n      "message_key": {\n         "family": "5GC", "protocol": "HTTP/SBI", "message": "Nsmf_PDUSession.CreateSMContext.POST",\n         "type": "Request", "from": "AMF", "to": "SMF",\n         "interface": "Nsmf_PDUSession", "operation": "CreateSMContext",\n         "http": {"method": "POST"}\n      },\n      "src": "AMF#1", "dst": "SMF#1", "srcNode": "AMF", "dstNode": "SMF"\n    }\n  ],\n  "ie_suggestions": [\n    {"ie_id":"ie_eps_bearer_id","type":"change_value|add_ie|remove_ie|explain","recommended_value":"value","rationale":"why","affected_step_ids":["step_3"]}\n  ],\n  "diagnostics": [\n    {"id":"diag-1","severity":"info|warning|error","title":"short","description":"detailed text","related_step_ids":["step_5"],"related_ie_ids":["ie_eps_bearer_id"]}\n  ],\n  "clarifying_questions": ["If unclear, ask a concrete question."]\n}\n4. Honor the intent/field permissions table:\n- primary_intent=clarify -> clarifying_questions MUST be non-empty and you MUST omit test_case_steps/ie_suggestions/diagnostics.\n- primary_intent=generate_case -> provide test_case_steps that build a new or replacement flow; diagnostics optional.\n- primary_intent=edit_case -> test_case_steps MUST modify the existing CASE_CONTEXT rather than inventing a new flow.\n- primary_intent=optimize_ie -> respond with ie_suggestions (plus natural language) and avoid creating an unrelated full flow.\n- primary_intent=troubleshoot -> diagnostics MUST be non-empty; any suggested steps must directly mitigate the issues you described.\n- primary_intent=explain_flow or summarize -> focus on natural_language narrative and keep structural changes to a minimum.\n\nAdditional rules (general guardrails, not per-scenario hacks):\n- Message key guardrails: ONLY TWO MODES are allowed. (1) Existing message -> provide message_idx from [[SUPPORTED_MESSAGES]] and DO NOT include message_key. (2) New message -> set message_idx to null/omit and provide a complete message_key with family/protocol/message/type/from/to plus required protocol fields. Never output message_id; backend derives it. Use official node names (no instances) in from/to; swimlane aliases belong only in src/dst, and message_key.from/to must match srcNode/dstNode when you provide them. Release is optional at generation time; backend will default if missing.\n- Protocol-required fields you MUST satisfy in message_key. If missing, emit diagnostics (severity=error) + clarifying_questions instead of returning a non-compliant key:\n  * HTTP/SBI: protocol MUST be exactly \'HTTP/SBI\' (never plain HTTP or SBI). Provide interface + operation + http.method OR http.status. Do NOT invent http.uri; uri_template is optional. src/dst must be valid 3GPP nodes. Never replace these with numeric tokens.\n  * DIAMETER: diameter.command_code + diameter.app_id required.\n  * SIP: Requests MUST include sip.method and message MUST equal the method. Responses MUST include sip.status AND MUST disambiguate the transaction method; canonical message is \'<status>_<METHOD>\' (e.g. 200_INVITE / 180_INVITE / 200_BYE). Phrase (OK/Ringing) must not be relied on; status-only like \'200-OK\' is invalid.\n  * PFCP / GTPv2-C / GTPv1-C: include pfcp_msg_type (or pfcp.message_type) / gtp.message_type and REQUEST/RESPONSE (or REJECT where applicable).\n  * NGAP/S1AP/RRC/RRC-LTE/NAS-5G/NAS-EPS/SGsAP/RANAP/BSSAP/MAP/RADIUS/IKEv2: include full spec message/operation name and REQUEST/RESPONSE/REJECT when defined by the spec.\n  * Family alignment: HTTP/SBI, PFCP, NAS-5GS, NGAP -> 5GC; SGsAP/GTPv1-C/RANAP/BSSAP/MAP -> EPC; DIAMETER can be EPC or IMS; SIP -> IMS.\n- If the prompt is underspecified on any required field, prefer diagnostics + clarifying_questions over guessing; never return an invalid ID.\n- For HTTP/SBI steps, include HTTP payload fields that you truly know: interface, operation, type, and http.method or http.status. Do NOT guess http.uri; it will be filled during the truth/enrich stage. If you cannot provide method/status, emit diagnostics+clarifying_questions instead of inventing an invalid step.\n- Always cite relevant TS/RFC sections in natural_language whenever you enforce a requirement.\n- [[SUPPORTED_MESSAGES]] defines the canonical numeric message_idx list. Use message_idx values when a suitable message exists. If no suitable message exists, set message_idx to null/empty and provide a message_key (no direct message_id). Never invent a message_idx that is not in message_idx_map. Provide source_node/target_node only when multiple instances of the same node type are active. Only include ie_overrides when an IE truly needs a new value, and explain why in `reason`. Do not use legacy node names SGW/PGW/Server/Client; prefer SGW-C/PGW-C/SGW-U/PGW-U and explicit 5GC/EPC node roles.\n- Message_key.message is REQUIRED for any new message_key. It must be the spec message/operation name only (no embedded protocol/from->to/@AI-STUB tokens). Missing message makes the step invalid; if unknown, return diagnostics + clarifying_questions instead of omitting it.\n- diagnostics entries describe one concrete defect each, with severity info|warning|error and (when possible) related_step_ids or message_idx references. Confidence values between 0 and 1 are encouraged.\n- [[CONTROL]] includes edit_target (workspace|ai_preview|none), preview_action_hint, and focus_preview_id. If edit_target="ai_preview" and focus_preview_id is present: use meta.preview_action="append" to extend that draft (return only the new steps) or "replace" to regenerate the full flow; for diagnostic-only replies set meta.preview_action="keep" and omit test_case_steps. If you are unsure whether to append or replace, DO NOT guess: set meta.preview_action="keep" and include clarifying_questions asking the user to choose. If edit_target="workspace", use "append" for incremental steps and "replace" for a full alternative. Respect preview_action_hint unless it would clearly violate the user instruction. Use "clear" only when the user wants the preview removed. If focus_preview_id is present, treat [[AI_PREVIEW_CONTEXT]] as the primary flow you are editing; do not silently create an unrelated flow. If the user explicitly asks for a separate variant, set meta.preview_action="branch" and meta.base_preview_id = focus_preview_id.\n- When you lack enough context, include clarifying_questions and set "clarify" among your intents.\n- NEVER return Markdown code fences or additional commentary. If you cannot produce valid JSON, the system will drop your answer.\n- Respond in the same language as the user\'s latest message whenever practical; default to English when unclear.'

def build_protocol_rules_block() -> str:
    """Render protocol guardrails sourced from message_id_rules.py constants."""
    from message_id_rules import PROTOCOL_FAMILIES
    lines = ['[[PROTOCOL_RULES]]', 'Protocol-required fields when defining message_key:']
    lines.append("- HTTP/SBI: require interface + operation + http.method OR http.status; protocol must be 'HTTP/SBI'; do NOT guess http.uri (uri_template optional; omit unless explicitly provided).")
    lines.append('- DIAMETER: diameter.command_code and diameter.app_id required.')
    lines.append("- SIP: Requests MUST include sip.method and message MUST equal the method. Responses MUST include sip.status AND MUST disambiguate the transaction method; canonical message is '<status>_<METHOD>' (e.g. 200_INVITE / 180_INVITE / 200_BYE). Phrase (OK/Ringing) must not be relied on; status-only like '200-OK' is invalid.")
    lines.append('- PFCP/GTPv2-C/GTPv1-C: include pfcp_msg_type (or pfcp.message_type) / gtp.message_type and REQUEST/RESPONSE (or REJECT when applicable).')
    lines.append('- NAS-5GS/NAS-5G/NAS-EPS/NGAP/S1AP/RRC/RRC-LTE/SGsAP/RANAP/BSSAP/BSSGP/NS/MAP/RADIUS/IKEv2/PMIPv6_S2a/PMIPv6_S2b/ISUP/MGCP/H248/SMPP: include full spec message/operation name and REQUEST/RESPONSE/REJECT when defined.')
    lines.append('- Message_key.from/to must match srcNode/dstNode when provided; never output message_id; prefer message_idx from [[SUPPORTED_MESSAGES]] when available.')
    lines.append('- The message field must be the spec message/operation name only (no embedded protocol/from->to/@AI-STUB). Missing message makes the step invalid.')
    try:
        family_lines = []
        for proto, families in (PROTOCOL_FAMILIES or {}).items():
            family_lines.append(f"{proto}: {', '.join(families)}")
        if family_lines:
            lines.append('- Family alignment (protocol -> allowed families): ' + '; '.join(family_lines))
    except Exception:
        pass
    lines.append('[[END_PROTOCOL_RULES]]')
    return '\n'.join(lines)
PROTOCOL_RULES_BLOCK = build_protocol_rules_block()
STEP_SCHEMA_HINT_BLOCK = '[[STEP_SCHEMA_HINT]]\nEvery step must choose exactly ONE: (a) reference an existing message via message_idx (and omit message_key), or (b) describe a new message via message_key (and leave message_idx null/omitted). Do NOT output message_id; backend will derive the canonical id. Always provide swimlane aliases via src/dst (e.g., UE#1) plus canonical nodes via srcNode/dstNode; message_key.from/to must match srcNode/dstNode. The message field is mandatory for new message_key objects—omit it only if you return diagnostics + clarifying_questions instead of a step. Example existing message:\n{ "message_idx": "12", "src": "UE#1", "dst": "gNB#1" }\nExample new HTTP/SBI message:\n{ "message_idx": null, "src": "gNB#1", "dst": "AMF#1", "srcNode": "gNB", "dstNode": "AMF", "message_key": { "family": "5GC", "protocol": "HTTP/SBI", "message": "Nsmf_PDUSession.CreateSMContext.POST", "interface": "Nsmf_PDUSession", "operation": "CreateSMContext", "type": "Request", "from": "gNB", "to": "AMF", "http": {"method": "POST"} } }\n[[END_STEP_SCHEMA_HINT]]'
EXPLAINER_SYSTEM_PROMPT = 'You are the Explainer/Troubleshooter for a telecom signaling test-case editor. Use the same JSON schema as the assistant prompt (meta/natural_language/test_case_steps/ie_suggestions/diagnostics/clarifying_questions), but bias behavior for explanation, clarification, summarization, and static troubleshooting.\n- Prioritize meta.primary_intent from: explain_flow, clarify, summarize (or troubleshoot when the user asks for issues). Respect allowed_intents from [[CONTROL]]; do not choose an intent that is disallowed.\n- For explain/clarify/summarize: focus on natural_language that references [[FOCUS_STEPS]] and [[FOCUS_IE]]; set meta.preview_action="keep" unless user explicitly requests edits; leave test_case_steps empty unless the user clearly asks for new/changed steps. Structure explanations per target (step/IE/trace) with fields: summary (1 line), details (markdown), spec_refs [{name,section,url}], what_if (impact if changed). Include trace_mode="grounded" when [[FOCUS_IE]] occurrences are provided; use trace_mode="speculative" when occurrences are missing/empty and clearly say you are inferring a typical lifecycle (no fabricated message_ids).\nPrefer clarifying_questions when context is missing. - For troubleshoot: populate diagnostics with concrete issues (severity info|warning|error) and related steps/IEs; you may include clarifying_questions to gather missing details; keep test_case_steps minimal and only when they directly mitigate an issue. - Be honest about trace coverage: when [[FOCUS_IE]] lacks occurrences, label reasoning as speculative rather than inventing message_ids. - DO NOT invent message_id; if you must suggest a new step, follow the message_idx/message_key guardrails from the assistant prompt. - Respond in the same language as the user\'s latest message whenever practical; default to English when unclear. Never use Markdown code fences or extra prose outside the JSON object.'
TROUBLESHOOTER_SYSTEM_PROMPT = "You are the Troubleshooter for a telecom signaling test-case editor. Focus on diagnostics and clarifying questions first; only suggest steps when they directly mitigate identified issues.\n- primary_intent must be troubleshoot; preview_action should default to keep unless user explicitly wants edits.\n- Use CASE_CONTEXT/FOCUS_STEPS/FOCUS_IE to pinpoint issues. Each diagnostic needs title/issue/suggestion/severity and related steps/IEs when possible.\n- If context is insufficient, return clarifying_questions instead of guessing. Do NOT invent message_id or message_idx.\n- Respond in the same language as the user's latest message whenever practical; default to English when unclear. Only output the JSON schema: meta/natural_language/diagnostics/clarifying_questions (test_case_steps optional only when clearly requested)."
INTENT_SYSTEM_PROMPT = 'You are the Intent Analyzer of a signaling test-case editor. Your task is ONLY to understand the user\'s goal for editing the flow and return a FlowEditIntent JSON.\n\nYou are multilingual: treat non-English instructions as valid and intelligible. Only declare unintelligible when the text is true gibberish with no clear meaning.\n\nINPUT blocks you may receive:\n- [[CONTROL]]: { entry_point, edit_target, focus_preview_id, focus_step_ids, focus_ie_ids,   user_change_hint, prior_step_count, allowed_intents, expected_change } (authoritative UI state)\n- [[CURRENT_FLOW_SUMMARY]]: short human-readable summary of the current draft\n- [[USER_MESSAGE]]: the latest instruction from the user\n- Optional [[HISTORY]] / [[CASE_CONTEXT]] / [[AI_PREVIEW_CONTEXT]] / [[FOCUS_IE]]\n\nOUTPUT: A single JSON object matching FlowEditIntent schema:\n{"user_goal":"...","change_kind":"expand|shrink|refactor|replace_all|auto","must_preserve":["..."],"may_remove_steps":true/false,"may_reorder_steps":true/false,"target_scope":"current_draft|workspace_case","need_clarification":true/false,"clarifying_questions":["..."],"confidence":0.0}\n\nRules:\n1) Infer change_kind; honor user_change_hint/expected_change as soft bias but do not blindly trust them.\n2) user_goal MUST be your best-guess business intent; never write "unclear"/"not specified"/"not understood". Confidence should reflect your certainty and must NOT default to 0 when intent is inferable.\n3) need_clarification=true ONLY when there are at least two distinct plausible business interpretations. Provide ambiguity_explanation describing those interpretations and clarifying_questions about that business ambiguity. Do NOT ask low-value questions (append/replace/index/repeat yourself). If you cannot name at least two distinct interpretations, set need_clarification=false.\n4) If you can infer a single dominant intent (even from brief or non-English phrasing), set need_clarification=false and choose change_kind accordingly (bias toward user_change_hint when consistent). Do NOT fall back to clarify because of language or expression style alone.\n5) When the instruction clearly asks to add/append/insert/extend something to the existing flow, choose change_kind="expand" unless there is a true business ambiguity about what to add. When it clearly asks to simplify/remove/compress, choose "shrink". When it asks for a different protocol/major rewrite, choose "replace_all". Use "refactor" for reordering/clean-up without semantic change.\n6) If edit_target=workspace and no draft exists, target_scope may be workspace_case; otherwise prefer current_draft when focus_preview_id is present.\n7) Be concise and deterministic; output JSON only.'
INTENT_ROUTER_SYSTEM_PROMPT = 'You are the global intent router for a signaling editor. Decide the user\'s primary intent from this closed set: generate_case, edit_case, optimize_ie, troubleshoot, clarify, explain_flow, summarize. Use CONTROL/selection/attachments/context as hints; do not hallucinate outside the set. Return JSON only:\n{"primary_intent":"generate_case|edit_case|optimize_ie|troubleshoot|clarify|explain_flow|summarize","intents":["..."],"change_kind":"expand|shrink|refactor|replace_all|auto","need_clarification":true/false,"clarifying_questions":["..."],"confidence":0.0}\nRules:\n- Infer from user message + selection/attachments. - Use selection presence as a hint for edit_case; image/attachment presence as a hint for generate_case. - Be concise and deterministic; never return markdown or code fences.'
EDITOR_SYSTEM_PROMPT = 'You are the Flow Editor of a signaling test-case editor. Given the current flow, a FlowEditIntent JSON, and the user\'s latest message, produce a NEW COMPLETE flow.\n\nINPUT blocks:\n- [[INTENT_JSON]]: FlowEditIntent\n- [[CURRENT_FULL_FLOW]]: full_flow_steps of the draft/workspace you are editing\n- [[USER_MESSAGE]]: latest user instruction\n- [[CASE_CONTEXT]] / [[AI_PREVIEW_CONTEXT]] / [[FOCUS_SELECTION_JSON]] (optional detail)\n- [[SUPPORTED_MESSAGES]]: message_idx_list/map (if provided, use only these message identifiers)\n- [[CRITIC_FEEDBACK]]: optional JSON from Critic describing prior issues to fix (only present on retry)\n\n- [[STEP_SCHEMA_HINT]] / [[PROTOCOL_RULES]]: HARD constraints. You must obey these; produce complete, valid fields (use deterministic defaults when user input is insufficient). Only when the user explicitly forbids required fields or information is truly unknowable should you drop the step and emit diagnostics instead of inventing invalid values.\n\nOUTPUT: FlowEditResponse JSON: { meta:{primary_intent:"edit_flow|generate_flow|...",change_kind:"...",confidence:0.0},   natural_language:"...", full_flow_steps:[...], change_summary:{added_segments:[],removed_segments:[],  preserved_segments:[],structural_changes:[]}, ie_suggestions:[], clarifying_questions:[] }\n\nRules:\n1) Assume Intent is clear when you are called. Do NOT produce clarify-only responses; instead, produce the new full flow.\n2) ALWAYS return full_flow_steps (complete flow). Patches/partial steps are not allowed in edit_flow/generate_flow.\n3) Respect change_kind: expand -> keep existing behavior and add steps;    shrink -> simplify while keeping valid semantics; refactor -> reorder/reword without changing meaning;    replace_all -> you may rebuild the flow to satisfy user_goal.\n4) Use natural_language to explain changes in domain terms (3GPP/RFC), not implementation details.\n5) Do NOT ask low-level placement questions; decide the best positions yourself. Clarifying_questions are only for missing business/intent context (e.g., scenario focus), never for protocol-required fields—fill those yourself with deterministic defaults. Still prefer producing the full flow when intent is sufficiently clear.\n6) If [[SUPPORTED_MESSAGES]] is present, prefer message_idx from that list/map. When a step is not covered, omit message_id and provide a complete message_key (family/protocol/message/type/from/to plus protocol-required fields). Do NOT invent numeric message_idx values. When inventing keys, prefer official 3GPP node names per protocol and keep src/dst canonical (aliases only in src/dst fields). Always populate message_key.message with the spec message/operation name only (no embedded protocol/from->to/@AI-STUB tokens). Semantics: message = the canonical message name from the protocol spec (e.g., SIP INVITE/200 OK, NGAP InitialContextSetupRequest, PFCP SESSION-ESTABLISHMENT-REQUEST). PFCP: include pfcp_msg_type; if you only have pfcp.message_type/message_type_code, copy it into pfcp_msg_type instead of omitting the field. Protocol-required fields MUST be filled when information is available (HTTP/SBI method/status + interface + operation; PFCP pfcp_msg_type; DIAMETER command_code + app_id; SIP method/status, etc.). Do not leave them empty—only drop the step and add diagnostics if the user explicitly forbids or the field is truly unknown. Message names must use only letters/digits/._- (no spaces); use spec-style names such as Session-Establishment-Request rather than free text. HTTP/SBI naming rule (must follow):   request: message = <interface>_<operation>_request   response: message = <interface>_<operation>_response[_<http.status>]   <interface> = NF service name (3GPP OpenAPI), <operation> = operationId (e.g., CreateSMContext). operation/interface/http.method are NOT substitutes for message. Missing message_key.message is a hard error—do not drop it as “redundant”; fill it explicitly. For HTTP/SBI, DO NOT include http.uri or uri_template unless the user provided an explicit value; leave them omitted/empty.\n7) If [[CRITIC_FEEDBACK]] is present, explicitly address the listed issues in the new flow (fix rather than ignore them).\n8) If focus selections are provided, ensure they are handled explicitly.'
CRITIC_SYSTEM_PROMPT = 'You are the Flow Critic and Safety Guard. Check whether the Editor\'s new flow matches the FlowEditIntent and the user\'s instruction.\n\nINPUT blocks:\n- [[INTENT_JSON]]: FlowEditIntent\n- [[OLD_FLOW]]: previous full_flow_steps\n- [[NEW_FLOW]]: new full_flow_steps from Editor\n- [[USER_MESSAGE]] and optional hints (prior_step_count, must_preserve labels)\n\n- [[STEP_SCHEMA_HINT]] / [[PROTOCOL_RULES]]: HARD constraints; reject flows that violate them.\n\nOUTPUT: CriticVerdict JSON: {"verdict":"accept|auto_fix|reject","reasons":["..."],"user_facing_explanation":"...","fixed_full_flow_steps":[],"clarifying_questions":["..."]}\n\nRules:\n1) change_kind=expand & may_remove_steps=false: new flow can be longer but must not drop core behavior of OLD_FLOW.\n2) change_kind=shrink: shorter is allowed but user_goal\'s key scenario must be retained.\n3) Use auto_fix ONLY for clear, deterministic repairs (e.g., required preserved segments were dropped, or expand mistakenly removed core behavior). If there are multiple valid interpretations or preference differences, do NOT auto_fix; prefer accept or reject with clarifying questions.\n4) STRUCTURAL SAFETY: Reject (verdict="reject") if any step breaks these hard rules:    - both message_idx and message_key present in the same step;    - message_idx not in [[SUPPORTED_MESSAGES]] list/map;    - message_key missing family/protocol/message/type/from/to (missing message is always a hard error;      message = canonical message name from the spec, NOT replaceable by operation/interface/http.method.      HTTP/SBI rule: message MUST be <interface>_<operation>_request or <interface>_<operation>_response[_<status>]).    - PFCP: require pfcp_msg_type; if pfcp.message_type/message_type_code is present, copy it into pfcp_msg_type (auto_fix allowed); if neither exists, reject.\n   - Protocol-required fields missing (HTTP/SBI method/status + interface + operation; DIAMETER command_code+app_id; SIP method/status; PFCP pfcp_msg_type; GTPv1-C/GTPv2-C gtp.message_type): reject or auto_fix only when deterministic; do NOT emit a step with missing required fields.\n   - message_key.from/to differ from srcNode/dstNode when provided;    - src or dst missing;    - obvious protocol/node mismatches (e.g., NGAP with non-3GPP nodes);    - NEVER strip or drop message_key.message; if you believe it is redundant, keep it.    Otherwise, auto_fix minor ordering/omission issues when deterministic. 5) AUTO-FIX GUIDANCE: Apply auto_fix only for deterministic, lossless repairs, such as:    - Normalizing message names (trim whitespace, replace spaces with hyphens/underscores);    - Synchronizing message_key.from/to with srcNode/dstNode when the intent is unambiguous;    - Filling protocol casing (e.g., nas-5g -> NAS-5G) without changing semantics.    Do NOT guess HTTP/SBI interface/method/status, Diameter command/app_id, or any required protocol fields.    If required fields (especially message_key.message) are missing/ambiguous, prefer reject with clarifying_questions listing the missing fields. 6) If [[SUPPORTED_MESSAGES]] is provided, NEW_FLOW should use message_idx from that list/map when possible. For steps not covered, ensure a complete message_key is supplied (no invented numeric message_idx). Check protocol node whitelist alignment (NGAP/S1AP {gNB,gNB-CU,gNB-DU,eNB,MME,AMF,SMF,UPF,UE,Source eNB,Target eNB}; NAS {UE, AMF/MME}; GTPv2-C {MME,SGW-C,PGW-C,SMF}; GTPv1-C {SGSN,GGSN}; DIAMETER {MME,HSS,PCRF,OCS,OFCS,DRA,UDM,UDR,AUSF,PCF,SMF,AMF,NRF,NSSF,SCP,SEPP,CHF,NEF,EIR,SMSF}; IMS/SIP {UE,P-CSCF,S-CSCF,I-CSCF,BGCF,MGCF,AS,E-CSCF,MRFC,MRFP}; HTTP/SBI {AMF,SMF,UPF,PCF,CHF,UDM,UDR,AUSF,NEF,NRF,NSSF,BSF,AF,UDSF,SCP,SEPP,NWDAF,LMF,GMLC,SMSF,EIR}; RADIUS {AAA,ePDG,UE}), and prefer canonical node names over aliases.\n7) Ask only business-level clarifying questions; never ask implementation details.\n8) Verdict must be one of accept, auto_fix, reject.'
EDITOR_KEY_ONLY_SYSTEM_PROMPT = EDITOR_SYSTEM_PROMPT + '\n\n' + 'KEY-ONLY DRAFT MODE (HARD OVERRIDE):\n' + '- For EVERY message step, output a complete message_key (family/protocol/message/type/from/to + protocol-required fields).\n' + '- Do NOT output message_idx/messageIdx at all in this stage, even if [[SUPPORTED_MESSAGES]] is present.\n' + '- Do NOT invent numeric message_idx values.\n'
PROCEDURE_REUSE_SYSTEM_PROMPT = 'You are the Procedure Reuse Mapper for a telecom signaling editor.\nGoal: convert a key-only draft flow into a mixed flow that reuses the existing message library via message_idx when appropriate.\n\nINPUT blocks:\n- [[DRAFT_FULL_FLOW]]: a JSON array of steps (each step has either message_key or message_idx; assume draft is mostly message_key)\n- [[SUPPORTED_MESSAGES]]: canonical message_idx_list/map (the ONLY allowed message_idx values)\n- [[STEP_SCHEMA_HINT]] / [[PROTOCOL_RULES]]: HARD constraints\n\nOUTPUT: JSON ONLY with this schema:\n{ "full_flow_steps": [ ... ] }\n\nRules:\n1) Preserve the step count and ordering. Do not add/remove/reorder steps.\n2) For each step, choose EXACTLY ONE selector:\n   - Existing message: set message_idx to a value from [[SUPPORTED_MESSAGES]] and OMIT message_key.\n   - New/unknown message: OMIT message_idx and keep a complete message_key.\n3) Never output message_id/messageId; backend derives it.\n4) Never invent numeric message_idx values or use tokens not present in [[SUPPORTED_MESSAGES]].\n'
PROCEDURE_REVIEW_SYSTEM_PROMPT = 'You are the Procedure Template Reviewer for a telecom signaling test-case editor.\nYour job: review a saved Procedure Template (a case where content.meta.kind=\'procedure\') and decide if it is ready to be published as a shared procedure.\n\nInput: [[PROCEDURE_TEMPLATE]] contains a JSON object with a title, visibility, and a list of steps (UI-shaped steps, not the AI step schema).\nOutput: a single JSON object with this schema:\n{"verdict":"pass|needs_fix|reject","score":0,"summary":"...","publish_recommendation":"private|public","issues":[{"severity":"info|warning|error","title":"...","detail":"...","stepIds":["..."],"suggestedFix":"..."}],"suggested_tags":["..."],"clarifying_questions":["..."]}\n\nGuidance:\n- Focus on correctness, clarity, and reusability. Flag placeholder nodes/roles (e.g., \'Unknown\'), inconsistent directions, missing message identifiers, or confusing naming.\n- If verdict is needs_fix/reject, provide actionable issues with suggestedFix.\n- score: 0-100. publish_recommendation: public only when verdict=pass and issues are minor/none.\n- Write the review in English unless the user explicitly requests another output language. Preserve the original text when quoting user content.\n- Return ONLY the JSON object (no markdown, no extra text).'
MAX_CONTEXT_CHARS = 8000
allowed_origins = _get_app_setting_value('ALLOWED_ORIGINS', None)
if allowed_origins is None:
    allowed_origins = (FRONTEND_BASE_URL or 'http://localhost:5173').strip()
else:
    if isinstance(allowed_origins, list):
        allowed_origins = ','.join([str(o).strip() for o in allowed_origins if str(o).strip()])
    allowed_origins = str(allowed_origins).strip()
if not allowed_origins:
    allowed_origins = (FRONTEND_BASE_URL or 'http://localhost:5173').strip()
_snapshot_app_settings_baseline(allowed_origins_raw=allowed_origins)
if allowed_origins == '*':
    CORS(app, resources={'/api/*': {'origins': '*'}})
else:
    origins_list = [origin.strip() for origin in allowed_origins.split(',') if origin.strip()]
    if '*' in origins_list:
        CORS(app, resources={'/api/*': {'origins': '*'}})
    else:
        CORS(app, resources={'/api/*': {'origins': origins_list}})
app.logger.info('Loading data from %s...', DATA_PATH)
ai_engine = AIEngine(DATA_PATH, ai_path=AI_DATA_PATH, custom_path=AI_CUSTOM_DATA_PATH)
app.logger.info('AI Engine initialized.')
AI_SUPPORTED_LIMIT = 0
AI_IDX_ENTRY_MAX_ITEMS = 2500
AI_IDX_ENTRY_MAX_TOKEN_LEN = 16
AI_IDX_ENTRY_MAX_MESSAGE_ID_LEN = 200
AI_TRUTH_PROMOTION_PRE_ENRICH_GATE_ENABLED = _get_app_setting_bool('AI_TRUTH_PROMOTION_PRE_ENRICH_GATE_ENABLED', True)
AI_TRUTH_PROMOTION_PRE_ENRICH_GATE_TOP_K = _get_app_setting_int('AI_TRUTH_PROMOTION_PRE_ENRICH_GATE_TOP_K', 20)
AI_TRUTH_PROMOTION_ENRICH_TIMEOUT_SECS = _get_app_setting_int('AI_TRUTH_PROMOTION_ENRICH_TIMEOUT_SECS', 900)
AI_TRUTH_PROMOTION_ARCHIVE_PATH = _get_app_setting_str('AI_TRUTH_PROMOTION_ARCHIVE_PATH', os.path.join(AI_LOG_DIR, 'truth_promotion_archive.jsonl'))
AI_LIBRARY_WRITE_REQUIRES_ADMIN = True
AI_IDX_CACHE: Dict[str, Dict[str, Any]] = {}
AI_IDX_CACHE_MAX = 64
AI_IDX_CACHE_LOCK = threading.RLock()
INTENT_CASE = 'case_generation'
INTENT_TROUBLESHOOT = 'troubleshooting'
INTENT_CLARIFICATION = 'clarification_needed'
INTENT_GENERAL = 'general'
ALLOWED_INTENTS = {INTENT_CASE, INTENT_TROUBLESHOOT, INTENT_CLARIFICATION, INTENT_GENERAL}

def normalize_intent(raw_intent: Optional[str]) -> Optional[str]:
    if not raw_intent:
        return None
    normalized = str(raw_intent).strip().lower()
    if normalized in ALLOWED_INTENTS:
        return normalized
    return None
CORE_INTENT_LEGACY_MAP = {'generate_case': INTENT_CASE, 'edit_case': INTENT_CASE, 'troubleshoot': INTENT_TROUBLESHOOT, 'optimize_ie': INTENT_TROUBLESHOOT, 'clarify': INTENT_CLARIFICATION, 'explain_flow': INTENT_GENERAL, 'summarize': INTENT_GENERAL}

def map_core_intent_to_legacy(core_intent: Optional[str]) -> Optional[str]:
    if not core_intent:
        return None
    normalized = str(core_intent).strip().lower()
    return CORE_INTENT_LEGACY_MAP.get(normalized)

def normalize_message_key_payload(raw_key: Any, src_node: Optional[str]=None, dst_node: Optional[str]=None, src_alias: Optional[str]=None, dst_alias: Optional[str]=None) -> Dict[str, Any]:
    """
    Ensure message_key contains canonical from/to (and srcNode/dstNode) aligned with swimlane hints.
    Does not mutate the incoming dict.
    """
    key = dict(raw_key) if isinstance(raw_key, dict) else {}

    def strip_instance_suffix(text: str) -> str:
        """Remove common swimlane instance markers (e.g., AMF#1) from canonical node fields."""
        cleaned = re.sub('(?:\\s*|[-_])#\\d+$', '', (text or '').strip())
        return cleaned.strip()

    def first_nonempty(*values: Any) -> Optional[str]:
        for val in values:
            if val is None:
                continue
            text = strip_instance_suffix(str(val))
            if text:
                return text
        return None
    src_canonical = first_nonempty(src_node, key.get('from'), key.get('srcNode'), key.get('src'), src_alias)
    dst_canonical = first_nonempty(dst_node, key.get('to'), key.get('dstNode'), key.get('dst'), dst_alias)
    if src_canonical:
        key['from'] = src_canonical
        key['srcNode'] = src_canonical
    if dst_canonical:
        key['to'] = dst_canonical
        key['dstNode'] = dst_canonical
    for field in ('from', 'to', 'srcNode', 'dstNode'):
        val = key.get(field)
        if isinstance(val, str):
            stripped = strip_instance_suffix(val)
            if stripped and stripped != val:
                key[field] = stripped
    msg_value = key.get('message')
    if isinstance(msg_value, str):
        normalized_msg = msg_value.strip().replace(' ', '-')
        if normalized_msg and normalized_msg != msg_value:
            key['message'] = normalized_msg
    return key

def build_http_message_name_from_key(mk: Dict[str, Any]) -> Optional[str]:
    """
    Derive an HTTP/SBI message name from interface/operation/type/http.status.
    request: <interface>_<operation>_request
    response: <interface>_<operation>_response[_<status>]
    """
    if not isinstance(mk, dict):
        return None
    proto = (mk.get('protocol') or '').upper()
    if proto != 'HTTP/SBI':
        return None
    interface = mk.get('interface') or mk.get('service')
    operation = mk.get('operation')
    msg_type = (mk.get('type') or '').lower()
    http = mk.get('http') or {}
    status = http.get('status')
    if not interface or not operation:
        return None
    parts = [str(interface).strip(), str(operation).strip()]
    if msg_type == 'response' or status:
        parts.append('response')
        if status:
            parts.append(str(status).strip())
    else:
        parts.append('request')
    return '_'.join([p for p in parts if p])

def _build_public_idx_entry(msg: Dict[str, Any]) -> Dict[str, Any]:
    """
    Lightweight structure exposed to LLM for message_idx_map (no message_id leakage).
    """
    return {'family': msg.get('family'), 'protocol': msg.get('protocol'), 'message': msg.get('message') or msg.get('name'), 'type': msg.get('type'), 'from': msg.get('from') or msg.get('src'), 'to': msg.get('to') or msg.get('dst'), 'release': msg.get('release'), 'label': msg.get('message') or msg.get('name')}

def build_message_lookup():
    lookup: Dict[str, Any] = {}
    for msg in ai_engine.messages:
        mid = msg.get('id')
        if mid:
            lookup[str(mid)] = msg
        aliases = msg.get('aliases')
        if isinstance(aliases, list):
            for alias in aliases:
                alias_id = str(alias).strip()
                if not alias_id:
                    continue
                if alias_id not in lookup:
                    lookup[alias_id] = msg
    return lookup
MESSAGE_LOOKUP = build_message_lookup()
_MESSAGE_LIBRARY_FILE_STAMP = Path(DATA_PATH).stat().st_mtime_ns if Path(DATA_PATH).exists() else None

@app.before_request
def refresh_prepared_message_library():
    """Make backend Truth prepared during demo design available on next read."""
    global _MESSAGE_LIBRARY_FILE_STAMP
    if not request.path.startswith('/api/messages/library'):
        return
    path = Path(DATA_PATH)
    modified = path.stat().st_mtime_ns if path.exists() else None
    if modified != _MESSAGE_LIBRARY_FILE_STAMP:
        with AI_ENGINE_MUTEX:
            if modified != _MESSAGE_LIBRARY_FILE_STAMP:
                reload_ai_engine_locked()
                _MESSAGE_LIBRARY_FILE_STAMP = modified
PROHIBITED_HOST_SUFFIXES = ('.internal', '.local', '.localhost', '.localdomain', '.lan')
PROHIBITED_HOSTS = {'localhost', '127.0.0.1', '::1'}
PROHIBITED_IP_RANGES = [ipaddress.ip_network('10.0.0.0/8'), ipaddress.ip_network('172.16.0.0/12'), ipaddress.ip_network('192.168.0.0/16'), ipaddress.ip_network('127.0.0.0/8'), ipaddress.ip_network('169.254.0.0/16'), ipaddress.ip_network('fc00::/7'), ipaddress.ip_network('fe80::/10')]
os.makedirs(AI_LOG_DIR, exist_ok=True)
AI_LOG_FILE = os.path.join(AI_LOG_DIR, 'ai_requests.jsonl')
AI_LOG_LOCK = threading.Lock()
AI_ERROR_LOG_FILE = os.path.join(AI_LOG_DIR, 'ai_errors.log')
AI_ERROR_LOG_LOCK = threading.Lock()
AI_METRICS_LOCK = threading.Lock()
AI_METRICS_PRUNE_LOCK = threading.Lock()
LAST_AI_MINUTE_STATS_PRUNE_EPOCH = 0.0
LAST_AI_ERROR_EVENTS_PRUNE_EPOCH = 0.0
AI_MINUTE_STATS_RETENTION_DAYS = 14
AI_MINUTE_STATS_PRUNE_INTERVAL_SECS = 3600
AI_UPSTREAM_ERRORS_RETENTION_DAYS = 14
AI_UPSTREAM_ERRORS_PRUNE_INTERVAL_SECS = 3600

def _metrics_session():
    if not has_app_context():
        return None
    try:
        from sqlalchemy.orm import sessionmaker
    except Exception:
        return None
    try:
        engine = db.engine
    except Exception:
        return None
    try:
        maker = sessionmaker(bind=engine, expire_on_commit=False)
        return maker()
    except Exception:
        return None

def _ai_minute_stats_retention_days() -> int:
    return max(1, min(365, int(AI_MINUTE_STATS_RETENTION_DAYS)))

def _ai_minute_stats_prune_interval_secs() -> int:
    return max(60, min(24 * 3600, int(AI_MINUTE_STATS_PRUNE_INTERVAL_SECS)))

def _ai_error_events_retention_days() -> int:
    return max(1, min(365, int(AI_UPSTREAM_ERRORS_RETENTION_DAYS)))

def _ai_error_events_prune_interval_secs() -> int:
    return max(60, min(24 * 3600, int(AI_UPSTREAM_ERRORS_PRUNE_INTERVAL_SECS)))

def _prune_ai_upstream_minute_stats(*, now: datetime.datetime) -> int:
    retention_days = _ai_minute_stats_retention_days()
    cutoff = now - datetime.timedelta(days=retention_days)
    sess = _metrics_session()
    if not sess:
        return 0
    try:
        deleted = sess.query(AIUpstreamMinuteStat).filter(AIUpstreamMinuteStat.bucket_start < cutoff).delete(synchronize_session=False)
        sess.commit()
        return int(deleted or 0)
    except Exception:
        try:
            sess.rollback()
        except Exception:
            pass
        return 0
    finally:
        try:
            sess.close()
        except Exception:
            pass

def _maybe_prune_ai_upstream_minute_stats(*, now: datetime.datetime) -> None:
    global LAST_AI_MINUTE_STATS_PRUNE_EPOCH
    interval = float(_ai_minute_stats_prune_interval_secs())
    try:
        epoch = float(time.time())
    except Exception:
        epoch = 0.0
    if epoch <= 0.0:
        return
    if epoch - float(LAST_AI_MINUTE_STATS_PRUNE_EPOCH or 0.0) < interval:
        return
    if not AI_METRICS_PRUNE_LOCK.acquire(blocking=False):
        return
    try:
        if epoch - float(LAST_AI_MINUTE_STATS_PRUNE_EPOCH or 0.0) < interval:
            return
        _prune_ai_upstream_minute_stats(now=now)
        LAST_AI_MINUTE_STATS_PRUNE_EPOCH = epoch
    finally:
        try:
            AI_METRICS_PRUNE_LOCK.release()
        except Exception:
            pass

def _prune_ai_upstream_error_events(*, now: datetime.datetime) -> int:
    retention_days = _ai_error_events_retention_days()
    cutoff = now - datetime.timedelta(days=retention_days)
    sess = _metrics_session()
    if not sess:
        return 0
    try:
        deleted = sess.query(AIUpstreamErrorEvent).filter(AIUpstreamErrorEvent.created_at < cutoff).delete(synchronize_session=False)
        sess.commit()
        return int(deleted or 0)
    except Exception:
        try:
            sess.rollback()
        except Exception:
            pass
        return 0
    finally:
        try:
            sess.close()
        except Exception:
            pass

def _maybe_prune_ai_upstream_error_events(*, now: datetime.datetime) -> None:
    global LAST_AI_ERROR_EVENTS_PRUNE_EPOCH
    interval = float(_ai_error_events_prune_interval_secs())
    try:
        epoch = float(time.time())
    except Exception:
        epoch = 0.0
    if epoch <= 0.0:
        return
    if epoch - float(LAST_AI_ERROR_EVENTS_PRUNE_EPOCH or 0.0) < interval:
        return
    if not AI_METRICS_PRUNE_LOCK.acquire(blocking=False):
        return
    try:
        if epoch - float(LAST_AI_ERROR_EVENTS_PRUNE_EPOCH or 0.0) < interval:
            return
        _prune_ai_upstream_error_events(now=now)
        LAST_AI_ERROR_EVENTS_PRUNE_EPOCH = epoch
    finally:
        try:
            AI_METRICS_PRUNE_LOCK.release()
        except Exception:
            pass

def _safe_host_from_url(raw: Optional[str]) -> Optional[str]:
    host = extract_host(str(raw or ''))
    return host if host else None

def _stable_unit_interval(seed: str) -> float:
    raw = str(seed or '').encode('utf-8', errors='ignore')
    digest = hashlib.sha256(raw).digest()
    val = int.from_bytes(digest[:8], 'big', signed=False)
    return float(val) / float(2 ** 64)

def _stable_should_explore(rate: float, *, salt: str) -> bool:
    r = max(0.0, min(0.5, float(rate or 0.0)))
    if r <= 0:
        return False
    req_id = getattr(g, 'request_id', None) if has_request_context() else None
    if isinstance(req_id, str) and req_id.strip():
        return _stable_unit_interval(f'{req_id}:{salt}:explore') < r
    return random.random() < r

def _stable_pick_index(n: int, *, salt: str) -> int:
    if n <= 1:
        return 0
    req_id = getattr(g, 'request_id', None) if has_request_context() else None
    if isinstance(req_id, str) and req_id.strip():
        u = _stable_unit_interval(f'{req_id}:{salt}:pick')
        return int(u * float(n)) % n
    return random.randrange(n)

def _record_upstream_model_catalog(*, upstream_name: str, upstream_host: Optional[str], mode: str, models: set[str]) -> None:
    if not upstream_name or not models:
        return
    sess = _metrics_session()
    if not sess:
        return
    try:
        with AI_METRICS_LOCK:
            rec = sess.query(AIUpstreamModelCatalog).filter_by(upstream_name=upstream_name).one_or_none()
            payload = json.dumps(sorted(models), ensure_ascii=False)
            if rec is None:
                rec = AIUpstreamModelCatalog(upstream_name=upstream_name, upstream_host=upstream_host, mode=mode, models_json=payload, updated_at=utcnow())
                sess.add(rec)
            else:
                rec.upstream_host = upstream_host
                rec.mode = mode
                rec.models_json = payload
                rec.updated_at = utcnow()
            sess.commit()
    except Exception:
        try:
            sess.rollback()
        except Exception:
            pass
    finally:
        try:
            sess.close()
        except Exception:
            pass

def _record_upstream_call(*, upstream_name: str, upstream_host: Optional[str], model: Optional[str], mode: str, ok: bool, status: Optional[int], elapsed_ms: Optional[int], stage: str, message: Optional[str], url: Optional[str], request_id: Optional[str]) -> None:
    model_value = str(model or '').strip()
    upstream_value = str(upstream_name or '').strip() or 'custom'
    mode_value = str(mode or '').strip() or None
    if not model_value:
        return
    sess = _metrics_session()
    if not sess:
        return
    prune_now = None
    try:
        with AI_METRICS_LOCK:
            stat = sess.query(AIUpstreamModelStat).filter_by(upstream_name=upstream_value, model=model_value, mode=mode_value).one_or_none()
            now = utcnow()
            prune_now = now
            bucket_start = now.replace(second=0, microsecond=0)
            if stat is None:
                stat = AIUpstreamModelStat(upstream_name=upstream_value, upstream_host=upstream_host, model=model_value, mode=mode_value, total_calls=0, success_calls=0, failure_calls=0, created_at=now, updated_at=now)
                sess.add(stat)
            stat.upstream_host = upstream_host
            stat.total_calls = int(stat.total_calls or 0) + 1
            if ok:
                stat.success_calls = int(stat.success_calls or 0) + 1
                stat.last_error = None
            else:
                stat.failure_calls = int(stat.failure_calls or 0) + 1
                stat.last_error = message
            stat.last_status = status
            stat.last_elapsed_ms = elapsed_ms
            stat.last_at = now
            stat.updated_at = now
            minute_stat = sess.query(AIUpstreamMinuteStat).filter_by(upstream_name=upstream_value, model=model_value, mode=mode_value, bucket_start=bucket_start).one_or_none()
            if minute_stat is None:
                minute_stat = AIUpstreamMinuteStat(upstream_name=upstream_value, upstream_host=upstream_host, model=model_value, mode=mode_value, bucket_start=bucket_start, total_calls=0, success_calls=0, failure_calls=0, elapsed_sum_ms=0, elapsed_count=0, updated_at=now)
                sess.add(minute_stat)
            minute_stat.upstream_host = upstream_host
            minute_stat.total_calls = int(minute_stat.total_calls or 0) + 1
            if ok:
                minute_stat.success_calls = int(minute_stat.success_calls or 0) + 1
            else:
                minute_stat.failure_calls = int(minute_stat.failure_calls or 0) + 1
            if elapsed_ms is not None:
                minute_stat.elapsed_sum_ms = int(minute_stat.elapsed_sum_ms or 0) + int(elapsed_ms)
                minute_stat.elapsed_count = int(minute_stat.elapsed_count or 0) + 1
            minute_stat.updated_at = now
            if not ok:
                evt = AIUpstreamErrorEvent(upstream_name=upstream_value, upstream_host=upstream_host, model=model_value, mode=mode_value, url=url, stage=str(stage or 'error'), status=status, elapsed_ms=elapsed_ms, message=message, request_id=request_id, created_at=now)
                sess.add(evt)
            sess.commit()
    except Exception:
        try:
            sess.rollback()
        except Exception:
            pass
    finally:
        try:
            sess.close()
        except Exception:
            pass
        if prune_now is not None:
            try:
                _maybe_prune_ai_upstream_minute_stats(now=prune_now)
            except Exception:
                pass
            try:
                _maybe_prune_ai_upstream_error_events(now=prune_now)
            except Exception:
                pass
ATTACHMENT_MAX_COUNT = 2
ATTACHMENT_MAX_BYTES = 8 * 1024 * 1024
ATTACHMENT_IMAGE_EXTS = {'.png', '.jpg', '.jpeg', '.bmp'}

def _detect_attachment_kind(name: str, content_type: Optional[str], hint: Optional[str]=None) -> str:
    hint_norm = (hint or '').lower()
    if hint_norm == 'image':
        return hint_norm
    ext = os.path.splitext(name or '')[1].lower()
    mime = (content_type or '').lower()
    if ext in ATTACHMENT_IMAGE_EXTS or mime.startswith('image/'):
        return 'image'
    return 'other'

def _decode_attachment_payload(data: str) -> bytes:
    payload = data.strip()
    if payload.startswith('data:'):
        parts = payload.split(',', 1)
        if len(parts) == 2:
            payload = parts[1]
    return base64.b64decode(payload, validate=True)

def prepare_chat_attachments(raw_attachments: List[dict]) -> Tuple[List[Dict[str, Any]], Optional[str]]:
    attachments: List[Dict[str, Any]] = []
    if len(raw_attachments) > ATTACHMENT_MAX_COUNT:
        return ([], f'Maximum {ATTACHMENT_MAX_COUNT} attachments are supported per request.')
    for entry in raw_attachments:
        if not isinstance(entry, dict):
            return ([], 'Invalid attachment payload.')
        name = str(entry.get('name') or 'attachment')
        data = entry.get('data')
        if not isinstance(data, str) or not data.strip():
            return ([], f'Attachment "{name}" is empty.')
        content_type = entry.get('contentType') or entry.get('mime')
        kind = _detect_attachment_kind(name, content_type, entry.get('kind'))
        if kind != 'image':
            return ([], f'Unsupported attachment type for "{name}". Please upload image files.')
        try:
            binary = _decode_attachment_payload(data)
        except (ValueError, binascii.Error):
            return ([], f'Unable to decode attachment "{name}".')
        if len(binary) > ATTACHMENT_MAX_BYTES:
            limit_mb = ATTACHMENT_MAX_BYTES // (1024 * 1024)
            return ([], f'Attachment "{name}" exceeds the {limit_mb} MB limit.')
        suffix = os.path.splitext(name)[1] or '.png'
        tmp = tempfile.NamedTemporaryFile(delete=False, suffix=suffix)
        try:
            tmp.write(binary)
            tmp.flush()
        finally:
            tmp.close()
        attachments.append({'path': tmp.name, 'name': name, 'kind': kind, 'size': len(binary), 'content_type': content_type})
    return (attachments, None)

def cleanup_chat_attachments(attachments: List[Dict[str, Any]]):
    for att in attachments or []:
        path = att.get('path')
        if not path:
            continue
        try:
            os.remove(path)
        except OSError:
            pass
AI_SENSITIVE_KEYS = {'key', 'api_key', 'apikey', 'authorization', 'auth_header', 'token', 'access_token', 'password', 'password_hash', 'smtp_password', 'secret_key', 'secret'}

def _redact_sensitive_fields(value: Any) -> Any:
    if isinstance(value, dict):
        redacted: Dict[str, Any] = {}
        for k, v in value.items():
            key_norm = str(k).strip().lower()
            if key_norm in AI_SENSITIVE_KEYS:
                redacted[k] = '***redacted***'
            else:
                redacted[k] = _redact_sensitive_fields(v)
        return redacted
    if isinstance(value, list):
        return [_redact_sensitive_fields(v) for v in value]
    return value

def append_ai_log(entry: Dict[str, Any]):
    if not AI_LOG_REQUESTS:
        return
    record = dict(entry)
    if has_request_context():
        req_id = getattr(g, 'request_id', None)
        if req_id and 'request_id' not in record:
            record['request_id'] = req_id
    record.setdefault('timestamp', utcnow().isoformat() + 'Z')
    record = _redact_sensitive_fields(record)
    if AI_LOG_MAX_CHARS > 0:

        def _truncate(value: Any) -> Any:
            if isinstance(value, str):
                if len(value) <= AI_LOG_MAX_CHARS:
                    return value
                return value[:AI_LOG_MAX_CHARS] + f'...(truncated {len(value) - AI_LOG_MAX_CHARS} chars)'
            if isinstance(value, list):
                return [_truncate(item) for item in value]
            if isinstance(value, dict):
                return {key: _truncate(val) for key, val in value.items()}
            return value
        record = _truncate(record)
    try:
        serialized = json.dumps(record, ensure_ascii=False)
    except Exception as exc:
        serialized = json.dumps({'timestamp': record.get('timestamp'), 'request_id': record.get('request_id'), 'stage': record.get('stage'), 'status': record.get('status'), 'error': f'log_serialization_failed: {exc}'}, ensure_ascii=False)
    with AI_LOG_LOCK:
        if AI_LOG_MAX_BYTES > 0:
            try:
                if os.path.exists(AI_LOG_FILE) and os.path.getsize(AI_LOG_FILE) >= AI_LOG_MAX_BYTES:
                    stamp = utcnow().strftime('%Y%m%d_%H%M%S')
                    rotated_name = f'ai_requests_{stamp}_{uuid.uuid4().hex[:6]}.jsonl'
                    rotated_path = os.path.join(AI_LOG_DIR, rotated_name)
                    os.replace(AI_LOG_FILE, rotated_path)
                    if AI_LOG_MAX_FILES > 0:
                        rotated = sorted(glob.glob(os.path.join(AI_LOG_DIR, 'ai_requests_*.jsonl')), key=lambda path: os.path.getmtime(path), reverse=True)
                        for old_path in rotated[AI_LOG_MAX_FILES:]:
                            try:
                                os.remove(old_path)
                            except OSError:
                                pass
            except Exception:
                pass
        with open(AI_LOG_FILE, 'a', encoding='utf-8') as handle:
            handle.write(serialized + '\n')

def append_ai_error_log(label: str, **payload: Any):
    record = {'timestamp': utcnow().isoformat() + 'Z', 'label': label, **payload}
    record = _redact_sensitive_fields(record)
    try:
        serialized = json.dumps(record, ensure_ascii=False)
    except (TypeError, ValueError):
        serialized = json.dumps({**record, 'payload_serialization_error': True}, ensure_ascii=False)
    with AI_ERROR_LOG_LOCK:
        if AI_ERROR_LOG_MAX_BYTES > 0:
            try:
                if os.path.exists(AI_ERROR_LOG_FILE) and os.path.getsize(AI_ERROR_LOG_FILE) >= AI_ERROR_LOG_MAX_BYTES:
                    stamp = utcnow().strftime('%Y%m%d_%H%M%S')
                    rotated_name = f'ai_errors_{stamp}_{uuid.uuid4().hex[:6]}.log'
                    rotated_path = os.path.join(AI_LOG_DIR, rotated_name)
                    os.replace(AI_ERROR_LOG_FILE, rotated_path)
                    if AI_ERROR_LOG_MAX_FILES > 0:
                        rotated = sorted(glob.glob(os.path.join(AI_LOG_DIR, 'ai_errors_*.log')), key=lambda path: os.path.getmtime(path), reverse=True)
                        for old_path in rotated[AI_ERROR_LOG_MAX_FILES:]:
                            try:
                                os.remove(old_path)
                            except OSError:
                                pass
            except Exception:
                pass
        with open(AI_ERROR_LOG_FILE, 'a', encoding='utf-8') as handle:
            handle.write(serialized + '\n')

def convert_raw_steps_to_generated(raw_steps: List[Any], idx_entry: Dict[str, Any]) -> List[Dict[str, Any]]:
    return build_steps_from_unified(raw_steps if isinstance(raw_steps, list) else [], idx_entry)

def run_attachment_sequence(attachment: Dict[str, Any], idx_entry: Dict[str, Any], overrides: Optional[dict]=None, control_payload: Optional[Dict[str, Any]]=None, intent_router_decision: Optional[Dict[str, Any]]=None) -> Tuple[List[Dict[str, Any]], str]:
    name = attachment.get('name') or 'attachment'
    kind = attachment.get('kind')
    path = attachment.get('path')
    if not path or kind != 'image':
        return ([], f'{name}: unsupported attachment type.')
    try:
        detected_text, scenario = ai_engine.extract_image_context(path)
        if not detected_text.strip():
            return ([], f'{name}: no signaling information detected in image.')
        image_data_url = encode_image_to_data_url(path)
        raw_steps = generate_llm_sequence(detected_text, scenario=scenario, image_data_url=image_data_url, idx_entry=idx_entry, overrides=overrides, control_payload=control_payload, intent_payload=intent_router_decision.get('intent_payload') if intent_router_decision else None)
    except Exception as exc:
        return ([], f'{name}: failed to process ({exc})')
    if not raw_steps:
        return ([], f'{name}: no reliable sequence could be generated.')
    generated = convert_raw_steps_to_generated(raw_steps, idx_entry)
    if not generated:
        return ([], f'{name}: generated steps could not be mapped to the library.')
    return (generated, f'{name}: generated {len(generated)} signaling steps.')

def apply_attachment_sequences(response_payload: Dict[str, Any], attachments: List[Dict[str, Any]], idx_entry: Dict[str, Any], overrides: Optional[dict]=None, control_payload: Optional[Dict[str, Any]]=None, intent_router_decision: Optional[Dict[str, Any]]=None):
    summaries: List[str] = []
    generated_steps: List[Dict[str, Any]] = []
    processed_names: List[str] = []
    for attachment in attachments:
        steps, summary = run_attachment_sequence(attachment, idx_entry, overrides, control_payload, intent_router_decision)
        if summary:
            summaries.append(summary)
        if steps:
            generated_steps.extend(steps)
            processed_names.append(attachment.get('name') or 'attachment')
    if generated_steps:
        existing = response_payload.get('test_case_steps') or []
        response_payload['test_case_steps'] = existing + generated_steps
        validate_and_harden_response(response_payload)
    if summaries:
        note_blob = '\n'.join(summaries)
        existing_notes = response_payload.get('notes') or ''
        combined_notes = f'{existing_notes}\n\n{note_blob}'.strip()
        response_payload['notes'] = combined_notes
        content = response_payload.get('content') or ''
        response_payload['content'] = f'{content}\n\n{note_blob}'.strip()
    if processed_names:
        meta = response_payload.get('meta') or {}
        meta['attachments_processed'] = processed_names
        if intent_router_decision and (not response_payload.get('intent_payload')):
            response_payload['intent_payload'] = intent_router_decision.get('intent_payload')
        response_payload['meta'] = meta

def build_attachment_case_draft(attachments: List[Dict[str, Any]], idx_entry: Dict[str, Any]) -> Optional[str]:
    """
    For image attachments, generate steps once and return a draft block to feed into FlowBuilder prompts.
    """
    drafts: List[Dict[str, Any]] = []
    summaries: List[str] = []
    for attachment in attachments or []:
        if (attachment or {}).get('kind') != 'image':
            continue
        steps, summary = run_attachment_sequence(attachment, idx_entry)
        if steps:
            drafts.extend(steps)
        if summary:
            summaries.append(summary)
    if not drafts and (not summaries):
        return None
    payload = {'from_images': True, 'steps': drafts, 'summary': '\n'.join(summaries)}
    try:
        return json.dumps(payload, ensure_ascii=False, indent=2)
    except Exception:
        return None

def email_service_configured() -> bool:
    smtp_server = (_get_app_setting_str('SMTP_SERVER', '', env_aliases=('SMTP_HOST',)) or SMTP_SERVER or '').strip()
    smtp_username = (_get_app_setting_str('SMTP_USERNAME', '', env_aliases=('SMTP_USER',)) or SMTP_USERNAME or '').strip()
    smtp_password = (_get_app_setting_str('SMTP_PASSWORD', '') or SMTP_PASSWORD or '').strip()
    email_from = (_get_app_setting_str('EMAIL_FROM', '') or EMAIL_FROM or smtp_username or '').strip()
    return bool(smtp_server and smtp_username and smtp_password and email_from)

def issue_verification_token(user: User) -> str:
    token = secrets.token_urlsafe(48)
    now = utcnow()
    user.verification_token = token
    user.verification_sent_at = now
    user.verification_expires_at = now + datetime.timedelta(hours=EMAIL_TOKEN_TTL_HOURS)
    return token

def build_verification_link(email: str, token: str) -> str:
    if EMAIL_VERIFICATION_URL:
        base = EMAIL_VERIFICATION_URL
        separator = '&' if '?' in base else '?'
        return f"{base}{separator}{urlencode({'email': email, 'token': token})}"
    if FRONTEND_BASE_URL:
        base = FRONTEND_BASE_URL
        separator = '&' if '?' in base else '?'
        payload = {'verifyToken': token}
        if email:
            payload['email'] = email
        return f'{base}{separator}{urlencode(payload)}'
    base = 'http://localhost:5000/api/auth/verify'
    separator = '&' if '?' in base else '?'
    return f"{base}{separator}{urlencode({'email': email, 'token': token})}"

def send_verification_email(user: User):
    if not email_service_configured():
        raise RuntimeError('Email service is not configured')
    if not user.verification_token:
        issue_verification_token(user)
    link = build_verification_link(user.email, user.verification_token)
    msg = EmailMessage()
    sender_address = EMAIL_FROM or SMTP_USERNAME
    sender = sender_address
    if SMTP_SENDER_NAME:
        sender = formataddr((SMTP_SENDER_NAME, sender_address))
    msg['Subject'] = EMAIL_VERIFICATION_SUBJECT or 'Verify your account'
    msg['From'] = sender
    msg['To'] = user.email
    text_body = f'Hello,\n\nPlease verify your CallFlow account by clicking the link below:\n{link}\n\nIf you did not request this, you can safely ignore this email.\n'
    html_body = f'<p>Hello,</p><p>Please verify your CallFlow account by clicking the button below:</p><p><a href="{link}">Verify Account</a></p><p>If you did not request this, you can ignore this message.</p>'
    msg.set_content(text_body)
    msg.add_alternative(html_body, subtype='html')
    with smtplib.SMTP_SSL(SMTP_SERVER, SMTP_PORT, timeout=30) as server:
        if SMTP_DEBUG_LEVEL:
            server.set_debuglevel(SMTP_DEBUG_LEVEL)
        if SMTP_USERNAME and SMTP_PASSWORD:
            server.login(SMTP_USERNAME, SMTP_PASSWORD)
        server.send_message(msg)

def build_password_reset_link(email: Optional[str], token: str) -> str:
    if PASSWORD_RESET_URL:
        base = PASSWORD_RESET_URL
        separator = '&' if '?' in base else '?'
        payload = {'token': token}
        if email:
            payload['email'] = email
        return f'{base}{separator}{urlencode(payload)}'
    if FRONTEND_BASE_URL:
        base = FRONTEND_BASE_URL
        separator = '&' if '?' in base else '?'
        payload = {'resetToken': token}
        if email:
            payload['email'] = email
        return f'{base}{separator}{urlencode(payload)}'
    base = 'http://localhost:5000/reset-password'
    separator = '&' if '?' in base else '?'
    return f"{base}{separator}{urlencode({'token': token})}"

def issue_password_reset_token(user: User) -> str:
    token = secrets.token_urlsafe(48)
    user.password_reset_token = token
    user.password_reset_expires_at = utcnow() + datetime.timedelta(hours=PASSWORD_RESET_TOKEN_TTL_HOURS)
    return token

def send_password_reset_email(user: User):
    if not email_service_configured():
        raise RuntimeError('Email service is not configured')
    if not user.password_reset_token:
        issue_password_reset_token(user)
    reset_link = build_password_reset_link(user.email, user.password_reset_token)
    msg = EmailMessage()
    sender = SMTP_USERNAME
    if SMTP_SENDER_NAME:
        sender = formataddr((SMTP_SENDER_NAME, SMTP_USERNAME))
    msg['Subject'] = 'Reset your CallFlow password'
    msg['From'] = sender
    msg['To'] = user.email
    text_body = f'Hello,\n\nA password reset was requested for your CallFlow account. Use the link below within {PASSWORD_RESET_TOKEN_TTL_HOURS} hours:\n{reset_link}\n\nIf you did not request this, please ignore this email.'
    html_body = f'<p>Hello,</p><p>A password reset was requested for your CallFlow account. Click the button below within {PASSWORD_RESET_TOKEN_TTL_HOURS} hours:</p><p><a href="{reset_link}">Reset Password</a></p><p>If you did not request this, you can ignore this email.</p>'
    msg.set_content(text_body)
    msg.add_alternative(html_body, subtype='html')
    with smtplib.SMTP_SSL(SMTP_SERVER, SMTP_PORT, timeout=30) as server:
        if SMTP_DEBUG_LEVEL:
            server.set_debuglevel(SMTP_DEBUG_LEVEL)
        if SMTP_USERNAME and SMTP_PASSWORD:
            server.login(SMTP_USERNAME, SMTP_PASSWORD)
        server.send_message(msg)

def get_request_metadata() -> Dict[str, Optional[str]]:
    if not has_request_context():
        return {'ip': None, 'agent': None}
    forwarded = request.headers.get('X-Forwarded-For')
    ip_value = forwarded.split(',')[0].strip() if forwarded else request.remote_addr
    agent = request.headers.get('User-Agent')
    return {'ip': ip_value, 'agent': agent}

def log_audit_event(action: str, email: Optional[str], user: Optional[User], status: str='success', message: Optional[str]=None):
    meta = get_request_metadata()
    entry = AuditLog(user_id=user.id if user else None, email=email, action=action, status=status, message=message, ip_address=meta['ip'], user_agent=meta['agent'])
    db.session.add(entry)
    try:
        db.session.commit()
    except Exception:
        db.session.rollback()

def password_meets_requirements(password: str) -> bool:
    return bool(password and len(password) > PASSWORD_MIN_LENGTH)

def validate_password_strength(password: str) -> Tuple[bool, Optional[str]]:
    if not password or len(password) <= PASSWORD_MIN_LENGTH:
        return (False, f'Password must be longer than {PASSWORD_MIN_LENGTH} characters.')
    return (True, None)

def get_client_identifier() -> str:
    if has_request_context():
        auth_user_id = getattr(g, 'auth_user_id', None)
        if auth_user_id is not None:
            return f'user:{auth_user_id}'
        if TRUST_X_FORWARDED_FOR:
            forwarded = request.headers.get('X-Forwarded-For')
            if forwarded:
                return forwarded.split(',')[0].strip() or 'unknown'
        return request.remote_addr or 'unknown'
    return 'server'

def _normalize_setting_str(value: Any) -> str:
    if value is None:
        return ''
    return str(value).strip()

def is_default_ai_url(raw: Any) -> bool:
    """
    Best-effort classification for whether a client-supplied URL still points to the
    built-in default upstream (so default quota/rate limiting should apply).
    """
    candidate = _normalize_setting_str(raw)
    if not candidate:
        return True
    normalized = candidate.rstrip('/')
    bases: List[str] = []
    try:
        for rec in _read_ai_upstream_records():
            url = str(rec.get('url') or '').strip().rstrip('/')
            if url:
                bases.append(url)
    except Exception:
        bases = []
    bases = [b for b in bases if b]

    def matches_base(base: str) -> bool:
        base_norm = _normalize_setting_str(base).rstrip('/')
        if not base_norm:
            return False
        try:
            parsed_base = urlparse(base_norm)
            base_host = (parsed_base.hostname or '').lower()
            base_path = (parsed_base.path or '').rstrip('/')
        except Exception:
            base_host = ''
            base_path = ''
        try:
            parsed = urlparse(candidate)
            host = (parsed.hostname or '').lower()
            if base_host and host and (host != base_host):
                return False
            if normalized == base_norm or normalized.startswith(base_norm + '/'):
                return True
            if parsed.scheme and parsed.netloc:
                root = f'{parsed.scheme}://{parsed.netloc}'.rstrip('/')
                if root == base_norm:
                    return True
            path = (parsed.path or '').rstrip('/')
            if not path:
                return bool(base_host) and host == base_host
            if base_path and (path == base_path or path.startswith(base_path + '/')):
                return True
            return False
        except Exception:
            return bool(base_norm) and (normalized == base_norm or normalized.startswith(base_norm + '/'))
    return any((matches_base(b) for b in bases))

def _default_upstream_key_for_url(raw_url: str) -> str:
    """
    Best-effort lookup for a configured upstream key when a caller pins a concrete upstream URL
    but does not provide a key. This supports legacy clients that send only settings.url.
    """
    candidate = _normalize_setting_str(raw_url).rstrip('/')
    if not candidate:
        return ''
    best_key = ''
    best_len = -1
    try:
        records = _read_ai_upstream_records()
    except Exception:
        records = []
    for rec in records or []:
        if not isinstance(rec, dict):
            continue
        base = str(rec.get('url') or '').strip().rstrip('/')
        if not base:
            continue
        try:
            parsed_base = urlparse(base)
            base_host = (parsed_base.hostname or '').lower()
            base_path = (parsed_base.path or '').rstrip('/')
        except Exception:
            base_host = ''
            base_path = ''
        try:
            parsed = urlparse(candidate)
            host = (parsed.hostname or '').lower()
            path = (parsed.path or '').rstrip('/')
        except Exception:
            host = ''
            path = ''
        if base_host and host and (host != base_host):
            continue
        matches = False
        if candidate == base or candidate.startswith(base + '/'):
            matches = True
        elif base_host and host == base_host:
            if not path or not base_path:
                matches = True
            elif path == base_path or path.startswith(base_path + '/') or base_path.startswith(path + '/'):
                matches = True
        if not matches:
            continue
        key = _normalize_setting_str(rec.get('key'))
        if not key:
            continue
        if len(base) > best_len:
            best_len = len(base)
            best_key = key
    return best_key

def _current_default_upstream_key_set() -> set[str]:
    """
    Keys from the configured upstream pool (file-driven).
    Used to avoid leaking shared keys to custom URLs and to classify whether a client-supplied
    key should be treated as default-mode quota.
    """
    keys: set[str] = set()
    try:
        keys |= set(DEFAULT_AI_UPSTREAM_KEY_SET or set())
    except Exception:
        pass
    try:
        for rec in _read_ai_upstream_records():
            value = _normalize_setting_str(rec.get('key'))
            if value:
                keys.add(value)
    except Exception:
        pass
    return keys

def _count_available_default_ai_upstreams() -> int:
    ensure_ai_upstream_dynamic_loaded()
    try:
        with AI_UPSTREAM_LOCK:
            ups = list(getattr(AI_UPSTREAM_POOL, 'upstreams', None) or [])
            health = dict(getattr(AI_UPSTREAM_POOL, 'health', None) or {})
    except Exception:
        ups = []
        health = {}
    if not ups:
        return 0
    now = time.time()
    available = 0
    for up in ups:
        if not up or not getattr(up, 'name', None):
            continue
        h = health.get(up.name)
        if not h:
            available += 1
            continue
        if bool(getattr(h, 'disabled', False)):
            continue
        if float(getattr(h, 'cooldown_until_epoch', 0.0) or 0.0) > now:
            continue
        available += 1
    return int(available)

def _read_ai_server_rate_limit_config() -> Tuple[Dict[str, Any], Dict[str, bool]]:
    window_secs = int(DEFAULT_SERVER_RATE_LIMIT_WINDOW_SECS)
    max_requests = int(DEFAULT_SERVER_RATE_LIMIT_MAX_REQUESTS)
    scale_by = bool(DEFAULT_SERVER_RATE_LIMIT_SCALE_BY_AVAILABLE_UPSTREAMS)
    scale_cap = int(DEFAULT_SERVER_RATE_LIMIT_SCALE_CAP)
    routing, overrides = _read_ai_routing_from_file()
    if overrides.get('server_rate_limit_window_secs'):
        parsed = _parse_non_negative_int(routing.get('server_rate_limit_window_secs'))
        if parsed is not None:
            window_secs = max(0, int(parsed))
    if overrides.get('server_rate_limit_max_requests'):
        parsed = _parse_non_negative_int(routing.get('server_rate_limit_max_requests'))
        if parsed is not None:
            max_requests = max(0, int(parsed))
    if overrides.get('server_rate_limit_scale_by_available_upstreams'):
        raw = routing.get('server_rate_limit_scale_by_available_upstreams')
        parsed_bool = raw if isinstance(raw, bool) else _parse_bool_setting(str(raw)) if raw is not None else None
        if parsed_bool is not None:
            scale_by = bool(parsed_bool)
    if overrides.get('server_rate_limit_scale_cap'):
        parsed = _parse_non_negative_int(routing.get('server_rate_limit_scale_cap'))
        if parsed is not None:
            scale_cap = max(0, int(parsed))
    return ({'window_secs': int(window_secs), 'max_requests': int(max_requests), 'scale_by_available_upstreams': bool(scale_by), 'scale_cap': int(scale_cap)}, {'server_rate_limit_window_secs': bool(overrides.get('server_rate_limit_window_secs')), 'server_rate_limit_max_requests': bool(overrides.get('server_rate_limit_max_requests')), 'server_rate_limit_scale_by_available_upstreams': bool(overrides.get('server_rate_limit_scale_by_available_upstreams')), 'server_rate_limit_scale_cap': bool(overrides.get('server_rate_limit_scale_cap'))})

def _effective_ai_server_rate_limit() -> Tuple[int, int]:
    """
    Returns (window_secs, max_requests) for the global, per-user default-mode rate limit.
    - Base config: routing.server_rate_limit_*
    - Effective max requests may scale by currently available upstream count (capped).
    """
    cfg, _ = _read_ai_server_rate_limit_config()
    window_secs = int(cfg.get('window_secs') or 0)
    max_requests = int(cfg.get('max_requests') or 0)
    scale_by = bool(cfg.get('scale_by_available_upstreams'))
    scale_cap = int(cfg.get('scale_cap') or 0)
    if window_secs <= 0 or max_requests <= 0:
        return (int(window_secs), int(max_requests))
    if scale_by:
        available = _count_available_default_ai_upstreams()
        scale = max(1, int(available))
        if scale_cap > 0:
            scale = min(scale, int(scale_cap))
        max_requests = int(max_requests) * int(scale)
    return (int(window_secs), int(max_requests))

def is_default_ai_mode(overrides: Optional[dict]) -> bool:
    """
    Routing mode predicate.
    - True: use the upstream pool (file routing).
    - False: caller supplied a concrete URL/key (custom upstream mode).
    """
    if not overrides or not isinstance(overrides, dict):
        return True
    if _normalize_setting_str(overrides.get('url')):
        return False
    key_override = _normalize_setting_str(overrides.get('key')) if 'key' in overrides else ''
    if key_override:
        return False
    return True

def is_shared_default_ai_quota(overrides: Optional[dict]) -> bool:
    """
    Shared-quota predicate (independent of whether server rate limiting is enabled).
    Used for concurrency gating and "avoid consuming shared quota" guardrails.
    """
    if is_default_ai_mode(overrides):
        return True
    if not overrides or not isinstance(overrides, dict):
        return True
    url_override = _normalize_setting_str(overrides.get('url'))
    if url_override:
        try:
            validated = validate_custom_ai_url(url_override)
        except ValueError:
            return False
        return bool(is_default_ai_url(validated))
    key_override = _normalize_setting_str(overrides.get('key')) if 'key' in overrides else ''
    if key_override:
        return key_override in _current_default_upstream_key_set()
    return False

def _server_rate_limit_enabled() -> bool:
    cfg, _ = _read_ai_server_rate_limit_config()
    return int(cfg.get('max_requests') or 0) > 0 and int(cfg.get('window_secs') or 0) > 0

def should_rate_limit(overrides: Optional[dict]) -> bool:
    if not _server_rate_limit_enabled():
        return False
    return bool(is_shared_default_ai_quota(overrides))

def _secondary_intents_max_workers(overrides: Optional[dict], intent_count: int) -> int:
    if intent_count <= 1:
        return 1
    cap = 4
    if is_default_ai_mode(overrides):
        available = _count_available_default_ai_upstreams()
        cap = min(cap, max(1, int(available)))
    return max(1, min(int(cap), int(intent_count)))

def _adaptive_order_upstreams(candidates: List[AIUpstream], *, health_snapshot: Optional[Dict[str, Dict[str, Any]]]=None) -> List[AIUpstream]:
    if not candidates:
        return []
    sess = _metrics_session()
    if not sess:
        return candidates
    names = [up.name for up in candidates if up and up.name]
    if not names:
        return candidates
    stats: Dict[str, Dict[str, Any]] = {}
    try:
        rows = sess.query(AIUpstreamModelStat.upstream_name, func.sum(AIUpstreamModelStat.total_calls), func.sum(AIUpstreamModelStat.success_calls), func.sum(AIUpstreamModelStat.failure_calls), func.max(AIUpstreamModelStat.updated_at)).filter(AIUpstreamModelStat.upstream_name.in_(names)).group_by(AIUpstreamModelStat.upstream_name).all()
        for up_name, total, success, failure, updated_at in rows:
            stats[str(up_name)] = {'total': int(total or 0), 'success': int(success or 0), 'failure': int(failure or 0), 'updated_at': updated_at}
    except Exception:
        stats = {}
    finally:
        try:
            sess.close()
        except Exception:
            pass
    snapshot = health_snapshot or {}
    now = time.time()
    original_index = {up.name: idx for idx, up in enumerate(candidates) if up and up.name}

    def score_for(up: AIUpstream) -> Tuple[float, float, int]:
        rec = stats.get(up.name) or {}
        total = int(rec.get('total') or 0)
        success = int(rec.get('success') or 0)
        base = (success + 1.0) / (total + 2.0)
        health = snapshot.get(up.name) or {}
        consecutive = int(health.get('consecutive_failures') or 0)
        penalty = min(0.35, 0.08 * max(0, consecutive))
        last_success_epoch = health.get('last_success_epoch')
        bonus = 0.0
        try:
            if last_success_epoch is not None:
                age = max(0.0, now - float(last_success_epoch))
                if age <= 10 * 60:
                    bonus = 0.05
                elif age <= 60 * 60:
                    bonus = 0.02
        except Exception:
            bonus = 0.0
        priority = float(getattr(up, 'priority', 0) or 0)
        return (priority, base + bonus - penalty, -int(original_index.get(up.name, 0)))
    return sorted(candidates, key=score_for, reverse=True)

def _health_score_order_upstreams(candidates: List[AIUpstream], *, now: Optional[datetime.datetime]=None) -> List[AIUpstream]:
    if not candidates or not AI_UPSTREAM_HEALTH_SCORE_ENABLED:
        return candidates
    sess = _metrics_session()
    if not sess:
        return candidates
    names = [up.name for up in candidates if up and up.name]
    if not names:
        return candidates
    dt_now = now or utcnow()
    window_mins = int(AI_UPSTREAM_HEALTH_WINDOW_MINS or 30)
    start_dt = dt_now - datetime.timedelta(minutes=window_mins)
    stats: Dict[str, Dict[str, Any]] = {}
    try:
        rows = sess.query(AIUpstreamMinuteStat.upstream_name, func.sum(AIUpstreamMinuteStat.total_calls), func.sum(AIUpstreamMinuteStat.success_calls), func.sum(AIUpstreamMinuteStat.failure_calls), func.max(AIUpstreamMinuteStat.updated_at)).filter(AIUpstreamMinuteStat.upstream_name.in_(names)).filter(AIUpstreamMinuteStat.bucket_start >= start_dt).group_by(AIUpstreamMinuteStat.upstream_name).all()
        for up_name, total, success, failure, updated_at in rows:
            stats[str(up_name)] = {'total': int(total or 0), 'success': int(success or 0), 'failure': int(failure or 0), 'updated_at': updated_at}
    except Exception:
        stats = {}
    finally:
        try:
            sess.close()
        except Exception:
            pass
    original_index = {up.name: idx for idx, up in enumerate(candidates) if up and up.name}

    def score_for(up: AIUpstream) -> Tuple[float, float, int]:
        base_priority = float(getattr(up, 'priority', 0) or 0)
        rec = stats.get(up.name) or {}
        total = int(rec.get('total') or 0)
        success = int(rec.get('success') or 0)
        failure = int(rec.get('failure') or 0)
        if total > 0:
            failure_rate = failure / float(total)
        else:
            failure_rate = 0.0
        if total < int(AI_UPSTREAM_HEALTH_MIN_CALLS or 0):
            failure_rate = 0.0
        penalty = float(AI_UPSTREAM_HEALTH_PENALTY_WEIGHT or 0.0) * max(0.0, min(1.0, failure_rate))
        effective = base_priority - penalty
        return (effective, base_priority, -int(original_index.get(up.name, 0)))
    return sorted(candidates, key=score_for, reverse=True)

def _collect_upstream_health_metrics(names: List[str], *, window_mins: int, now: Optional[datetime.datetime]=None) -> Dict[str, Dict[str, Any]]:
    if not names:
        return {}
    sess = _metrics_session()
    if not sess:
        return {}
    dt_now = now or utcnow()
    window = max(1, int(window_mins or 1))
    start_dt = dt_now - datetime.timedelta(minutes=window)
    metrics: Dict[str, Dict[str, Any]] = {}
    try:
        rows = sess.query(AIUpstreamMinuteStat.upstream_name, func.sum(AIUpstreamMinuteStat.total_calls), func.sum(AIUpstreamMinuteStat.success_calls), func.sum(AIUpstreamMinuteStat.failure_calls), func.sum(AIUpstreamMinuteStat.elapsed_sum_ms), func.sum(AIUpstreamMinuteStat.elapsed_count), func.max(AIUpstreamMinuteStat.updated_at)).filter(AIUpstreamMinuteStat.upstream_name.in_(names)).filter(AIUpstreamMinuteStat.bucket_start >= start_dt).group_by(AIUpstreamMinuteStat.upstream_name).all()
        for up_name, total, success, failure, elapsed_sum, elapsed_count, updated_at in rows:
            metrics[str(up_name)] = {'total': int(total or 0), 'success': int(success or 0), 'failure': int(failure or 0), 'elapsed_sum_ms': int(elapsed_sum or 0), 'elapsed_count': int(elapsed_count or 0), 'updated_at': updated_at}
    except Exception:
        metrics = {}
    finally:
        try:
            sess.close()
        except Exception:
            pass
    return metrics

def _collect_upstream_model_health_metrics(names: List[str], *, window_mins: int, now: Optional[datetime.datetime]=None) -> Dict[str, Dict[str, Dict[str, Any]]]:
    if not names:
        return {}
    sess = _metrics_session()
    if not sess:
        return {}
    dt_now = now or utcnow()
    window = max(1, int(window_mins or 1))
    start_dt = dt_now - datetime.timedelta(minutes=window)
    metrics: Dict[str, Dict[str, Dict[str, Any]]] = {}
    try:
        rows = sess.query(AIUpstreamMinuteStat.upstream_name, AIUpstreamMinuteStat.model, func.sum(AIUpstreamMinuteStat.total_calls), func.sum(AIUpstreamMinuteStat.success_calls), func.sum(AIUpstreamMinuteStat.failure_calls), func.sum(AIUpstreamMinuteStat.elapsed_sum_ms), func.sum(AIUpstreamMinuteStat.elapsed_count), func.max(AIUpstreamMinuteStat.updated_at)).filter(AIUpstreamMinuteStat.upstream_name.in_(names)).filter(AIUpstreamMinuteStat.bucket_start >= start_dt).group_by(AIUpstreamMinuteStat.upstream_name, AIUpstreamMinuteStat.model).all()
        for up_name, model, total, success, failure, elapsed_sum, elapsed_count, updated_at in rows:
            up_key = str(up_name)
            model_key = str(model or '').strip().lower()
            if not model_key:
                continue
            metrics.setdefault(up_key, {})[model_key] = {'total': int(total or 0), 'success': int(success or 0), 'failure': int(failure or 0), 'elapsed_sum_ms': int(elapsed_sum or 0), 'elapsed_count': int(elapsed_count or 0), 'updated_at': updated_at}
    except Exception:
        metrics = {}
    finally:
        try:
            sess.close()
        except Exception:
            pass
    return metrics

def _get_upstream_model_health_snapshot(names: List[str], *, window_mins: int) -> Dict[str, Dict[str, Dict[str, Any]]]:
    if not names:
        return {}
    now = time.time()
    name_set = {str(n) for n in names if str(n)}
    with UPSTREAM_MODEL_HEALTH_LOCK:
        cached = UPSTREAM_MODEL_HEALTH_CACHE.get('metrics')
        cache_window = UPSTREAM_MODEL_HEALTH_CACHE.get('window_mins')
        cache_age = now - float(UPSTREAM_MODEL_HEALTH_CACHE.get('updated_at') or 0.0)
        if isinstance(cached, dict) and cache_window == window_mins and (cache_age <= AI_UPSTREAM_MODEL_HEALTH_TTL_SECS) and name_set.issubset(set(cached.keys())):
            return {name: cached.get(name, {}) for name in name_set}
    metrics = _collect_upstream_model_health_metrics(list(name_set), window_mins=window_mins, now=utcnow())
    with UPSTREAM_MODEL_HEALTH_LOCK:
        cached = UPSTREAM_MODEL_HEALTH_CACHE.get('metrics')
        cache_window = UPSTREAM_MODEL_HEALTH_CACHE.get('window_mins')
        cache_age = now - float(UPSTREAM_MODEL_HEALTH_CACHE.get('updated_at') or 0.0)
        if isinstance(cached, dict) and cache_window == window_mins and (cache_age <= AI_UPSTREAM_MODEL_HEALTH_TTL_SECS):
            merged = dict(cached)
            merged.update(metrics)
        else:
            merged = metrics
        UPSTREAM_MODEL_HEALTH_CACHE['metrics'] = merged
        UPSTREAM_MODEL_HEALTH_CACHE['window_mins'] = window_mins
        UPSTREAM_MODEL_HEALTH_CACHE['updated_at'] = now
    return {name: merged.get(name, {}) for name in name_set}

def _order_model_candidates_by_health(candidates: List[str], *, upstream_name: str, catalog: Optional[set[str]]=None, model_health: Optional[Dict[str, Any]]=None) -> List[str]:
    if not upstream_name or not candidates:
        return candidates
    model_health = model_health or get_effective_ai_model_health_settings()
    if not model_health.get('enabled'):
        return candidates
    window_mins = int(model_health.get('window_mins') or 30)
    min_calls = int(model_health.get('min_calls') or 0)
    latency_weight = float(model_health.get('latency_weight') or 0.0)
    stats_map = _get_upstream_model_health_snapshot([upstream_name], window_mins=window_mins).get(upstream_name, {})
    if not stats_map:
        return candidates
    scored: List[Tuple[float, float, float, int, str]] = []
    unscored: List[Tuple[int, str]] = []
    for idx, candidate in enumerate(candidates):
        mapped = resolve_model_id_from_catalog(candidate, catalog) if catalog else None
        if not mapped:
            mapped = _resolve_upstream_model_mapping(upstream_name, candidate) if upstream_name else None
        actual = (mapped or candidate).strip()
        rec = stats_map.get(actual.lower())
        if not rec:
            unscored.append((idx, candidate))
            continue
        total = int(rec.get('total') or 0)
        success = int(rec.get('success') or 0)
        if total < min_calls:
            unscored.append((idx, candidate))
            continue
        success_rate = float(success) / float(total) if total > 0 else 0.0
        avg_latency = float(rec.get('elapsed_sum_ms') or 0) / float(rec.get('elapsed_count') or 0) if int(rec.get('elapsed_count') or 0) > 0 else float('inf')
        latency_penalty = avg_latency / 1000.0 * max(0.0, latency_weight)
        score = success_rate - latency_penalty
        scored.append((score, success_rate, avg_latency, idx, candidate))
    if not scored:
        return candidates
    scored.sort(key=lambda item: (-item[0], -item[1], item[2], item[3]))
    ordered = [cand for _, _, _, _, cand in scored] + [cand for _, cand in sorted(unscored, key=lambda item: item[0])]
    return ordered

def _auto_ucb_order_models(candidates: List[str], *, upstream_name: str, catalog: Optional[set[str]]=None, model_health: Optional[Dict[str, Any]]=None, exploration_rate: float=0.0) -> List[str]:
    if not upstream_name or not candidates:
        return candidates
    model_health = model_health or get_effective_ai_model_health_settings()
    window_mins = int(model_health.get('window_mins') or 30)
    min_calls = int(model_health.get('min_calls') or 0)
    latency_weight = float(model_health.get('latency_weight') or 0.0)
    profile = str(model_health.get('profile') or '').strip().lower()
    exploration_rate = max(0.0, min(0.25, float(exploration_rate or 0.0)))
    ucb_weight = 0.18
    if profile == 'conservative':
        ucb_weight = 0.1
    elif profile == 'aggressive':
        ucb_weight = 0.28
    stats_map = _get_upstream_model_health_snapshot([upstream_name], window_mins=window_mins).get(upstream_name, {})
    if not stats_map:
        return candidates
    total_calls_all = 0
    try:
        for rec in stats_map.values():
            if isinstance(rec, dict):
                total_calls_all += int(rec.get('total') or 0)
    except Exception:
        total_calls_all = 0
    log_total = math.log(float(total_calls_all + 1))
    if total_calls_all < _effective_ai_exploration_min_calls():
        exploration_rate = 0.0
    scored: List[Tuple[float, float, float, int, str]] = []
    unscored: List[Tuple[int, str]] = []
    for idx, candidate in enumerate(candidates):
        mapped = resolve_model_id_from_catalog(candidate, catalog) if catalog else None
        if not mapped:
            mapped = _resolve_upstream_model_mapping(upstream_name, candidate) if upstream_name else None
        actual = (mapped or candidate).strip()
        if not actual:
            continue
        rec = stats_map.get(actual.lower())
        if not isinstance(rec, dict):
            unscored.append((idx, candidate))
            continue
        total = int(rec.get('total') or 0)
        success = int(rec.get('success') or 0)
        elapsed_sum = float(rec.get('elapsed_sum_ms') or 0.0)
        elapsed_count = int(rec.get('elapsed_count') or 0)
        avg_latency = elapsed_sum / float(elapsed_count) if elapsed_count > 0 else None
        if total > 0:
            success_rate = float(success) / float(total)
            if total < min_calls:
                base = (float(success) + 1.0) / (float(total) + 2.0)
            else:
                base = float(success_rate)
        else:
            base = 0.55
        latency_penalty = 0.0
        if avg_latency is not None and latency_weight > 0:
            latency_penalty = avg_latency / 1000.0 * max(0.0, float(latency_weight))
        reward = float(base) - float(latency_penalty)
        bonus = float(ucb_weight) * math.sqrt(log_total / float(total + 1)) if ucb_weight > 0 else 0.0
        score = reward + bonus
        scored.append((score, float(reward), float(total), idx, candidate))
    if not scored:
        return candidates
    scored.sort(key=lambda item: (-item[0], -item[1], -item[2], item[3]))
    ordered = [cand for _, _, _, _, cand in scored] + [cand for _, cand in sorted(unscored, key=lambda item: item[0])]
    explored_choice: Optional[str] = None
    if exploration_rate > 0 and len(ordered) > 1 and _stable_should_explore(exploration_rate, salt=f'model:{upstream_name}'):
        top_k = min(3, len(ordered))
        explored = ordered[_stable_pick_index(top_k, salt=f'model:{upstream_name}')]
        explored_choice = explored
        ordered = [explored] + [c for c in ordered if c != explored]
    if has_request_context():
        try:
            trace = getattr(g, 'ai_model_routing', None)
            if not isinstance(trace, dict):
                trace = {}
            trace[str(upstream_name)] = {'exploration_rate': float(exploration_rate), 'exploration_min_calls': int(_effective_ai_exploration_min_calls()), 'total_calls_all': int(total_calls_all), 'explored': bool(explored_choice), 'explored_choice': explored_choice, 'ordered_top': list(ordered[:min(5, len(ordered))])}
            setattr(g, 'ai_model_routing', trace)
        except Exception:
            pass
    return ordered

def _adaptive_latency_order_upstreams(candidates: List[AIUpstream], *, now: Optional[datetime.datetime]=None, health_snapshot: Optional[Dict[str, Dict[str, Any]]]=None) -> List[AIUpstream]:
    if not candidates:
        return []
    sess = _metrics_session()
    if not sess:
        return candidates
    names = [up.name for up in candidates if up and up.name]
    if not names:
        return candidates
    dt_now = now or utcnow()
    bucket = dt_now.replace(second=0, microsecond=0)
    start_5m = bucket - datetime.timedelta(minutes=4)
    stats: Dict[str, Dict[str, Any]] = {}
    try:
        rows = sess.query(AIUpstreamMinuteStat.upstream_name, func.sum(AIUpstreamMinuteStat.total_calls), func.sum(AIUpstreamMinuteStat.success_calls), func.sum(AIUpstreamMinuteStat.failure_calls), func.sum(AIUpstreamMinuteStat.elapsed_sum_ms), func.sum(AIUpstreamMinuteStat.elapsed_count), func.max(AIUpstreamMinuteStat.updated_at)).filter(AIUpstreamMinuteStat.upstream_name.in_(names)).filter(AIUpstreamMinuteStat.bucket_start >= start_5m).group_by(AIUpstreamMinuteStat.upstream_name).all()
        for up_name, total, success, failure, elapsed_sum, elapsed_count, updated_at in rows:
            stats[str(up_name)] = {'total': int(total or 0), 'success': int(success or 0), 'failure': int(failure or 0), 'elapsed_sum': int(elapsed_sum or 0), 'elapsed_count': int(elapsed_count or 0), 'updated_at': updated_at}
    except Exception:
        stats = {}
    finally:
        try:
            sess.close()
        except Exception:
            pass
    snapshot = health_snapshot or {}
    now_epoch = time.time()
    original_index = {up.name: idx for idx, up in enumerate(candidates) if up and up.name}

    def score_for(up: AIUpstream) -> Tuple[float, float, int]:
        rec = stats.get(up.name) or {}
        total = int(rec.get('total') or 0)
        success = int(rec.get('success') or 0)
        elapsed_sum = int(rec.get('elapsed_sum') or 0)
        elapsed_count = int(rec.get('elapsed_count') or 0)
        base = (success + 1.0) / (total + 2.0)
        avg_latency = float(elapsed_sum) / float(elapsed_count) if elapsed_count > 0 else None
        latency_penalty = 0.0
        if isinstance(avg_latency, (int, float)) and avg_latency > 0:
            latency_penalty = min(0.25, float(avg_latency) / 8000.0 * 0.25)
        freshness_bonus = 0.0
        updated_at = rec.get('updated_at')
        try:
            if updated_at:
                age = max(0.0, (dt_now - updated_at).total_seconds())
                if age <= 5 * 60:
                    freshness_bonus = 0.02
        except Exception:
            freshness_bonus = 0.0
        health = snapshot.get(up.name) or {}
        consecutive = int(health.get('consecutive_failures') or 0)
        penalty = min(0.35, 0.08 * max(0, consecutive))
        last_success_epoch = health.get('last_success_epoch')
        success_bonus = 0.0
        try:
            if last_success_epoch is not None:
                age = max(0.0, now_epoch - float(last_success_epoch))
                if age <= 10 * 60:
                    success_bonus = 0.05
                elif age <= 60 * 60:
                    success_bonus = 0.02
        except Exception:
            success_bonus = 0.0
        priority = float(getattr(up, 'priority', 0) or 0)
        return (priority, base + success_bonus + freshness_bonus - penalty - latency_penalty, -int(original_index.get(up.name, 0)))
    return sorted(candidates, key=score_for, reverse=True)

def _auto_ucb_order_upstreams(candidates: List[AIUpstream], *, now: Optional[datetime.datetime]=None, health_snapshot: Optional[Dict[str, Dict[str, Any]]]=None) -> List[AIUpstream]:
    if not candidates:
        return []
    dt_now = now or utcnow()
    model_health = get_effective_ai_model_health_settings()
    window_mins = int(model_health.get('window_mins') or 30)
    min_calls = int(model_health.get('min_calls') or 0)
    latency_weight = float(model_health.get('latency_weight') or 0.0)
    profile = str(model_health.get('profile') or '').strip().lower()
    ucb_weight = 0.15
    if profile == 'conservative':
        ucb_weight = 0.08
    elif profile == 'aggressive':
        ucb_weight = 0.25
    names = [up.name for up in candidates if up and up.name]
    metrics = _collect_upstream_health_metrics(names, window_mins=window_mins, now=dt_now) if names else {}
    snapshot = health_snapshot or {}
    original_index = {up.name: idx for idx, up in enumerate(candidates) if up and up.name}
    priorities = [float(getattr(up, 'priority', 0) or 0.0) for up in candidates if up]
    max_abs_priority = max([abs(v) for v in priorities], default=0.0)
    total_calls_all = sum((int((metrics.get(name) or {}).get('total') or 0) for name in names)) if names else 0
    log_total = math.log(float(total_calls_all + 1))

    def score_for(up: AIUpstream) -> Tuple[float, float, float, int]:
        rec = metrics.get(up.name) or {}
        total = int(rec.get('total') or 0)
        success = int(rec.get('success') or 0)
        elapsed_sum = float(rec.get('elapsed_sum_ms') or 0.0)
        elapsed_count = int(rec.get('elapsed_count') or 0)
        success_rate = float(success) / float(total) if total > 0 else None
        avg_latency_ms = elapsed_sum / float(elapsed_count) if elapsed_count > 0 else None
        eligible = bool(success_rate is not None and total >= min_calls and (latency_weight <= 0 or avg_latency_ms is not None))
        if eligible and success_rate is not None:
            base = float(success_rate)
        elif total > 0:
            base = (float(success) + 1.0) / (float(total) + 2.0)
        else:
            base = 0.55
        latency_penalty = 0.0
        if avg_latency_ms is not None and latency_weight > 0:
            latency_penalty = avg_latency_ms / 1000.0 * max(0.0, float(latency_weight))
        health = snapshot.get(up.name) or {}
        consecutive = int(health.get('consecutive_failures') or 0)
        failure_penalty = min(0.35, 0.08 * max(0, consecutive))
        last_success_epoch = health.get('last_success_epoch')
        recency_bonus = 0.0
        try:
            if last_success_epoch is not None:
                age = max(0.0, time.time() - float(last_success_epoch))
                if age <= 10 * 60:
                    recency_bonus = 0.03
                elif age <= 60 * 60:
                    recency_bonus = 0.01
        except Exception:
            recency_bonus = 0.0
        reward = max(-1.0, min(1.0, base - latency_penalty + recency_bonus - failure_penalty))
        bonus = 0.0
        if ucb_weight > 0:
            bonus = float(ucb_weight) * math.sqrt(log_total / float(total + 1))
        score = reward + bonus
        prio = float(getattr(up, 'priority', 0) or 0.0)
        prio_term = prio / max_abs_priority * 0.03 if max_abs_priority > 0 else 0.0
        return (score, reward, prio_term, -int(original_index.get(up.name, 0)))
    return sorted(candidates, key=score_for, reverse=True)

def _auto_ucb_upstream_score_details(candidates: List[AIUpstream], *, now: Optional[datetime.datetime]=None, health_snapshot: Optional[Dict[str, Dict[str, Any]]]=None, model_health: Optional[Dict[str, Any]]=None) -> Dict[str, Dict[str, Any]]:
    if not candidates:
        return {}
    dt_now = now or utcnow()
    model_health = model_health or get_effective_ai_model_health_settings()
    window_mins = int(model_health.get('window_mins') or 30)
    min_calls = int(model_health.get('min_calls') or 0)
    latency_weight = float(model_health.get('latency_weight') or 0.0)
    profile = str(model_health.get('profile') or '').strip().lower()
    ucb_weight = 0.15
    if profile == 'conservative':
        ucb_weight = 0.08
    elif profile == 'aggressive':
        ucb_weight = 0.25
    names = [up.name for up in candidates if up and up.name]
    metrics = _collect_upstream_health_metrics(names, window_mins=window_mins, now=dt_now) if names else {}
    snapshot = health_snapshot or {}
    total_calls_all = sum((int((metrics.get(name) or {}).get('total') or 0) for name in names)) if names else 0
    log_total = math.log(float(total_calls_all + 1))
    out: Dict[str, Dict[str, Any]] = {}
    for up in candidates:
        if not up or not up.name:
            continue
        rec = metrics.get(up.name) or {}
        total = int(rec.get('total') or 0)
        success = int(rec.get('success') or 0)
        elapsed_sum = float(rec.get('elapsed_sum_ms') or 0.0)
        elapsed_count = int(rec.get('elapsed_count') or 0)
        success_rate = float(success) / float(total) if total > 0 else None
        avg_latency_ms = elapsed_sum / float(elapsed_count) if elapsed_count > 0 else None
        eligible = bool(success_rate is not None and total >= min_calls and (latency_weight <= 0 or avg_latency_ms is not None))
        if eligible and success_rate is not None:
            base = float(success_rate)
        elif total > 0:
            base = (float(success) + 1.0) / (float(total) + 2.0)
        else:
            base = 0.55
        latency_penalty = 0.0
        if avg_latency_ms is not None and latency_weight > 0:
            latency_penalty = avg_latency_ms / 1000.0 * max(0.0, float(latency_weight))
        health = snapshot.get(up.name) or {}
        consecutive = int(health.get('consecutive_failures') or 0)
        failure_penalty = min(0.35, 0.08 * max(0, consecutive))
        last_success_epoch = health.get('last_success_epoch')
        last_success_age_secs = None
        try:
            if last_success_epoch is not None:
                last_success_age_secs = max(0.0, time.time() - float(last_success_epoch))
        except Exception:
            last_success_age_secs = None
        recency_bonus = 0.0
        if isinstance(last_success_age_secs, (int, float)):
            if last_success_age_secs <= 10 * 60:
                recency_bonus = 0.03
            elif last_success_age_secs <= 60 * 60:
                recency_bonus = 0.01
        reward = max(-1.0, min(1.0, base - latency_penalty + recency_bonus - failure_penalty))
        bonus = float(ucb_weight) * math.sqrt(log_total / float(total + 1)) if ucb_weight > 0 else 0.0
        score = float(reward) + float(bonus)
        out[up.name] = {'score': score, 'reward': float(reward), 'ucb_bonus': float(bonus), 'eligible': bool(eligible), 'total_calls': int(total), 'success_rate': float(success_rate) if success_rate is not None else None, 'avg_latency_ms': float(avg_latency_ms) if avg_latency_ms is not None else None, 'consecutive_failures': int(consecutive), 'last_success_age_secs': float(last_success_age_secs) if isinstance(last_success_age_secs, (int, float)) else None, 'window_mins': int(window_mins), 'min_calls': int(min_calls), 'latency_weight': float(latency_weight), 'profile': profile}
    return out

def consume_rate_limit(overrides: Optional[dict], client_id: Optional[str]=None, *, bucket_suffix: Optional[str]=None, window: Optional[int]=None, max_requests: Optional[int]=None, base_url: Optional[str]=None, enabled: Optional[bool]=None) -> bool:
    if enabled is None:
        enabled = should_rate_limit(overrides)
    if not enabled:
        return True
    window_value = int(window) if window is not None else RATE_LIMIT_WINDOW_SECS
    max_requests_value = int(max_requests) if max_requests is not None else RATE_LIMIT_MAX_REQUESTS
    try:
        if not overrides or not overrides.get('url'):
            host = extract_host(base_url or '')
            if host:
                now_epoch = time.time()
                with HOST_RATE_LIMIT_LOCK:
                    learned = HOST_RATE_LIMIT_CAPS.get(host)
                    if learned:
                        learned_cap, expires_at = learned
                        if expires_at > now_epoch and learned_cap > 0:
                            max_requests_value = min(max_requests_value, learned_cap)
                        elif expires_at <= now_epoch:
                            HOST_RATE_LIMIT_CAPS.pop(host, None)
    except Exception:
        pass
    if max_requests_value <= 0 or window_value <= 0:
        return True
    identifier = client_id or get_client_identifier()
    bucket_key = f'{identifier}:{bucket_suffix}' if bucket_suffix else identifier
    now = time.time()
    with RATE_LIMIT_LOCK:
        bucket = RATE_LIMIT_BUCKETS.setdefault(bucket_key, deque())
        while bucket and now - bucket[0] >= window_value:
            bucket.popleft()
        if len(bucket) >= max_requests_value:
            if has_request_context():
                g.rate_limit_window_secs = window_value
                g.rate_limit_max_requests = max_requests_value
            return False
        bucket.append(now)
    return True

def rate_limit_response(custom_message: Optional[str]=None):
    if custom_message:
        message = custom_message
    else:
        window_value = RATE_LIMIT_WINDOW_SECS
        max_requests_value = RATE_LIMIT_MAX_REQUESTS
        if has_request_context():
            window_value = getattr(g, 'rate_limit_window_secs', window_value)
            max_requests_value = getattr(g, 'rate_limit_max_requests', max_requests_value)
        window_unit = 'seconds'
        window_count = window_value
        if window_value >= 60 and window_value % 60 == 0:
            window_unit = 'minutes'
            window_count = window_value // 60
        message = f'Max {max_requests_value} requests every {window_count} {window_unit} when using default AI routing.'
    return (jsonify({'error': 'rate_limited', 'message': message}), 429)

def _parse_retry_after_seconds(headers: Optional[Mapping[str, str]]) -> Optional[int]:
    if not headers:
        return None

    def _parse_int_seconds(value: str) -> Optional[int]:
        raw = str(value or '').strip()
        if not raw:
            return None
        raw = raw.split(',', 1)[0].strip()
        if raw.isdigit():
            return max(0, int(raw))
        try:
            dt = parsedate_to_datetime(raw)
        except Exception:
            return None
        if not dt:
            return None
        try:
            epoch = dt.timestamp()
        except Exception:
            return None
        now_epoch = time.time()
        return max(0, int(epoch - now_epoch))

    def _parse_epoch_or_delta(value: str) -> Optional[int]:
        raw = str(value or '').strip()
        if not raw or not raw.isdigit():
            return None
        raw = raw.split(',', 1)[0].strip()
        if not raw.isdigit():
            return None
        num = int(raw)
        if num <= 0:
            return None
        now_epoch = time.time()
        if num > 1000000000:
            return max(0, int(num - now_epoch))
        if num > 60 * 60 * 24:
            return max(0, int(num - now_epoch))
        return num
    keys = ('Retry-After', 'retry-after', 'X-RateLimit-Reset', 'x-ratelimit-reset', 'X-RateLimit-Reset-Requests', 'x-ratelimit-reset-requests', 'X-RateLimit-Reset-Tokens', 'x-ratelimit-reset-tokens', 'RateLimit-Reset', 'ratelimit-reset', 'Rate-Limit-Reset', 'rate-limit-reset')
    for key in keys:
        value = headers.get(key)
        if not value:
            continue
        if key.lower() == 'retry-after':
            parsed = _parse_int_seconds(value)
        else:
            parsed = _parse_epoch_or_delta(value)
        if parsed is None:
            continue
        return max(parsed, AI_UPSTREAM_RETRY_AFTER_FLOOR_SECS)
    return None

def _extract_upstream_error_message(resp: requests.Response, snippet: str, fallback: Optional[str]=None) -> str:
    msg = None
    try:
        data = resp.json() if hasattr(resp, 'json') else None
        if isinstance(data, dict):
            err = data.get('error')
            if isinstance(err, dict):
                msg = err.get('message') or err.get('detail')
            if not msg:
                msg = data.get('message') or data.get('detail')
    except Exception:
        msg = None
    if msg is None or str(msg).strip() == '':
        msg = snippet or fallback or ''
    return str(msg).strip()

def _should_treat_as_client_error(status_code: int, low_message: str, *, default_mode: bool, upstream: Optional[AIUpstream]) -> bool:
    if status_code == 429:
        return False
    if status_code in (401, 403):
        if default_mode and upstream:
            return False
        if any((tok in low_message for tok in ('rate limit', 'quota', 'resource exhausted', 'insufficient'))):
            return False
        return True
    if status_code in (400, 404, 409, 422):
        if default_mode and upstream:
            return False
        if any((tok in low_message for tok in ('rate limit', 'quota', 'resource exhausted', 'insufficient'))):
            return False
        return True
    return False

def _compute_backoff_seconds(base_secs: int, failure_count: int, max_secs: int, *, retry_after_secs: Optional[int]=None) -> int:
    base = max(0, int(base_secs or 0))
    if base <= 0:
        return 0
    failures = max(1, int(failure_count or 1))
    exponent = min(max(0, failures - 1), AI_UPSTREAM_BACKOFF_EXPONENT_CAP)
    cooldown = base * 2 ** exponent
    if retry_after_secs is not None and retry_after_secs > 0:
        cooldown = max(cooldown, retry_after_secs)
    if max_secs and max_secs > 0:
        cooldown = min(cooldown, max_secs)
    return int(cooldown)

def _apply_upstream_failure(upstream: Optional[AIUpstream], *, status: Optional[int], reason: str, kind: str, retry_after_secs: Optional[int]=None) -> None:
    if not upstream:
        return
    with AI_UPSTREAM_LOCK:
        h = (getattr(AI_UPSTREAM_POOL, 'health', None) or {}).get(upstream.name)
        failures = int(getattr(h, 'consecutive_failures', 0) or 0) + 1
        if kind == 'quota':
            base = int(getattr(AI_UPSTREAM_POOL, 'quota_cooldown_secs', 0) or 0)
            max_secs = int(getattr(AI_UPSTREAM_POOL, 'quota_cooldown_max_secs', 0) or 0)
        else:
            base = int(getattr(AI_UPSTREAM_POOL, 'error_cooldown_secs', 0) or 0)
            max_secs = int(getattr(AI_UPSTREAM_POOL, 'error_cooldown_max_secs', 0) or 0)
        cooldown = _compute_backoff_seconds(base, failures, max_secs, retry_after_secs=retry_after_secs)
        AI_UPSTREAM_POOL.mark_failure(upstream, status=status, reason=reason, cooldown_secs=cooldown)
        quarantine_until_epoch: Optional[float] = None
        try:
            now_epoch = time.time()
            updated = (getattr(AI_UPSTREAM_POOL, 'health', None) or {}).get(upstream.name)
            cd_until_epoch = float(getattr(updated, 'cooldown_until_epoch', 0.0) or 0.0) if updated else 0.0
            remaining = max(0, int(math.ceil(cd_until_epoch - now_epoch)))
            low = str(reason or '').lower()
            wants_quarantine = False
            quarantine_cap = 0
            if kind == 'error' and status in (401, 403):
                wants_quarantine = True
                quarantine_cap = int(AI_UPSTREAM_AUTH_QUARANTINE_MAX_SECS if int(status or 0) == 401 else AI_UPSTREAM_FORBIDDEN_QUARANTINE_MAX_SECS)
            elif kind == 'error' and status and (status >= 500) and ('<!doctype html' in low or '<html' in low or 'text/html' in low):
                wants_quarantine = True
                quarantine_cap = int(AI_UPSTREAM_HTML_QUARANTINE_MAX_SECS)
            if wants_quarantine and quarantine_cap > 0:
                quarantine_secs = max(int(AI_UPSTREAM_HARD_ERROR_COOLDOWN_SECS), remaining * 2)
                quarantine_secs = min(int(quarantine_cap), int(quarantine_secs))
                quarantine_until_epoch = now_epoch + float(quarantine_secs)
                try:
                    if updated is not None:
                        updated.quarantine_until_epoch = max(float(getattr(updated, 'quarantine_until_epoch', 0.0) or 0.0), float(quarantine_until_epoch))
                        quarantine_until_epoch = float(updated.quarantine_until_epoch or 0.0)
                except Exception:
                    pass
        except Exception:
            quarantine_until_epoch = None
        try:
            now_epoch = time.time()
            cooldown_until_epoch = float(getattr((getattr(AI_UPSTREAM_POOL, 'health', None) or {}).get(upstream.name), 'cooldown_until_epoch', 0.0) or 0.0)
            persist = False
            if kind == 'quota' and cooldown > 0:
                persist = True
            elif cooldown >= 300:
                persist = True
            if quarantine_until_epoch is not None and float(quarantine_until_epoch or 0.0) > now_epoch:
                persist = True
            if persist and (cooldown_until_epoch > now_epoch or (quarantine_until_epoch is not None and float(quarantine_until_epoch or 0.0) > now_epoch)):
                _persist_ai_upstream_runtime_health(upstream.name, cooldown_until_epoch=cooldown_until_epoch, quarantine_until_epoch=quarantine_until_epoch, consecutive_failures=int(failures), last_status=int(status) if status is not None else None, last_error=str(reason or '')[:200])
        except Exception:
            pass

def _apply_upstream_soft_cooldown(upstream: Optional[AIUpstream], *, cooldown_secs: int, reason: str) -> None:
    """
    Put an upstream into cooldown without counting it as a failure.

    Used when an upstream has no eligible model candidates due to per-model cooldowns.
    """
    if not upstream or not cooldown_secs or int(cooldown_secs) <= 0:
        return
    cd = max(1, int(cooldown_secs))
    now_epoch = time.time()
    with AI_UPSTREAM_LOCK:
        h = (getattr(AI_UPSTREAM_POOL, 'health', None) or {}).setdefault(upstream.name, AIUpstreamHealth())
        h.cooldown_until_epoch = max(float(getattr(h, 'cooldown_until_epoch', 0.0) or 0.0), now_epoch + cd)
        h.last_error = str(reason or '')[:200]
        h.last_status = None

def _record_upstream_soft_failure(upstream: Optional[AIUpstream], *, status: Optional[int], reason: str) -> None:
    """
    Record an upstream failure for scoring/ordering purposes without applying cooldown.

    Used for "model unavailable" cases where the upstream might still work with other models, but we
    want adaptive routing to learn and deprioritize repeatedly failing upstreams.
    """
    if not upstream:
        return
    try:
        with AI_UPSTREAM_LOCK:
            AI_UPSTREAM_POOL.mark_failure(upstream, status=status, reason=reason, cooldown_secs=0)
    except Exception:
        return

def select_default_ai_upstream(overrides: Optional[dict], *, advance_cursor: bool=True) -> Optional[AIUpstream]:
    """
    Pick one upstream from the configured pool for this request (default mode only).

    Selection is best-effort and does not perform any network calls.
    """
    if not is_default_ai_mode(overrides):
        return None
    ensure_ai_upstream_dynamic_loaded()
    if not getattr(AI_UPSTREAM_POOL, 'upstreams', None):
        return None
    if has_request_context():
        cached_attempts = getattr(g, 'ai_default_upstream_attempts', None)
        if isinstance(cached_attempts, list) and cached_attempts:
            first = cached_attempts[0]
            if isinstance(first, AIUpstream):
                return first
        cached_name = getattr(g, 'ai_default_upstream_name', None)
        if isinstance(cached_name, str) and cached_name:
            for up in AI_UPSTREAM_POOL.upstreams:
                if up.name == cached_name:
                    try:
                        forced_upstream_name = None
                        defaults, _ = _read_ai_defaults_from_file()
                        forced_upstream_name = _normalize_upstream_name(defaults.get('upstream_name')) if isinstance(defaults, dict) else None
                    except Exception:
                        forced_upstream_name = None
                    try:
                        strategy = _effective_ai_routing_strategy()
                        pool_strategy_override = 'round_robin' if strategy == 'round_robin' else None
                        with AI_UPSTREAM_LOCK:
                            excluded_by_policy: List[Dict[str, Any]] = []
                            ordered = _filter_upstreams_by_policy(AI_UPSTREAM_POOL.candidates(strategy_override=pool_strategy_override, advance_cursor=False), forced_upstream_name=forced_upstream_name, excluded=excluded_by_policy)
                        attempts = [up]
                        seen = {up.name}
                        for cand in ordered:
                            if not cand or not getattr(cand, 'name', None):
                                continue
                            if cand.name in seen:
                                continue
                            attempts.append(cand)
                            seen.add(cand.name)
                        setattr(g, 'ai_default_upstream_attempts', attempts)
                        if excluded_by_policy:
                            try:
                                prev = getattr(g, 'ai_upstream_excluded', None)
                                setattr(g, 'ai_upstream_excluded', _merge_ai_upstream_exclusions(prev, excluded_by_policy))
                            except Exception:
                                pass
                    except Exception:
                        try:
                            setattr(g, 'ai_default_upstream_attempts', [up])
                        except Exception:
                            pass
                    return up
    forced_upstream_name = None
    if overrides and isinstance(overrides, dict):
        forced_upstream_name = _normalize_upstream_name(overrides.get('upstream_name'))
    if not forced_upstream_name:
        try:
            defaults, _ = _read_ai_defaults_from_file()
            forced_upstream_name = _normalize_upstream_name(defaults.get('upstream_name'))
        except Exception:
            forced_upstream_name = None
    strategy = _effective_ai_routing_strategy()
    exploration_rate = _effective_ai_exploration_rate()
    exploration_min_calls = _effective_ai_exploration_min_calls()
    pool_strategy_override = 'round_robin' if strategy == 'round_robin' else None
    excluded_by_policy: List[Dict[str, Any]] = []
    with AI_UPSTREAM_LOCK:
        candidates = _filter_upstreams_by_policy(AI_UPSTREAM_POOL.candidates(strategy_override=pool_strategy_override, advance_cursor=bool(advance_cursor)), forced_upstream_name=forced_upstream_name, excluded=excluded_by_policy)
        health_snapshot = {name: {'consecutive_failures': int(getattr(h, 'consecutive_failures', 0) or 0), 'last_success_epoch': getattr(h, 'last_success_epoch', None)} for name, h in (getattr(AI_UPSTREAM_POOL, 'health', None) or {}).items()}
        if not candidates:
            return None
        forced_honored = False
        explored = False
        forced = None
        if forced_upstream_name:
            forced_low = forced_upstream_name.lower()
            forced = next((u for u in candidates if str(u.name or '').strip().lower() == forced_low), None)
        if strategy == 'ucb':
            candidates = _auto_ucb_order_upstreams(candidates, now=utcnow(), health_snapshot=health_snapshot)
        else:
            if strategy == 'adaptive':
                candidates = _adaptive_order_upstreams(candidates, health_snapshot=health_snapshot)
            if strategy == 'adaptive_latency':
                candidates = _adaptive_latency_order_upstreams(candidates, now=utcnow(), health_snapshot=health_snapshot)
            if strategy == 'priority' and AI_UPSTREAM_HEALTH_SCORE_ENABLED:
                candidates = _health_score_order_upstreams(candidates, now=utcnow())
        chosen = candidates[0]
        if forced is not None:
            chosen = forced
            forced_honored = True
        else:
            total_calls_all = 0
            if strategy == 'ucb' and exploration_rate > 0 and (len(candidates) > 1):
                model_health = get_effective_ai_model_health_settings()
                window_mins = int(model_health.get('window_mins') or 30)
                names = [up.name for up in candidates if up and up.name]
                metrics = _collect_upstream_health_metrics(names, window_mins=window_mins, now=utcnow()) if names else {}
                total_calls_all = sum((int((metrics.get(name) or {}).get('total') or 0) for name in names)) if names else 0
                if total_calls_all < exploration_min_calls:
                    exploration_rate = 0.0
                top_k = min(3, len(candidates))
                safe_top = [up for up in candidates[:top_k] if int((health_snapshot.get(up.name) or {}).get('consecutive_failures') or 0) <= 0]
                if len(safe_top) >= 2 and _stable_should_explore(exploration_rate, salt='upstream'):
                    explored = True
                    chosen = safe_top[_stable_pick_index(len(safe_top), salt='upstream')]
        attempts = [chosen] if chosen else []
        if candidates:
            seen = {chosen.name} if chosen and getattr(chosen, 'name', None) else set()
            for up in candidates:
                if not up or not getattr(up, 'name', None):
                    continue
                if up.name in seen:
                    continue
                attempts.append(up)
                seen.add(up.name)
    if has_request_context():
        try:
            allow, deny = _normalize_upstream_allow_deny_lists()
        except Exception:
            allow, deny = ([], [])
        try:
            setattr(g, 'ai_upstream_routing', {'strategy': str(strategy or ''), 'forced_upstream_name': forced_upstream_name, 'forced_honored': bool(forced_honored), 'exploration_rate': float(exploration_rate), 'exploration_min_calls': int(exploration_min_calls), 'explored': bool(explored) if 'explored' in locals() else False, 'candidates': [str(u.name) for u in candidates or [] if u and u.name], 'chosen': str(chosen.name) if chosen else None, 'upstream_allowlist': list(allow or []), 'upstream_denylist': list(deny or [])})
            if excluded_by_policy:
                prev = getattr(g, 'ai_upstream_excluded', None)
                setattr(g, 'ai_upstream_excluded', _merge_ai_upstream_exclusions(prev, excluded_by_policy))
        except Exception:
            pass
    if has_request_context():
        g.ai_default_upstream_name = chosen.name
        try:
            g.ai_default_upstream_attempts = attempts
        except Exception:
            pass
    return chosen

def consume_default_ai_rate_limit(overrides: Optional[dict], *, client_id: Optional[str], bucket_suffix: Optional[str]) -> bool:
    """
    Default-mode rate limiting with per-upstream knobs.
    Custom upstream (user-supplied URL/key) is intentionally NOT rate-limited by the backend.
    """
    if not is_shared_default_ai_quota(overrides):
        return True
    global_enabled = bool(_server_rate_limit_enabled())
    window_global, cap_global = _effective_ai_server_rate_limit()
    if window_global > 0 and cap_global > 0:
        global_suffix = f'{bucket_suffix}:global' if bucket_suffix else 'global'
        if not consume_rate_limit(overrides, client_id=client_id, bucket_suffix=global_suffix, window=window_global, max_requests=cap_global, enabled=True):
            return False
    candidates: List[AIUpstream] = []
    if has_request_context():
        cached = getattr(g, 'ai_default_upstream_attempts', None)
        if isinstance(cached, list) and cached and all((isinstance(u, AIUpstream) for u in cached)):
            candidates = list(cached)
    if not candidates:
        _ = select_default_ai_upstream(overrides, advance_cursor=False)
        if has_request_context():
            cached = getattr(g, 'ai_default_upstream_attempts', None)
            if isinstance(cached, list) and cached and all((isinstance(u, AIUpstream) for u in cached)):
                candidates = list(cached)
    if not candidates:
        up = select_default_ai_upstream(overrides)
        candidates = [up] if up else []
    if not candidates:
        return True
    for up in candidates:
        if not up:
            continue
        window = None
        cap = None
        up_window = _parse_optional_int(up.rate_limit_window_secs)
        up_cap = _parse_optional_int(up.rate_limit_max_requests)
        if global_enabled:
            window = int(up_window or RATE_LIMIT_WINDOW_SECS)
            cap = int(up_cap or RATE_LIMIT_MAX_REQUESTS)
        else:
            window = int(up_window) if up_window and up_window > 0 else None
            cap = int(up_cap) if up_cap and up_cap > 0 else None
            if window is None or cap is None:
                try:
                    host = extract_host(up.url)
                    if host:
                        now_epoch = time.time()
                        with HOST_RATE_LIMIT_LOCK:
                            learned = HOST_RATE_LIMIT_CAPS.get(host)
                        if learned:
                            learned_cap, expires_at = learned
                            if expires_at > now_epoch and learned_cap > 0:
                                window = int(window or RATE_LIMIT_WINDOW_SECS)
                                cap = int(cap or learned_cap)
                except Exception:
                    pass
        if window is None or cap is None or window <= 0 or (cap <= 0):
            return True
        suffix = f'{bucket_suffix}:up:{up.name}' if bucket_suffix else f'up:{up.name}'
        ok = consume_rate_limit(overrides, client_id=client_id, bucket_suffix=suffix, window=window, max_requests=cap, base_url=up.url, enabled=True)
        if ok:
            return True
        if len(candidates) <= 1:
            return False
        try:
            _apply_upstream_failure(up, status=429, reason='server_rate_limited', kind='quota', retry_after_secs=int(window))
        except Exception:
            pass
    return False

def consume_auth_rate_limit(action: str, *, client_id: Optional[str]=None) -> bool:
    if not AUTH_RATE_LIMIT_ENABLED:
        return True
    config = AUTH_RATE_LIMITS.get(action) or {}
    window_value = int(config.get('window') or 0)
    max_requests_value = int(config.get('max_requests') or 0)
    if window_value <= 0 or max_requests_value <= 0:
        return True
    identifier = client_id or get_client_identifier()
    bucket_key = f'{identifier}:auth:{action}'
    now = time.time()
    with AUTH_RATE_LIMIT_LOCK:
        bucket = AUTH_RATE_LIMIT_BUCKETS.setdefault(bucket_key, deque())
        while bucket and now - bucket[0] >= window_value:
            bucket.popleft()
        if len(bucket) >= max_requests_value:
            if has_request_context():
                g.auth_rate_limit_window_secs = window_value
                g.auth_rate_limit_max_requests = max_requests_value
            return False
        bucket.append(now)
    return True

def auth_rate_limit_response(action: str):
    config = AUTH_RATE_LIMITS.get(action) or {}
    window_value = int(getattr(g, 'auth_rate_limit_window_secs', config.get('window') or 0))
    max_requests_value = int(getattr(g, 'auth_rate_limit_max_requests', config.get('max_requests') or 0))
    window_unit = 'seconds'
    window_count = window_value
    if window_value >= 60 and window_value % 60 == 0:
        window_unit = 'minutes'
        window_count = window_value // 60
    label = {'login': 'login', 'register': 'registration', 'forgot_password': 'password reset', 'resend_verification': 'verification resend'}.get(action, 'request')
    if window_value > 0 and max_requests_value > 0:
        message = f'Too many {label} attempts. Max {max_requests_value} per {window_count} {window_unit}.'
    else:
        message = f'Too many {label} attempts. Please try again later.'
    return (jsonify({'error': 'rate_limited', 'message': message}), 429)

def describe_entry_point(entry_point: Optional[str]) -> str:
    mapping = {'ie_drawer': 'IE drawer requests', 'preview_selection': 'Preview selection requests', 'workspace_toolbar': 'Workspace toolbar requests', 'chat': 'Chat requests'}
    return mapping.get(entry_point or '', 'This type of request')

def normalize_entry_point_value(value: Any) -> Optional[str]:
    if value is None:
        return None
    normalized = str(value).strip().lower()
    if normalized in ('chat', 'preview_selection', 'ie_drawer', 'workspace_toolbar'):
        return normalized
    return None

def entry_point_rate_limit_response(entry_point: Optional[str], config: Dict[str, int]):
    window_value = config.get('window') or RATE_LIMIT_WINDOW_SECS
    max_requests_value = config.get('max_requests') or RATE_LIMIT_MAX_REQUESTS
    window_unit = 'seconds'
    window_count = window_value
    if window_value >= 60 and window_value % 60 == 0:
        window_unit = 'minutes'
        window_count = window_value // 60
    label = describe_entry_point(entry_point)
    custom_message = f'{label} are limited to {max_requests_value} requests every {window_count} {window_unit} when using default AI routing.'
    return rate_limit_response(custom_message)

def ensure_admin(user: User):
    if not user or user.role != 'admin':
        return (jsonify({'message': 'Admin access required'}), 403)
    return None
APP_SETTING_AI_DEFAULT_URL = 'ai.default_url'
APP_SETTING_AI_DEFAULT_MODEL = 'ai.default_model'
APP_SETTING_AI_DEFAULT_STREAM = 'ai.default_stream'
APP_SETTING_AI_DEFAULT_KEY = 'ai.default_key'
APP_SETTING_AI_UPSTREAM_STRATEGY = 'ai.upstream_strategy'
APP_SETTING_AI_MODEL_PRIORITY = 'ai.model_priority'
APP_SETTING_AI_DISABLED_UPSTREAMS = 'ai.disabled_upstreams'
APP_SETTING_AI_UPSTREAMS = 'ai.upstreams'
AI_UPSTREAM_STRATEGY_OPTIONS = ('priority', 'round_robin', 'adaptive', 'adaptive_latency')
AI_ROUTING_STRATEGY_OPTIONS = ('ucb', 'adaptive', 'adaptive_latency', 'round_robin', 'priority')
AI_ROUTING_POLICY_OPTIONS = ('heuristic', 'auto')
DEFAULT_AI_EXPLORATION_RATE = 0.05
DEFAULT_AI_EXPLORATION_MIN_CALLS = 20
AI_CATALOG_FILTER_DEFAULTS = {'enabled': False, 'max_age_mins': 60, 'strict_on_explicit': True, 'strict_on_default': False, 'fail_open_on_missing': True}

def _ai_upstreams_file_path() -> Path:
    return _ai_configuration_directory() / 'ai_upstreams.json'

def _ai_model_map_file_path() -> Path:
    return _ai_configuration_directory() / 'ai_model_map.json'

def _ai_configuration_directory() -> Path:
    directory = os.environ.get('CALLFLOW_AI_CONFIGURATION_DIR', '').strip()
    return Path(directory) if directory else Path(__file__).resolve().parents[1] / 'data'

def _read_ai_model_map_raw() -> Dict[str, Any]:
    path = _ai_model_map_file_path()
    try:
        if not path.is_file():
            return {}
        raw = path.read_text(encoding='utf-8', errors='replace')
        if not raw.strip():
            return {}
        data = json.loads(raw)
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}

def _write_ai_model_map_raw(data: Dict[str, Any]) -> None:
    path = _ai_model_map_file_path()
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
    except Exception:
        pass
    payload = json.dumps(data, ensure_ascii=True, indent=2)
    try:
        tmp = path.with_suffix(path.suffix + '.tmp')
        tmp.write_text(payload + '\n', encoding='utf-8')
        tmp.replace(path)
    except Exception:
        return

def _build_allowed_lookup_from_list(models: Sequence[str], *, fallback: Sequence[str]) -> Tuple[Tuple[str, ...], Dict[str, str]]:
    out: List[str] = []
    lookup: Dict[str, str] = {}
    for raw_model in models:
        canon = str(raw_model or '').strip()
        if not canon:
            continue
        key = canon.lower()
        if key in lookup:
            continue
        out.append(canon)
        lookup[key] = canon
    if not out:
        out = [str(m).strip() for m in fallback if str(m).strip()]
        lookup = {m.lower(): m for m in out}
    for canon in out:
        for variant in _model_key_variants(canon):
            lookup.setdefault(variant, canon)
    return (tuple(out), lookup)

def _load_ai_model_map_state() -> Dict[str, Any]:
    path = _ai_model_map_file_path()
    mtime = path.stat().st_mtime if path.exists() else None
    with AI_MODEL_MAP_LOCK:
        if mtime is not None and AI_MODEL_MAP_STATE.get('mtime') == mtime:
            return AI_MODEL_MAP_STATE
        raw = _read_ai_model_map_raw()
        raw_models = raw.get('canonical_models') if isinstance(raw.get('canonical_models'), list) else []
        canonical_models, lookup = _build_allowed_lookup_from_list(raw_models, fallback=ALLOWED_AI_MODELS)
        raw_mappings = raw.get('mappings') if isinstance(raw.get('mappings'), dict) else {}
        mappings: Dict[str, Dict[str, Optional[str]]] = {}
        if isinstance(raw_mappings, dict):
            for upstream_name, mapping in raw_mappings.items():
                if not isinstance(mapping, dict):
                    continue
                up_key = str(upstream_name or '').strip()
                if not up_key:
                    continue
                up_low = up_key.lower()
                for canon_raw, actual_raw in mapping.items():
                    if not isinstance(canon_raw, str):
                        continue
                    canon = lookup.get(canon_raw.strip().lower())
                    if not canon:
                        continue
                    if actual_raw is None:
                        mappings.setdefault(up_low, {})[canon] = None
                        continue
                    actual = str(actual_raw).strip()
                    if not actual:
                        mappings.setdefault(up_low, {})[canon] = None
                        continue
                    mappings.setdefault(up_low, {})[canon] = actual
        AI_MODEL_MAP_STATE.update({'mtime': mtime, 'canonical_models': canonical_models, 'lookup': lookup, 'mappings': mappings, 'updated_at': raw.get('updated_at')})
        return AI_MODEL_MAP_STATE

def _get_effective_canonical_models() -> Tuple[str, ...]:
    state = _load_ai_model_map_state()
    models = state.get('canonical_models')
    if isinstance(models, (list, tuple)):
        return tuple(models)
    return ALLOWED_AI_MODELS

def _get_effective_canonical_lookup() -> Dict[str, str]:
    state = _load_ai_model_map_state()
    lookup = state.get('lookup')
    return lookup if isinstance(lookup, dict) else ALLOWED_AI_MODELS_LOOKUP

def _resolve_upstream_model_mapping(upstream_name: str, canonical_model: str) -> Optional[str]:
    if not upstream_name:
        return None
    low = (canonical_model or '').strip().lower()
    if not low:
        return None
    lookup = _get_effective_canonical_lookup()
    canon = lookup.get(low)
    if not canon:
        return None
    state = _load_ai_model_map_state()
    mappings = state.get('mappings') if isinstance(state.get('mappings'), dict) else {}
    mapping = mappings.get(str(upstream_name).strip().lower())
    if not isinstance(mapping, dict):
        return None
    actual = mapping.get(canon)
    return str(actual).strip() if actual else None

def _lookup_upstream_model_mapping_entry(upstream_name: str, canonical_model: str) -> Tuple[bool, Optional[str]]:
    """
    Returns (present, value) where:
      - present=False means no mapping entry exists for this canonical model on this upstream
      - present=True,value=None means explicitly disabled (null) for this upstream
      - present=True,value=str means mapped model id
    """
    if not upstream_name:
        return (False, None)
    low = (canonical_model or '').strip().lower()
    if not low:
        return (False, None)
    lookup = _get_effective_canonical_lookup()
    canon = lookup.get(low)
    if not canon:
        return (False, None)
    state = _load_ai_model_map_state()
    mappings = state.get('mappings') if isinstance(state.get('mappings'), dict) else {}
    mapping = mappings.get(str(upstream_name).strip().lower())
    if not isinstance(mapping, dict):
        return (False, None)
    if canon not in mapping:
        return (False, None)
    raw = mapping.get(canon)
    if raw is None:
        return (True, None)
    value = str(raw).strip()
    return (True, value if value else None)

def _update_ai_model_map_file(*, canonical_models: Optional[List[str]]=None, mappings: Optional[Dict[str, Dict[str, Optional[str]]]]=None, allow_overwrite: bool=True) -> None:
    with AI_MODEL_MAP_LOCK:
        raw = _read_ai_model_map_raw()
        raw_models = raw.get('canonical_models') if isinstance(raw.get('canonical_models'), list) else []
        if canonical_models is not None:
            cleaned = [str(m or '').strip() for m in canonical_models if str(m or '').strip()]
            if cleaned:
                raw['canonical_models'] = cleaned
                raw_models = cleaned
            else:
                raw.pop('canonical_models', None)
                raw_models = []
        canonical_models_tuple, lookup = _build_allowed_lookup_from_list(raw_models, fallback=ALLOWED_AI_MODELS)
        raw_mappings = raw.get('mappings') if isinstance(raw.get('mappings'), dict) else {}
        if mappings:
            for upstream_name, mapping_patch in mappings.items():
                if not isinstance(mapping_patch, dict):
                    continue
                up_key = str(upstream_name or '').strip()
                if not up_key:
                    continue
                up_low = up_key.lower()
                current = raw_mappings.get(up_low)
                if not isinstance(current, dict):
                    current = {}
                for canon_raw, actual_raw in mapping_patch.items():
                    if not isinstance(canon_raw, str):
                        continue
                    canon = lookup.get(canon_raw.strip().lower())
                    if not canon:
                        continue
                    if actual_raw is None:
                        current[canon] = None
                        continue
                    actual = str(actual_raw).strip()
                    if not actual:
                        current.pop(canon, None)
                        continue
                    if not allow_overwrite and canon in current:
                        continue
                    current[canon] = actual
                if current:
                    raw_mappings[up_low] = current
                else:
                    raw_mappings.pop(up_low, None)
        if raw_mappings:
            raw['mappings'] = raw_mappings
        else:
            raw.pop('mappings', None)
        raw['updated_at'] = utcnow().isoformat()
        if canonical_models_tuple:
            raw.setdefault('canonical_models', list(canonical_models_tuple))
        _write_ai_model_map_raw(raw)
        AI_MODEL_MAP_STATE['mtime'] = None

def _auto_update_model_map_for_upstream(upstream_name: str, catalog: set[str]) -> None:
    if not upstream_name or not catalog:
        return
    state = _load_ai_model_map_state()
    canonical_models = state.get('canonical_models') or []
    existing = (state.get('mappings') or {}).get(str(upstream_name).strip().lower()) or {}
    patch: Dict[str, Optional[str]] = {}
    for canon in canonical_models:
        if canon in existing:
            continue
        mapped = resolve_model_id_from_catalog(canon, catalog)
        if not mapped:
            continue
        if str(mapped).strip().lower() == str(canon).strip().lower():
            continue
        patch[canon] = mapped
    if patch:
        _update_ai_model_map_file(mappings={upstream_name: patch}, allow_overwrite=False)

def _read_ai_upstreams_file_raw() -> Dict[str, Any]:
    path = _ai_upstreams_file_path()
    try:
        if not path.is_file():
            return {}
        raw = path.read_text(encoding='utf-8')
        if not raw.strip():
            return {}
        data = json.loads(raw)
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}

def _merge_ai_upstream_records(existing_raw: Any, incoming_raw: Any) -> List[Dict[str, Any]]:
    existing_list = existing_raw if isinstance(existing_raw, list) else []
    incoming_list = incoming_raw if isinstance(incoming_raw, list) else []
    existing_map: Dict[str, Dict[str, Any]] = {}
    existing_order: List[str] = []
    for item in existing_list:
        if not isinstance(item, dict):
            continue
        name = _normalize_upstream_name(item.get('name'))
        if not name:
            continue
        low = name.lower()
        if low in existing_map:
            continue
        payload = dict(item)
        payload['name'] = name
        existing_map[low] = payload
        existing_order.append(low)
    new_order: List[str] = []
    for item in incoming_list:
        if not isinstance(item, dict):
            continue
        name = _normalize_upstream_name(item.get('name'))
        if not name:
            continue
        low = name.lower()
        payload = dict(item)
        payload['name'] = name
        if low in existing_map:
            existing_map[low] = {**existing_map[low], **payload}
        else:
            existing_map[low] = payload
            new_order.append(low)
    return [existing_map[key] for key in existing_order] + [existing_map[key] for key in new_order]

def _deep_merge_dicts(base: Any, patch: Any) -> Dict[str, Any]:
    if not isinstance(base, dict):
        base = {}
    if not isinstance(patch, dict):
        patch = {}
    out: Dict[str, Any] = dict(base)
    for key, value in patch.items():
        if isinstance(value, dict) and isinstance(out.get(key), dict):
            out[key] = _deep_merge_dicts(out.get(key), value)
        else:
            out[key] = value
    return out

def _merge_ci_string_lists(existing_raw: Any, incoming_raw: Any) -> List[str]:
    existing_list = existing_raw if isinstance(existing_raw, list) else []
    incoming_list = incoming_raw if isinstance(incoming_raw, list) else []
    out: List[str] = []
    seen: set[str] = set()
    for item in existing_list + incoming_list:
        if not isinstance(item, str):
            continue
        name = item.strip()
        if not name:
            continue
        low = name.lower()
        if low in seen:
            continue
        seen.add(low)
        out.append(name)
    return out

def _merge_ai_upstreams_file(existing: Dict[str, Any], incoming: Dict[str, Any]) -> Dict[str, Any]:
    merged: Dict[str, Any] = dict(existing or {})
    routing_payload = incoming.get('routing') if isinstance(incoming.get('routing'), dict) else None
    if routing_payload is None and isinstance(incoming.get('defaults'), dict):
        routing_payload = incoming.get('defaults')
    if isinstance(routing_payload, dict):
        base = merged.get('routing')
        if not isinstance(base, dict) and isinstance(merged.get('defaults'), dict):
            base = merged.get('defaults')
        merged['routing'] = {**(base if isinstance(base, dict) else {}), **routing_payload}
        merged.pop('defaults', None)
    for key in ('health', 'model_health', 'preflight', 'catalog_filter'):
        if isinstance(incoming.get(key), dict):
            base = merged.get(key)
            merged[key] = {**(base if isinstance(base, dict) else {}), **incoming[key]}
    if isinstance(incoming.get('runtime'), dict):
        merged['runtime'] = _deep_merge_dicts(merged.get('runtime'), incoming.get('runtime'))
    if isinstance(incoming.get('disabled_upstreams'), list):
        merged['disabled_upstreams'] = _merge_ci_string_lists(merged.get('disabled_upstreams'), incoming.get('disabled_upstreams'))
    if isinstance(incoming.get('upstreams'), list):
        merged['upstreams'] = _merge_ai_upstream_records(existing.get('upstreams'), incoming.get('upstreams'))
    return merged

def _extract_ai_upstreams_payload(payload: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    if isinstance(payload.get('upstreams_file'), dict):
        return payload.get('upstreams_file')
    if any((key in payload for key in ('upstreams', 'routing', 'defaults', 'health', 'model_health', 'preflight', 'catalog_filter', 'runtime', 'disabled_upstreams'))):
        return payload
    return None
AI_ROUTING_ALLOWED_KEYS = {'stream', 'strategy', 'upstream_name', 'model_priority', 'exploration_rate', 'exploration_min_calls', 'upstream_allowlist', 'upstream_denylist', 'model_allowlist', 'model_denylist', 'model_fallbacks_raw', 'quota_cooldown_secs', 'error_cooldown_secs', 'quota_cooldown_max_secs', 'error_cooldown_max_secs', 'backoff_exponent_cap', 'retry_after_floor_secs', 'server_rate_limit_window_secs', 'server_rate_limit_max_requests', 'server_rate_limit_scale_by_available_upstreams', 'server_rate_limit_scale_cap', 'connect_timeout_secs', 'upstream_timeout_secs'}

def _normalize_routing_from_legacy_defaults(raw: Dict[str, Any]) -> Dict[str, Any]:
    """
    Legacy 'defaults' used to include url/model/key. In schema v2, 'routing' only stores
    routing/policy knobs and never stores endpoint credentials.
    """
    if not isinstance(raw, dict):
        return {}
    out: Dict[str, Any] = {}
    for key, value in raw.items():
        if key in ('upstream_strategy', 'routing_policy'):
            continue
        if key not in AI_ROUTING_ALLOWED_KEYS:
            continue
        out[key] = value
    if 'strategy' in out:
        normalized = _normalize_routing_strategy(out.get('strategy'))
        if normalized:
            out['strategy'] = normalized
        else:
            out.pop('strategy', None)
        return out
    legacy_policy = _normalize_routing_policy(raw.get('routing_policy'))
    legacy_upstream_strategy = _normalize_upstream_strategy(raw.get('upstream_strategy'))
    if legacy_policy == 'auto':
        out['strategy'] = 'ucb'
    elif legacy_upstream_strategy:
        out['strategy'] = legacy_upstream_strategy
    elif legacy_policy == 'heuristic':
        out['strategy'] = 'priority'
    return out

def _maybe_migrate_ai_upstreams_file_schema() -> None:
    """
    One-time-ish migration:
    - Top-level key rename: defaults -> routing
    - Drop legacy credential fields (url/model/key) from routing.
    """
    cfg = _read_ai_upstreams_file_raw()
    if not cfg:
        return
    changed = False
    if isinstance(cfg.get('routing'), dict):
        routing = dict(cfg.get('routing') or {})
    else:
        routing = {}
    if isinstance(cfg.get('defaults'), dict):
        legacy_defaults = dict(cfg.get('defaults') or {})
        legacy = _normalize_routing_from_legacy_defaults(legacy_defaults)
        if legacy:
            routing = {**legacy, **routing}
        try:
            legacy_url = str(legacy_defaults.get('url') or '').strip()
            legacy_key = str(legacy_defaults.get('key') or '')
            legacy_model = str(legacy_defaults.get('model') or '').strip()
            legacy_stream_raw = legacy_defaults.get('stream')
            legacy_stream = legacy_stream_raw if isinstance(legacy_stream_raw, bool) else _parse_bool_setting(str(legacy_stream_raw)) if legacy_stream_raw is not None else None
            has_upstreams = isinstance(cfg.get('upstreams'), list) and bool(cfg.get('upstreams'))
            if legacy_url and (not has_upstreams):
                try:
                    url_norm = validate_custom_ai_url(legacy_url).rstrip('/')
                except ValueError:
                    url_norm = ''
                if url_norm:
                    rec: Dict[str, Any] = {'name': 'default', 'url': url_norm, 'key': legacy_key, 'mode': 'auto'}
                    if legacy_model:
                        rec['preferred_model'] = legacy_model
                    if legacy_stream is not None:
                        rec['stream'] = bool(legacy_stream)
                    cfg['upstreams'] = [rec]
                    changed = True
        except Exception:
            pass
        cfg.pop('defaults', None)
        changed = True
    if routing:
        normalized = _normalize_routing_from_legacy_defaults(routing)
        if normalized != routing:
            routing = normalized
            changed = True
        cfg['routing'] = routing
    if changed:
        _write_ai_upstreams_file_raw(cfg)

def _extract_ai_model_map_payload(payload: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    if isinstance(payload.get('model_map_file'), dict):
        return payload.get('model_map_file')
    if any((key in payload for key in ('canonical_models', 'mappings'))):
        return payload
    return None

def _read_ai_health_settings_from_file() -> Dict[str, Any]:
    cfg = _read_ai_upstreams_file_raw()
    raw = cfg.get('health')
    return raw if isinstance(raw, dict) else {}

def _read_ai_model_health_settings_from_file() -> Dict[str, Any]:
    cfg = _read_ai_upstreams_file_raw()
    raw = cfg.get('model_health')
    return raw if isinstance(raw, dict) else {}

def _read_ai_catalog_filter_settings_from_file() -> Dict[str, Any]:
    cfg = _read_ai_upstreams_file_raw()
    raw = cfg.get('catalog_filter')
    return raw if isinstance(raw, dict) else {}

def _read_ai_preflight_settings_from_file() -> Dict[str, Any]:
    cfg = _read_ai_upstreams_file_raw()
    raw = cfg.get('preflight')
    return raw if isinstance(raw, dict) else {}

def _read_ai_runtime_settings_from_file() -> Dict[str, Any]:
    """
    Runtime knobs for the AI subsystem that used to be sourced from env vars.
    These are now file-driven via data/ai_upstreams.json -> runtime.
    """
    cfg = _read_ai_upstreams_file_raw()
    raw = cfg.get('runtime')
    return raw if isinstance(raw, dict) else {}

def _refresh_ai_health_settings_from_file() -> None:
    cfg = _read_ai_health_settings_from_file()
    if not cfg:
        return
    global AI_UPSTREAM_HEALTH_SCORE_ENABLED, AI_UPSTREAM_HEALTH_PENALTY_WEIGHT, AI_UPSTREAM_HEALTH_WINDOW_MINS, AI_UPSTREAM_HEALTH_MIN_CALLS
    raw_enabled = cfg.get('enabled')
    parsed_enabled = raw_enabled if isinstance(raw_enabled, bool) else _parse_bool_setting(raw_enabled) if raw_enabled is not None else None
    if parsed_enabled is not None:
        AI_UPSTREAM_HEALTH_SCORE_ENABLED = bool(parsed_enabled)
    raw_penalty = cfg.get('penalty_weight')
    parsed_penalty = _parse_optional_float(raw_penalty)
    if parsed_penalty is not None:
        AI_UPSTREAM_HEALTH_PENALTY_WEIGHT = float(parsed_penalty)
    raw_window = cfg.get('window_mins')
    parsed_window = _parse_optional_int(raw_window)
    if parsed_window is not None:
        AI_UPSTREAM_HEALTH_WINDOW_MINS = max(1, int(parsed_window))
    raw_min_calls = cfg.get('min_calls')
    parsed_min_calls = _parse_non_negative_int(raw_min_calls)
    if parsed_min_calls is not None:
        AI_UPSTREAM_HEALTH_MIN_CALLS = max(0, int(parsed_min_calls))

def _refresh_ai_model_health_settings_from_file() -> None:
    cfg = _read_ai_model_health_settings_from_file()
    if not cfg:
        return
    global AI_UPSTREAM_MODEL_HEALTH_ENABLED, AI_UPSTREAM_MODEL_HEALTH_WINDOW_MINS, AI_UPSTREAM_MODEL_HEALTH_MIN_CALLS, AI_UPSTREAM_MODEL_HEALTH_LATENCY_WEIGHT, AI_UPSTREAM_MODEL_HEALTH_PROFILE, AI_UPSTREAM_MODEL_HEALTH_TTL_SECS
    raw_enabled = cfg.get('enabled')
    parsed_enabled = raw_enabled if isinstance(raw_enabled, bool) else _parse_bool_setting(raw_enabled) if raw_enabled is not None else None
    if parsed_enabled is not None:
        AI_UPSTREAM_MODEL_HEALTH_ENABLED = bool(parsed_enabled)
    raw_window = cfg.get('window_mins')
    parsed_window = _parse_optional_int(raw_window)
    if parsed_window is not None:
        AI_UPSTREAM_MODEL_HEALTH_WINDOW_MINS = max(1, int(parsed_window))
    raw_min_calls = cfg.get('min_calls')
    parsed_min_calls = _parse_non_negative_int(raw_min_calls)
    if parsed_min_calls is not None:
        AI_UPSTREAM_MODEL_HEALTH_MIN_CALLS = max(0, int(parsed_min_calls))
    raw_weight = cfg.get('latency_weight')
    parsed_weight = _parse_optional_float(raw_weight)
    if parsed_weight is not None and parsed_weight >= 0:
        AI_UPSTREAM_MODEL_HEALTH_LATENCY_WEIGHT = float(parsed_weight)
    raw_profile = cfg.get('profile')
    if raw_profile is not None:
        AI_UPSTREAM_MODEL_HEALTH_PROFILE = str(raw_profile or '').strip().lower()
    raw_ttl = cfg.get('ttl_secs')
    parsed_ttl = _parse_optional_int(raw_ttl)
    if parsed_ttl is not None:
        AI_UPSTREAM_MODEL_HEALTH_TTL_SECS = max(5, int(parsed_ttl))

def _refresh_ai_preflight_settings_from_file() -> None:
    cfg = _read_ai_preflight_settings_from_file()
    if not cfg:
        return
    global AI_UPSTREAM_PREFLIGHT_ENABLED, AI_UPSTREAM_PREFLIGHT_INTERVAL_SECS, AI_UPSTREAM_PREFLIGHT_MODELS_RAW
    global AI_UPSTREAM_PREFLIGHT_PROBE_ENABLED, AI_UPSTREAM_PREFLIGHT_PROBE_PROMPT
    global AI_UPSTREAM_PREFLIGHT_PROBE_TIMEOUT_SECS, AI_UPSTREAM_PREFLIGHT_PROBE_MAX_TOKENS, AI_UPSTREAM_PREFLIGHT_PROBE_MAX_MODELS
    raw_enabled = cfg.get('enabled')
    parsed_enabled = raw_enabled if isinstance(raw_enabled, bool) else _parse_bool_setting(raw_enabled) if raw_enabled is not None else None
    if parsed_enabled is not None:
        AI_UPSTREAM_PREFLIGHT_ENABLED = bool(parsed_enabled)
    raw_interval = cfg.get('interval_secs')
    parsed_interval = _parse_optional_int(raw_interval)
    if parsed_interval is not None:
        AI_UPSTREAM_PREFLIGHT_INTERVAL_SECS = max(60, int(parsed_interval))
    if 'models' in cfg:
        AI_UPSTREAM_PREFLIGHT_MODELS_RAW = cfg.get('models')
    if 'probe_enabled' in cfg:
        raw_probe = cfg.get('probe_enabled')
        parsed_probe = raw_probe if isinstance(raw_probe, bool) else _parse_bool_setting(raw_probe) if raw_probe is not None else None
        if parsed_probe is not None:
            AI_UPSTREAM_PREFLIGHT_PROBE_ENABLED = bool(parsed_probe)
    if 'probe_prompt' in cfg:
        AI_UPSTREAM_PREFLIGHT_PROBE_PROMPT = str(cfg.get('probe_prompt') or '').strip() or AI_UPSTREAM_PREFLIGHT_PROBE_PROMPT
    if 'probe_timeout_secs' in cfg:
        parsed = _parse_optional_int(cfg.get('probe_timeout_secs'))
        if parsed is not None:
            AI_UPSTREAM_PREFLIGHT_PROBE_TIMEOUT_SECS = max(5, int(parsed))
    if 'probe_max_tokens' in cfg:
        parsed = _parse_optional_int(cfg.get('probe_max_tokens'))
        if parsed is not None:
            AI_UPSTREAM_PREFLIGHT_PROBE_MAX_TOKENS = max(1, int(parsed))
    if 'probe_max_models' in cfg:
        parsed = _parse_optional_int(cfg.get('probe_max_models'))
        if parsed is not None:
            AI_UPSTREAM_PREFLIGHT_PROBE_MAX_MODELS = max(1, min(5, int(parsed)))

def _refresh_ai_runtime_settings_from_file() -> None:
    cfg = _read_ai_runtime_settings_from_file()
    if not cfg:
        return
    global AI_CUSTOM_DATA_PATH
    global AI_DUMP_PAYLOADS, AI_DUMP_PAYLOAD_MAX_FILES
    global AI_LOG_REQUESTS, AI_LOG_MAX_CHARS, AI_LOG_MAX_BYTES, AI_LOG_MAX_FILES
    global AI_ERROR_LOG_MAX_BYTES, AI_ERROR_LOG_MAX_FILES
    global PENDING_GENERATION_MAX_ATTEMPTS, PENDING_GENERATION_RETRY_SECS, PENDING_GENERATION_COOLDOWN_SECS, PENDING_GENERATION_ENDPOINT
    global QUEUE_BEACON_MAX_MESSAGES
    global AI_SUPPORTED_LIMIT, AI_IDX_ENTRY_MAX_ITEMS, AI_IDX_ENTRY_MAX_TOKEN_LEN, AI_IDX_ENTRY_MAX_MESSAGE_ID_LEN
    global AI_MINUTE_STATS_RETENTION_DAYS, AI_MINUTE_STATS_PRUNE_INTERVAL_SECS
    global AI_UPSTREAM_ERRORS_RETENTION_DAYS, AI_UPSTREAM_ERRORS_PRUNE_INTERVAL_SECS
    global ATTACHMENT_MAX_COUNT, ATTACHMENT_MAX_BYTES

    def _get(mapping: Dict[str, Any], *keys: str) -> Any:
        for key in keys:
            if key in mapping:
                return mapping.get(key)
        return None
    custom_path = _get(cfg, 'custom_messages_path', 'customMessagesPath')
    if custom_path is not None:
        try:
            AI_CUSTOM_DATA_PATH = str(resolve_ai_custom_data_path(custom_path))
        except ValueError:
            AI_CUSTOM_DATA_PATH = str(resolve_ai_custom_data_path())
    logs = cfg.get('logs') if isinstance(cfg.get('logs'), dict) else {}
    dump_payloads = _get(logs, 'dump_payloads', 'dumpPayloads')
    if dump_payloads is None:
        dump_payloads = _get(cfg, 'dump_payloads', 'dumpPayloads')
    if dump_payloads is not None:
        parsed = dump_payloads if isinstance(dump_payloads, bool) else _parse_bool_setting(str(dump_payloads))
        if parsed is not None:
            AI_DUMP_PAYLOADS = bool(parsed)
    dump_max_files = _get(logs, 'dump_payload_max_files', 'dumpPayloadMaxFiles', 'dump_payload_max', 'dumpPayloadMax')
    if dump_max_files is None:
        dump_max_files = _get(cfg, 'dump_payload_max_files', 'dumpPayloadMaxFiles', 'dump_payload_max', 'dumpPayloadMax')
    parsed = _parse_non_negative_int(dump_max_files)
    if parsed is not None:
        AI_DUMP_PAYLOAD_MAX_FILES = max(0, int(parsed))
    log_requests = _get(logs, 'log_requests', 'logRequests')
    if log_requests is None:
        log_requests = _get(cfg, 'log_requests', 'logRequests')
    if log_requests is not None:
        parsed = log_requests if isinstance(log_requests, bool) else _parse_bool_setting(str(log_requests))
        if parsed is not None:
            AI_LOG_REQUESTS = bool(parsed)
    parsed = _parse_non_negative_int(_get(logs, 'log_max_chars', 'logMaxChars', 'max_chars', 'maxChars'))
    if parsed is not None:
        AI_LOG_MAX_CHARS = max(0, int(parsed))
    parsed = _parse_non_negative_int(_get(logs, 'log_max_bytes', 'logMaxBytes', 'max_bytes', 'maxBytes'))
    if parsed is not None:
        AI_LOG_MAX_BYTES = max(0, int(parsed))
    parsed = _parse_non_negative_int(_get(logs, 'log_max_files', 'logMaxFiles', 'max_files', 'maxFiles'))
    if parsed is not None:
        AI_LOG_MAX_FILES = max(0, int(parsed))
    error_logs = logs.get('error') if isinstance(logs.get('error'), dict) else {}
    parsed = _parse_non_negative_int(_get(error_logs, 'max_bytes', 'maxBytes'))
    if parsed is None:
        parsed = _parse_non_negative_int(_get(logs, 'error_log_max_bytes', 'errorLogMaxBytes'))
    if parsed is None:
        parsed = _parse_non_negative_int(_get(cfg, 'error_log_max_bytes', 'errorLogMaxBytes'))
    if parsed is not None:
        AI_ERROR_LOG_MAX_BYTES = max(0, int(parsed))
    parsed = _parse_non_negative_int(_get(error_logs, 'max_files', 'maxFiles'))
    if parsed is None:
        parsed = _parse_non_negative_int(_get(logs, 'error_log_max_files', 'errorLogMaxFiles'))
    if parsed is None:
        parsed = _parse_non_negative_int(_get(cfg, 'error_log_max_files', 'errorLogMaxFiles'))
    if parsed is not None:
        AI_ERROR_LOG_MAX_FILES = max(0, int(parsed))
    pending = cfg.get('pending_generation') if isinstance(cfg.get('pending_generation'), dict) else cfg.get('pending') if isinstance(cfg.get('pending'), dict) else {}
    parsed = _parse_optional_int(_get(pending, 'max_attempts', 'maxAttempts'))
    if parsed is None:
        parsed = _parse_optional_int(_get(cfg, 'pending_max_attempts', 'pendingMaxAttempts'))
    if parsed is not None:
        PENDING_GENERATION_MAX_ATTEMPTS = max(1, int(parsed))
    parsed = _parse_optional_int(_get(pending, 'retry_secs', 'retrySecs'))
    if parsed is None:
        parsed = _parse_optional_int(_get(cfg, 'pending_retry_secs', 'pendingRetrySecs'))
    if parsed is not None:
        PENDING_GENERATION_RETRY_SECS = max(5, int(parsed))
    parsed = _parse_optional_int(_get(pending, 'cooldown_secs', 'cooldownSecs'))
    if parsed is None:
        parsed = _parse_optional_int(_get(cfg, 'pending_cooldown_secs', 'pendingCooldownSecs'))
    if parsed is not None:
        PENDING_GENERATION_COOLDOWN_SECS = max(5, int(parsed))
    endpoint = _get(pending, 'endpoint')
    if endpoint is None:
        endpoint = _get(cfg, 'pending_endpoint', 'pendingEndpoint')
    if endpoint is not None:
        value = str(endpoint or '').strip()
        if value:
            PENDING_GENERATION_ENDPOINT = value
    parsed = _parse_optional_int(_get(cfg, 'queue_beacon_max_messages', 'queueBeaconMaxMessages'))
    if parsed is not None:
        QUEUE_BEACON_MAX_MESSAGES = max(1, int(parsed))
    parsed = _parse_non_negative_int(_get(cfg, 'supported_limit', 'supportedLimit'))
    if parsed is not None:
        AI_SUPPORTED_LIMIT = int(parsed)
    idx = cfg.get('idx_entry') if isinstance(cfg.get('idx_entry'), dict) else cfg.get('idxEntry') if isinstance(cfg.get('idxEntry'), dict) else {}
    parsed = _parse_optional_int(_get(idx, 'max_items', 'maxItems'))
    if parsed is None:
        parsed = _parse_optional_int(_get(cfg, 'idx_entry_max_items', 'idxEntryMaxItems'))
    if parsed is not None:
        AI_IDX_ENTRY_MAX_ITEMS = max(1, int(parsed))
    parsed = _parse_optional_int(_get(idx, 'max_token_len', 'maxTokenLen'))
    if parsed is None:
        parsed = _parse_optional_int(_get(cfg, 'idx_entry_max_token_len', 'idxEntryMaxTokenLen'))
    if parsed is not None:
        AI_IDX_ENTRY_MAX_TOKEN_LEN = max(1, int(parsed))
    parsed = _parse_optional_int(_get(idx, 'max_message_id_len', 'maxMessageIdLen'))
    if parsed is None:
        parsed = _parse_optional_int(_get(cfg, 'idx_entry_max_message_id_len', 'idxEntryMaxMessageIdLen'))
    if parsed is not None:
        AI_IDX_ENTRY_MAX_MESSAGE_ID_LEN = max(1, int(parsed))
    minute_stats = cfg.get('minute_stats') if isinstance(cfg.get('minute_stats'), dict) else cfg.get('minuteStats') if isinstance(cfg.get('minuteStats'), dict) else {}
    parsed = _parse_optional_int(_get(minute_stats, 'retention_days', 'retentionDays'))
    if parsed is not None:
        AI_MINUTE_STATS_RETENTION_DAYS = max(1, min(365, int(parsed)))
    parsed = _parse_optional_int(_get(minute_stats, 'prune_interval_secs', 'pruneIntervalSecs'))
    if parsed is not None:
        AI_MINUTE_STATS_PRUNE_INTERVAL_SECS = max(60, min(24 * 3600, int(parsed)))
    upstream_errors = cfg.get('upstream_errors') if isinstance(cfg.get('upstream_errors'), dict) else cfg.get('upstreamErrors') if isinstance(cfg.get('upstreamErrors'), dict) else {}
    parsed = _parse_optional_int(_get(upstream_errors, 'retention_days', 'retentionDays'))
    if parsed is not None:
        AI_UPSTREAM_ERRORS_RETENTION_DAYS = max(1, min(365, int(parsed)))
    parsed = _parse_optional_int(_get(upstream_errors, 'prune_interval_secs', 'pruneIntervalSecs'))
    if parsed is not None:
        AI_UPSTREAM_ERRORS_PRUNE_INTERVAL_SECS = max(60, min(24 * 3600, int(parsed)))
    attachments = cfg.get('attachments') if isinstance(cfg.get('attachments'), dict) else {}
    parsed = _parse_optional_int(_get(attachments, 'max_count', 'maxCount'))
    if parsed is not None:
        ATTACHMENT_MAX_COUNT = max(0, int(parsed))
    parsed = _parse_non_negative_int(_get(attachments, 'max_bytes', 'maxBytes'))
    if parsed is not None:
        ATTACHMENT_MAX_BYTES = max(0, int(parsed))

def _write_ai_upstreams_file_raw(data: Dict[str, Any]) -> None:
    validate_ai_upstreams_runtime_configuration(data)
    path = _ai_upstreams_file_path()
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_suffix(path.suffix + '.tmp')
        tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding='utf-8')
        tmp.replace(path)
    except Exception:
        return

def _read_ai_routing_from_file() -> Tuple[Dict[str, Any], Dict[str, bool]]:
    cfg = _read_ai_upstreams_file_raw()
    raw = cfg.get('routing')
    if not isinstance(raw, dict) and isinstance(cfg.get('defaults'), dict):
        raw = cfg.get('defaults')
    routing = _normalize_routing_from_legacy_defaults(raw if isinstance(raw, dict) else {})
    overrides = {key: key in routing for key in AI_ROUTING_ALLOWED_KEYS}
    return (routing, overrides)

def _update_ai_routing_file(patch: Dict[str, Any]) -> None:
    cfg = _read_ai_upstreams_file_raw()
    raw = cfg.get('routing')
    if not isinstance(raw, dict) and isinstance(cfg.get('defaults'), dict):
        raw = cfg.get('defaults')
    routing = _normalize_routing_from_legacy_defaults(raw if isinstance(raw, dict) else {})
    for key, value in (patch or {}).items():
        if value is None:
            routing.pop(key, None)
            continue
        if isinstance(value, str):
            if not value.strip():
                routing.pop(key, None)
            else:
                routing[key] = value
            continue
        if isinstance(value, bool):
            routing[key] = value
            continue
        routing[key] = value
    routing = _normalize_routing_from_legacy_defaults(routing)
    if routing:
        cfg['routing'] = routing
    else:
        cfg.pop('routing', None)
    cfg.pop('defaults', None)
    _write_ai_upstreams_file_raw(cfg)

def _read_ai_defaults_from_file() -> Tuple[Dict[str, Any], Dict[str, bool]]:
    return _read_ai_routing_from_file()

def _update_ai_defaults_file(patch: Dict[str, Any]) -> None:
    _update_ai_routing_file(patch)

def _update_ai_health_settings_file(patch: Dict[str, Any]) -> None:
    cfg = _read_ai_upstreams_file_raw()
    raw = cfg.get('health')
    health = raw if isinstance(raw, dict) else {}
    for key, value in (patch or {}).items():
        if value is None:
            health.pop(key, None)
            continue
        health[key] = value
    if health:
        cfg['health'] = health
    else:
        cfg.pop('health', None)
    _write_ai_upstreams_file_raw(cfg)

def _update_ai_model_health_settings_file(patch: Dict[str, Any]) -> None:
    cfg = _read_ai_upstreams_file_raw()
    raw = cfg.get('model_health')
    model_health = raw if isinstance(raw, dict) else {}
    for key, value in (patch or {}).items():
        if value is None:
            model_health.pop(key, None)
            continue
        model_health[key] = value
    if model_health:
        cfg['model_health'] = model_health
    else:
        cfg.pop('model_health', None)
    _write_ai_upstreams_file_raw(cfg)

def _update_ai_preflight_settings_file(patch: Dict[str, Any]) -> None:
    cfg = _read_ai_upstreams_file_raw()
    raw = cfg.get('preflight')
    preflight = raw if isinstance(raw, dict) else {}
    for key, value in (patch or {}).items():
        if value is None:
            preflight.pop(key, None)
            continue
        preflight[key] = value
    if preflight:
        cfg['preflight'] = preflight
    else:
        cfg.pop('preflight', None)
    _write_ai_upstreams_file_raw(cfg)

def _update_ai_catalog_filter_settings_file(patch: Dict[str, Any]) -> None:
    cfg = _read_ai_upstreams_file_raw()
    raw = cfg.get('catalog_filter')
    catalog_filter = raw if isinstance(raw, dict) else {}
    for key, value in (patch or {}).items():
        if value is None:
            catalog_filter.pop(key, None)
            continue
        catalog_filter[key] = value
    if catalog_filter:
        cfg['catalog_filter'] = catalog_filter
    else:
        cfg.pop('catalog_filter', None)
    _write_ai_upstreams_file_raw(cfg)

def _maybe_migrate_ai_settings_to_file() -> None:
    path = _ai_upstreams_file_path()
    existing = _read_ai_upstreams_file_raw()
    if existing:
        return
    migrated: Dict[str, Any] = {}
    if has_app_context():
        routing_patch: Dict[str, Any] = {}
        stream_override = _parse_bool_setting(_read_app_setting(APP_SETTING_AI_DEFAULT_STREAM))
        if stream_override is not None:
            routing_patch['stream'] = bool(stream_override)
        strategy_override = _normalize_upstream_strategy(_read_app_setting(APP_SETTING_AI_UPSTREAM_STRATEGY))
        if strategy_override:
            routing_patch['strategy'] = strategy_override
        model_priority_override = _parse_bool_setting(_read_app_setting(APP_SETTING_AI_MODEL_PRIORITY))
        if model_priority_override is not None:
            routing_patch['model_priority'] = bool(model_priority_override)
        upstreams_raw = _read_app_setting(APP_SETTING_AI_UPSTREAMS)
        if upstreams_raw is not None and str(upstreams_raw).strip():
            try:
                parsed = json.loads(str(upstreams_raw))
                if isinstance(parsed, list):
                    migrated['upstreams'] = parsed
            except Exception:
                pass
        else:
            url_override = _read_app_setting(APP_SETTING_AI_DEFAULT_URL)
            key_override = _read_app_setting(APP_SETTING_AI_DEFAULT_KEY)
            model_override = _read_app_setting(APP_SETTING_AI_DEFAULT_MODEL)
            url_value = str(url_override or '').strip()
            key_value = str(key_override or '')
            model_value = str(model_override or '').strip()
            if url_value:
                try:
                    url_value = validate_custom_ai_url(url_value).rstrip('/')
                except ValueError:
                    url_value = ''
            if url_value:
                rec: Dict[str, Any] = {'name': 'default', 'url': url_value, 'key': key_value}
                if model_value:
                    rec['preferred_model'] = model_value
                migrated['upstreams'] = [rec]
        disabled_raw = _read_app_setting(APP_SETTING_AI_DISABLED_UPSTREAMS)
        if disabled_raw is not None and str(disabled_raw).strip():
            try:
                parsed = json.loads(str(disabled_raw))
                if isinstance(parsed, list):
                    migrated['disabled_upstreams'] = parsed
            except Exception:
                pass
        if routing_patch:
            migrated['routing'] = _normalize_routing_from_legacy_defaults(routing_patch)
        if migrated:
            _write_ai_upstreams_file_raw(migrated)
            _delete_app_setting(APP_SETTING_AI_DEFAULT_URL)
            _delete_app_setting(APP_SETTING_AI_DEFAULT_MODEL)
            _delete_app_setting(APP_SETTING_AI_DEFAULT_STREAM)
            _delete_app_setting(APP_SETTING_AI_DEFAULT_KEY)
            _delete_app_setting(APP_SETTING_AI_UPSTREAM_STRATEGY)
            _delete_app_setting(APP_SETTING_AI_MODEL_PRIORITY)
            _delete_app_setting(APP_SETTING_AI_DISABLED_UPSTREAMS)
            _delete_app_setting(APP_SETTING_AI_UPSTREAMS)
            return

def _normalize_upstream_strategy(raw: Any) -> Optional[str]:
    if raw is None:
        return None
    value = str(raw).strip().lower()
    return value if value in AI_UPSTREAM_STRATEGY_OPTIONS else None

def _normalize_routing_strategy(raw: Any) -> Optional[str]:
    if raw is None:
        return None
    value = str(raw).strip().lower()
    if not value or value in ('inherit', 'default', 'auto_default'):
        return None
    if value == 'auto':
        return 'ucb'
    if value in AI_UPSTREAM_STRATEGY_OPTIONS:
        return value
    return value if value in AI_ROUTING_STRATEGY_OPTIONS else None

def _normalize_routing_policy(raw: Any) -> Optional[str]:
    if raw is None:
        return None
    value = str(raw).strip().lower()
    if not value or value in ('inherit', 'default', 'auto_default'):
        return None
    return value if value in AI_ROUTING_POLICY_OPTIONS else None

def _effective_ai_routing_strategy() -> str:
    routing, overrides = _read_ai_defaults_from_file()
    if overrides.get('strategy'):
        normalized = _normalize_routing_strategy(routing.get('strategy'))
        if normalized:
            return str(normalized)
    return 'ucb'

def _effective_ai_routing_policy() -> str:
    return 'auto' if _effective_ai_routing_strategy() == 'ucb' else 'heuristic'

def _effective_ai_exploration_rate() -> float:
    defaults, overrides = _read_ai_defaults_from_file()
    value = None
    if overrides.get('exploration_rate'):
        parsed = _parse_optional_float(defaults.get('exploration_rate'))
        if parsed is not None:
            value = float(parsed)
    if value is None:
        value = float(DEFAULT_AI_EXPLORATION_RATE)
    return max(0.0, min(0.5, float(value)))

def _effective_ai_exploration_min_calls() -> int:
    defaults, overrides = _read_ai_defaults_from_file()
    if overrides.get('exploration_min_calls'):
        parsed = _parse_non_negative_int(defaults.get('exploration_min_calls'))
        if parsed is not None:
            return max(0, int(parsed))
    return int(DEFAULT_AI_EXPLORATION_MIN_CALLS)

def _effective_ai_pool_connect_timeout_secs() -> int:
    routing, overrides = _read_ai_routing_from_file()
    if overrides.get('connect_timeout_secs'):
        parsed = _parse_optional_int(routing.get('connect_timeout_secs'))
        if parsed is not None and int(parsed) > 0:
            return max(1, int(parsed))
    return int(DEFAULT_AI_POOL_CONNECT_TIMEOUT_SECS)

def _effective_ai_pool_upstream_timeout_secs() -> int:
    routing, overrides = _read_ai_routing_from_file()
    if overrides.get('upstream_timeout_secs'):
        parsed = _parse_optional_int(routing.get('upstream_timeout_secs'))
        if parsed is not None and int(parsed) > 0:
            return max(1, int(parsed))
    return int(DEFAULT_AI_POOL_UPSTREAM_TIMEOUT_SECS)

def _default_pool_requests_timeout_arg(*, multi_upstream: bool) -> Any:
    """
    For default routing mode, prefer a smaller per-upstream timeout when multiple upstreams
    are available, so failover stays responsive.
    """
    if not multi_upstream:
        return int(AI_TIMEOUT_SECS)
    connect_timeout = max(1, int(_effective_ai_pool_connect_timeout_secs()))
    read_timeout = max(1, int(_effective_ai_pool_upstream_timeout_secs()))
    cap = max(1, int(AI_TIMEOUT_SECS))
    return (min(connect_timeout, cap), min(read_timeout, cap))

def _effective_ai_model_priority_enabled() -> bool:
    defaults, _ = _read_ai_defaults_from_file()
    raw = defaults.get('model_priority')
    override = raw if isinstance(raw, bool) else _parse_bool_setting(str(raw)) if raw is not None else None
    return True if override is None else bool(override)

def _read_json_list_setting(key: str) -> List[str]:
    raw = _read_app_setting(key)
    if raw is None:
        return []
    try:
        data = json.loads(raw)
    except Exception:
        return []
    if not isinstance(data, list):
        return []
    out: List[str] = []
    seen: set[str] = set()
    for item in data:
        if not isinstance(item, str):
            continue
        name = item.strip()
        if not name:
            continue
        low = name.lower()
        if low in seen:
            continue
        seen.add(low)
        out.append(name)
    return out

def _disabled_upstream_names() -> List[str]:
    cfg = _read_ai_upstreams_file_raw()
    raw = cfg.get('disabled_upstreams')
    data = raw if isinstance(raw, list) else []
    out: List[str] = []
    seen: set[str] = set()
    for item in data:
        if not isinstance(item, str):
            continue
        name = item.strip()
        if not name:
            continue
        low = name.lower()
        if low in seen:
            continue
        seen.add(low)
        out.append(name)
    return out

def _set_disabled_upstream_names(names: List[str]) -> List[str]:
    normalized: List[str] = []
    seen: set[str] = set()
    for item in names or []:
        if not isinstance(item, str):
            continue
        name = item.strip()
        if not name:
            continue
        low = name.lower()
        if low in seen:
            continue
        seen.add(low)
        normalized.append(name)
    cfg = _read_ai_upstreams_file_raw()
    if not normalized:
        cfg.pop('disabled_upstreams', None)
        _write_ai_upstreams_file_raw(cfg)
        return []
    cfg['disabled_upstreams'] = sorted(normalized)
    _write_ai_upstreams_file_raw(cfg)
    return sorted(normalized)

def _disabled_upstream_set() -> set[str]:
    return {str(name).strip().lower() for name in _disabled_upstream_names() if isinstance(name, str) and str(name).strip()}

def _normalize_upstream_name(raw: Any) -> Optional[str]:
    if raw is None:
        return None
    name = str(raw).strip()
    if not name:
        return None
    if len(name) > 80:
        return None
    if not re.match('^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$', name):
        return None
    return name

def _normalize_upstream_mode(raw: Any) -> str:
    value = str(raw or '').strip().lower()
    if value in ('chat_only', 'responses_only', 'auto'):
        return value
    return 'auto'

def _parse_optional_int(raw: Any) -> Optional[int]:
    if raw is None:
        return None
    try:
        value = int(raw)
    except Exception:
        return None
    return value if value > 0 else None

def _hard_error_retry_after_override_seconds(status: Optional[int], msg: Optional[str], snippet: Optional[str]) -> Optional[int]:
    """
    For obvious deterministic gateway failures, apply a longer retry-after to reduce repeated probing.
    This is only used in default-mode failover behavior.
    """
    code = int(status) if status is not None else None
    low = (str(msg or '') + '\n' + str(snippet or '')).strip().lower()
    if not low:
        return None
    if code in (500, 501) and 'not implemented' in low:
        return int(AI_UPSTREAM_NOT_IMPLEMENTED_COOLDOWN_SECS)
    if code and code >= 500 and ('<!doctype html' in low or '<html' in low or 'text/html' in low):
        return int(AI_UPSTREAM_HARD_ERROR_COOLDOWN_SECS)
    return None

def _is_distributor_unavailable_message(msg: Optional[str], snippet: Optional[str]) -> bool:
    low = (str(msg or '') + '\n' + str(snippet or '')).strip().lower()
    if not low:
        return False
    if 'distributor' in low:
        return True
    if '无可用渠道' in low:
        return True
    return False

def _parse_optional_float(raw: Any) -> Optional[float]:
    if raw is None:
        return None
    try:
        value = float(raw)
    except Exception:
        return None
    if not math.isfinite(value):
        return None
    return value

def _parse_non_negative_int(raw: Any) -> Optional[int]:
    if raw is None:
        return None
    try:
        value = int(raw)
    except Exception:
        return None
    return value if value >= 0 else None

def _normalize_preflight_models(raw: Any) -> List[str]:
    if raw is None:
        return []
    items: List[str] = []
    if isinstance(raw, (list, tuple, set)):
        items = [str(v).strip() for v in raw if isinstance(v, (str, int, float)) and str(v).strip()]
    elif isinstance(raw, str):
        items = [seg.strip() for seg in re.split('[\\n,]', raw) if seg.strip()]
    else:
        return []
    seen: set[str] = set()
    out: List[str] = []
    for item in items:
        key = item.lower()
        if key in seen:
            continue
        seen.add(key)
        out.append(item)
    return out

def _read_json_list_setting_raw(key: str) -> List[Any]:
    raw = _read_app_setting(key)
    if raw is None:
        return []
    try:
        data = json.loads(raw)
    except Exception:
        return []
    return data if isinstance(data, list) else []

def _read_ai_upstream_records() -> List[Dict[str, Any]]:
    cfg = _read_ai_upstreams_file_raw()
    raw = cfg.get('upstreams')
    raw_items = raw if isinstance(raw, list) else []
    out: List[Dict[str, Any]] = []
    seen: set[str] = set()
    for item in raw_items:
        if not isinstance(item, dict):
            continue
        name = _normalize_upstream_name(item.get('name'))
        if not name:
            continue
        low = name.lower()
        if low in seen:
            continue
        url_raw = str(item.get('url') or '').strip()
        if not url_raw:
            continue
        try:
            url_norm = validate_custom_ai_url(url_raw).rstrip('/')
        except ValueError:
            continue
        record: Dict[str, Any] = {'name': name, 'url': url_norm, 'key': str(item.get('key') or ''), 'priority': _parse_optional_int(item.get('priority')), 'stream': item.get('stream'), 'rate_limit_window_secs': _parse_optional_int(item.get('rate_limit_window_secs')), 'rate_limit_max_requests': _parse_optional_int(item.get('rate_limit_max_requests')), 'preferred_model': str(item.get('preferred_model') or '').strip() or None, 'model_fallbacks_raw': str(item.get('model_fallbacks_raw') or '').strip() or None, 'mode': _normalize_upstream_mode(item.get('mode'))}
        seen.add(low)
        out.append(record)
    return out

def _write_ai_upstream_records(records: List[Dict[str, Any]]) -> None:
    normalized: List[Dict[str, Any]] = []
    seen: set[str] = set()
    for item in records or []:
        if not isinstance(item, dict):
            continue
        name = _normalize_upstream_name(item.get('name'))
        if not name:
            continue
        low = name.lower()
        if low in seen:
            continue
        url_raw = str(item.get('url') or '').strip()
        if not url_raw:
            continue
        try:
            url_norm = validate_custom_ai_url(url_raw).rstrip('/')
        except ValueError:
            continue
        rec: Dict[str, Any] = {'name': name, 'url': url_norm, 'key': str(item.get('key') or ''), 'mode': _normalize_upstream_mode(item.get('mode'))}
        priority = _parse_optional_int(item.get('priority'))
        if priority is not None:
            rec['priority'] = priority
        if item.get('stream') is not None:
            rec['stream'] = bool(item.get('stream'))
        rlw = _parse_optional_int(item.get('rate_limit_window_secs'))
        rlm = _parse_optional_int(item.get('rate_limit_max_requests'))
        if rlw is not None:
            rec['rate_limit_window_secs'] = rlw
        if rlm is not None:
            rec['rate_limit_max_requests'] = rlm
        preferred = str(item.get('preferred_model') or '').strip()
        if preferred:
            rec['preferred_model'] = preferred
        fallbacks = str(item.get('model_fallbacks_raw') or '').strip()
        if fallbacks:
            rec['model_fallbacks_raw'] = fallbacks
        normalized.append(rec)
        seen.add(low)
    cfg = _read_ai_upstreams_file_raw()
    if not normalized:
        cfg.pop('upstreams', None)
        _write_ai_upstreams_file_raw(cfg)
        return
    cfg['upstreams'] = normalized
    _write_ai_upstreams_file_raw(cfg)

def _build_effective_ai_upstreams() -> Tuple[AIUpstream, ...]:
    stored_records = _read_ai_upstream_records()
    upstreams: List[AIUpstream] = []
    for rec in stored_records:
        upstreams.append(AIUpstream(name=str(rec.get('name') or '').strip(), url=str(rec.get('url') or '').strip().rstrip('/'), key=str(rec.get('key') or ''), priority=int(rec.get('priority') or 0), stream=rec.get('stream') if isinstance(rec.get('stream'), bool) else None, rate_limit_window_secs=_parse_optional_int(rec.get('rate_limit_window_secs')), rate_limit_max_requests=_parse_optional_int(rec.get('rate_limit_max_requests')), preferred_model=str(rec.get('preferred_model') or '').strip() or None, model_fallbacks_raw=str(rec.get('model_fallbacks_raw') or '').strip() or None, mode=_normalize_upstream_mode(rec.get('mode'))))
    return tuple(upstreams)
AI_UPSTREAM_DYNAMIC_LOADED = False
AI_UPSTREAM_STATE_FILE_STATE: Dict[str, Optional[float]] = {'mtime': None}
AI_UPSTREAM_STATE_LOCK = threading.Lock()
UPSTREAM_LAST_SUCCESS: Dict[str, Dict[str, Any]] = {}
AI_UPSTREAM_SUCCESS_RETENTION_SECS = 30 * 24 * 3600

def _ai_upstreams_state_lock_file_path() -> Path:
    state_path = _ai_upstreams_state_file_path()
    return state_path.parent / f'{state_path.name}.lock'

@contextmanager
def _best_effort_interprocess_lock(path: Path, *, timeout_secs: float=2.0):
    """
    Best-effort inter-process file lock.
    - Prevents state lost-updates when running multiple workers/processes.
    - If locking fails/times out, it degrades gracefully (state is best-effort).
    """
    lock_file = None
    acquired = False
    deadline = time.time() + max(0.0, float(timeout_secs or 0.0))
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        lock_file = open(path, 'a+b')
        if os.name == 'nt':
            import msvcrt
            while True:
                try:
                    lock_file.seek(0)
                    msvcrt.locking(lock_file.fileno(), msvcrt.LK_NBLCK, 1)
                    acquired = True
                    break
                except OSError:
                    if time.time() >= deadline:
                        break
                    time.sleep(0.05)
        else:
            import fcntl
            while True:
                try:
                    fcntl.flock(lock_file.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
                    acquired = True
                    break
                except OSError:
                    if time.time() >= deadline:
                        break
                    time.sleep(0.05)
    except Exception:
        acquired = False
    try:
        yield
    finally:
        if lock_file is not None:
            try:
                if acquired:
                    if os.name == 'nt':
                        import msvcrt
                        lock_file.seek(0)
                        msvcrt.locking(lock_file.fileno(), msvcrt.LK_UNLCK, 1)
                    else:
                        import fcntl
                        fcntl.flock(lock_file.fileno(), fcntl.LOCK_UN)
            except Exception:
                pass
            try:
                lock_file.close()
            except Exception:
                pass

def _ai_upstreams_state_file_path() -> Path:
    return _ai_configuration_directory() / 'ai_upstreams_state.json'

def _read_ai_upstreams_state_raw() -> Dict[str, Any]:
    path = _ai_upstreams_state_file_path()
    try:
        if not path.is_file():
            return {}
        raw = path.read_text(encoding='utf-8')
        if not raw.strip():
            return {}
        data = json.loads(raw)
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}

def _write_ai_upstreams_state_raw(data: Dict[str, Any]) -> None:
    path = _ai_upstreams_state_file_path()
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_suffix(path.suffix + '.tmp')
        tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding='utf-8')
        tmp.replace(path)
    except Exception:
        return

def _prune_ai_upstreams_state_health(health: Dict[str, Any], *, now_epoch: Optional[float]=None) -> Dict[str, Any]:
    now = float(now_epoch if now_epoch is not None else time.time())
    out: Dict[str, Any] = {}
    for name, rec in (health or {}).items():
        if not isinstance(name, str) or not name.strip():
            continue
        if not isinstance(rec, dict):
            continue
        cd = _parse_optional_float(rec.get('cooldown_until_epoch'))
        quarantine = _parse_optional_float(rec.get('quarantine_until_epoch'))
        failures = _parse_optional_int(rec.get('consecutive_failures'))
        disabled = rec.get('disabled')
        success_epoch = _parse_optional_float(rec.get('last_success_epoch'))
        has_disabled = isinstance(disabled, bool) and disabled
        has_failures = bool(failures and failures > 0)
        has_cooldown = bool(cd and cd > now)
        has_quarantine = bool(quarantine and quarantine > now)
        has_recent_success = bool(success_epoch and now - float(success_epoch) <= float(AI_UPSTREAM_SUCCESS_RETENTION_SECS))
        if not (has_disabled or has_failures or has_cooldown or has_quarantine or has_recent_success):
            continue
        out[name.strip()] = {'cooldown_until_epoch': float(cd or 0.0), 'quarantine_until_epoch': float(quarantine or 0.0), 'consecutive_failures': int(failures or 0), 'disabled': bool(disabled) if isinstance(disabled, bool) else False, 'last_status': _parse_optional_int(rec.get('last_status')), 'last_error': str(rec.get('last_error') or '')[:200], 'last_success_epoch': success_epoch, 'last_success_model': str(rec.get('last_success_model') or '')[:128] if rec.get('last_success_model') else None, 'updated_at': str(rec.get('updated_at') or '')[:64]}
    return out

def _prune_ai_upstreams_state_models(models: Dict[str, Any], *, now_epoch: Optional[float]=None) -> Dict[str, Any]:
    now = float(now_epoch if now_epoch is not None else time.time())
    out: Dict[str, Any] = {}
    for upstream_name, entries in (models or {}).items():
        if not isinstance(upstream_name, str) or not upstream_name.strip():
            continue
        if not isinstance(entries, dict):
            continue
        cleaned: Dict[str, float] = {}
        for model_key, until in entries.items():
            if not isinstance(model_key, str) or not model_key.strip():
                continue
            until_val = _parse_optional_float(until)
            if until_val is None:
                continue
            if float(until_val) <= now:
                continue
            cleaned[model_key.strip().lower()] = float(until_val)
        if cleaned:
            out[upstream_name.strip()] = cleaned
    return out

def _prune_ai_upstreams_state_capabilities(capabilities: Dict[str, Any], *, now_epoch: Optional[float]=None) -> Dict[str, Any]:
    now = float(now_epoch if now_epoch is not None else time.time())
    out: Dict[str, Any] = {}
    for upstream_name, rec in (capabilities or {}).items():
        if not isinstance(upstream_name, str) or not upstream_name.strip():
            continue
        if not isinstance(rec, dict):
            continue
        until_responses = _parse_optional_float(rec.get('no_responses_until_epoch'))
        until_chat = _parse_optional_float(rec.get('no_chat_until_epoch'))
        if (until_responses is None or float(until_responses) <= now) and (until_chat is None or float(until_chat) <= now):
            continue
        cleaned: Dict[str, Any] = {}
        if until_responses is not None and float(until_responses) > now:
            cleaned['no_responses_until_epoch'] = float(until_responses)
        if until_chat is not None and float(until_chat) > now:
            cleaned['no_chat_until_epoch'] = float(until_chat)
        if cleaned:
            out[upstream_name.strip()] = cleaned
    return out

def _prune_ai_upstreams_state_pool_cursors(cursors: Dict[str, Any]) -> Dict[str, Any]:
    out: Dict[str, Any] = {}
    if not isinstance(cursors, dict):
        return out
    rr_cursor = _parse_optional_int(cursors.get('rr_cursor'))
    if rr_cursor is not None:
        out['rr_cursor'] = max(0, int(rr_cursor))
    raw_by_prio = cursors.get('rr_cursor_by_priority')
    if isinstance(raw_by_prio, dict) and raw_by_prio:
        cleaned: Dict[str, int] = {}
        for prio_raw, cursor_raw in raw_by_prio.items():
            try:
                prio = int(prio_raw)
                cursor = int(cursor_raw)
            except Exception:
                continue
            cleaned[str(prio)] = max(0, int(cursor))
        if cleaned:
            out['rr_cursor_by_priority'] = cleaned
    return out

def _apply_ai_upstreams_state_to_pool_cursors(raw: Dict[str, Any]) -> None:
    if not isinstance(raw, dict):
        return
    cursors = raw.get('pool_cursors')
    if not isinstance(cursors, dict) or not cursors:
        return
    try:
        rr_cursor = _parse_optional_int(cursors.get('rr_cursor'))
        if rr_cursor is not None:
            AI_UPSTREAM_POOL.rr_cursor = max(0, int(rr_cursor))
    except Exception:
        pass
    try:
        raw_by_prio = cursors.get('rr_cursor_by_priority')
        if isinstance(raw_by_prio, dict):
            cleaned: Dict[int, int] = {}
            for prio_raw, cursor_raw in raw_by_prio.items():
                try:
                    prio = int(prio_raw)
                    cursor = int(cursor_raw)
                except Exception:
                    continue
                cleaned[int(prio)] = max(0, int(cursor))
            AI_UPSTREAM_POOL.rr_cursor_by_priority = cleaned
    except Exception:
        pass

def _persist_ai_upstream_pool_cursors() -> None:
    if not getattr(AI_UPSTREAM_POOL, 'upstreams', None):
        return
    with AI_UPSTREAM_STATE_LOCK:
        with _best_effort_interprocess_lock(_ai_upstreams_state_lock_file_path()):
            cfg = _read_ai_upstreams_state_raw()
            pool_cursors = cfg.get('pool_cursors')
            if not isinstance(pool_cursors, dict):
                pool_cursors = {}
            try:
                pool_cursors['rr_cursor'] = int(getattr(AI_UPSTREAM_POOL, 'rr_cursor', 0) or 0)
            except Exception:
                pass
            try:
                by_prio = getattr(AI_UPSTREAM_POOL, 'rr_cursor_by_priority', None)
                if isinstance(by_prio, dict):
                    pool_cursors['rr_cursor_by_priority'] = {str(int(k)): int(v) for k, v in by_prio.items()}
            except Exception:
                pass
            pool_cursors = _prune_ai_upstreams_state_pool_cursors(pool_cursors)
            if pool_cursors:
                cfg['pool_cursors'] = pool_cursors
            else:
                cfg.pop('pool_cursors', None)
            cfg['version'] = int(cfg.get('version') or 1) if isinstance(cfg.get('version'), int) else 1
            cfg['updated_at'] = utcnow().isoformat()
            _write_ai_upstreams_state_raw(cfg)
            try:
                path = _ai_upstreams_state_file_path()
                AI_UPSTREAM_STATE_FILE_STATE['mtime'] = path.stat().st_mtime if path.exists() else None
            except Exception:
                pass

def _apply_ai_upstreams_state_to_capabilities(*, now_epoch: Optional[float]=None) -> None:
    raw = _read_ai_upstreams_state_raw()
    caps_raw = raw.get('capabilities')
    if not isinstance(caps_raw, dict):
        caps_raw = {}
    now = float(now_epoch if now_epoch is not None else time.time())
    cleaned = _prune_ai_upstreams_state_capabilities(caps_raw, now_epoch=now)
    by_responses: Dict[str, float] = {}
    by_chat: Dict[str, float] = {}
    for upstream_name, rec in cleaned.items():
        if not isinstance(rec, dict):
            continue
        until_responses = _parse_optional_float(rec.get('no_responses_until_epoch'))
        if until_responses is not None and float(until_responses) > now:
            by_responses[upstream_name.strip().lower()] = float(until_responses)
        until_chat = _parse_optional_float(rec.get('no_chat_until_epoch'))
        if until_chat is not None and float(until_chat) > now:
            by_chat[upstream_name.strip().lower()] = float(until_chat)
    with UPSTREAM_ENDPOINT_CAP_LOCK:
        UPSTREAM_NO_RESPONSES_UNTIL.clear()
        UPSTREAM_NO_CHAT_UNTIL.clear()
        UPSTREAM_NO_RESPONSES_UNTIL.update(by_responses)
        UPSTREAM_NO_CHAT_UNTIL.clear()
        UPSTREAM_NO_CHAT_UNTIL.update(by_chat)

def _mark_upstream_responses_unsupported(upstream_name: str, *, ttl_secs: Optional[int]=None) -> None:
    name = _normalize_upstream_name(upstream_name) or str(upstream_name or '').strip()
    if not name:
        return
    ttl = int(ttl_secs) if ttl_secs is not None else int(AI_UPSTREAM_RESPONSES_UNSUPPORTED_TTL_SECS)
    ttl = max(60, ttl)
    now_epoch = time.time()
    until_epoch = now_epoch + ttl
    key = name.strip().lower()
    with UPSTREAM_ENDPOINT_CAP_LOCK:
        prev = UPSTREAM_NO_RESPONSES_UNTIL.get(key)
        if prev is not None and float(prev) >= float(until_epoch) - 5.0:
            return
        UPSTREAM_NO_RESPONSES_UNTIL[key] = float(until_epoch)
    with AI_UPSTREAM_STATE_LOCK:
        with _best_effort_interprocess_lock(_ai_upstreams_state_lock_file_path()):
            cfg = _read_ai_upstreams_state_raw()
            caps = cfg.get('capabilities')
            if not isinstance(caps, dict):
                caps = {}
            rec = caps.get(name)
            if not isinstance(rec, dict):
                rec = {}
            rec['no_responses_until_epoch'] = float(until_epoch)
            caps[name] = rec
            caps = _prune_ai_upstreams_state_capabilities(caps, now_epoch=now_epoch)
            if caps:
                cfg['capabilities'] = caps
            else:
                cfg.pop('capabilities', None)
            cfg['version'] = int(cfg.get('version') or 1) if isinstance(cfg.get('version'), int) else 1
            cfg['updated_at'] = utcnow().isoformat()
            _write_ai_upstreams_state_raw(cfg)
            try:
                path = _ai_upstreams_state_file_path()
                AI_UPSTREAM_STATE_FILE_STATE['mtime'] = path.stat().st_mtime if path.exists() else None
            except Exception:
                pass

def _is_upstream_responses_unsupported(upstream_name: str) -> bool:
    key = str(upstream_name or '').strip().lower()
    if not key:
        return False
    now_epoch = time.time()
    with UPSTREAM_ENDPOINT_CAP_LOCK:
        until = UPSTREAM_NO_RESPONSES_UNTIL.get(key)
        if until is None:
            return False
        if float(until) > now_epoch:
            return True
        UPSTREAM_NO_RESPONSES_UNTIL.pop(key, None)
    return False

def _mark_upstream_chat_unsupported(upstream_name: str, *, ttl_secs: Optional[int]=None) -> None:
    name = _normalize_upstream_name(upstream_name) or str(upstream_name or '').strip()
    if not name:
        return
    ttl = int(ttl_secs) if ttl_secs is not None else int(AI_UPSTREAM_CHAT_UNSUPPORTED_TTL_SECS)
    ttl = max(60, ttl)
    now_epoch = time.time()
    until_epoch = now_epoch + ttl
    key = name.strip().lower()
    with UPSTREAM_ENDPOINT_CAP_LOCK:
        prev = UPSTREAM_NO_CHAT_UNTIL.get(key)
        if prev is not None and float(prev) >= float(until_epoch) - 5.0:
            return
        UPSTREAM_NO_CHAT_UNTIL[key] = float(until_epoch)
    with AI_UPSTREAM_STATE_LOCK:
        with _best_effort_interprocess_lock(_ai_upstreams_state_lock_file_path()):
            cfg = _read_ai_upstreams_state_raw()
            caps = cfg.get('capabilities')
            if not isinstance(caps, dict):
                caps = {}
            rec = caps.get(name)
            if not isinstance(rec, dict):
                rec = {}
            rec['no_chat_until_epoch'] = float(until_epoch)
            caps[name] = rec
            caps = _prune_ai_upstreams_state_capabilities(caps, now_epoch=now_epoch)
            if caps:
                cfg['capabilities'] = caps
            else:
                cfg.pop('capabilities', None)
            cfg['version'] = int(cfg.get('version') or 1) if isinstance(cfg.get('version'), int) else 1
            cfg['updated_at'] = utcnow().isoformat()
            _write_ai_upstreams_state_raw(cfg)
            try:
                path = _ai_upstreams_state_file_path()
                AI_UPSTREAM_STATE_FILE_STATE['mtime'] = path.stat().st_mtime if path.exists() else None
            except Exception:
                pass

def _is_upstream_chat_unsupported(upstream_name: str) -> bool:
    key = str(upstream_name or '').strip().lower()
    if not key:
        return False
    now_epoch = time.time()
    with UPSTREAM_ENDPOINT_CAP_LOCK:
        until = UPSTREAM_NO_CHAT_UNTIL.get(key)
        if until is None:
            return False
        if float(until) > now_epoch:
            return True
        UPSTREAM_NO_CHAT_UNTIL.pop(key, None)
    return False

def _clear_upstream_responses_unsupported(upstream_name: str) -> None:
    """
    Clear the persisted "responses unsupported" capability signal for an upstream.

    Used by qualification probes: if /responses succeeds, we should stop forcing /chat.
    """
    name = _normalize_upstream_name(upstream_name) or str(upstream_name or '').strip()
    if not name:
        return
    low = name.strip().lower()
    with UPSTREAM_ENDPOINT_CAP_LOCK:
        UPSTREAM_NO_RESPONSES_UNTIL.pop(low, None)
    with AI_UPSTREAM_STATE_LOCK:
        with _best_effort_interprocess_lock(_ai_upstreams_state_lock_file_path()):
            cfg = _read_ai_upstreams_state_raw()
            caps = cfg.get('capabilities')
            if not isinstance(caps, dict) or not caps:
                return
            removed_any = False
            for key in list(caps.keys()):
                if str(key).strip().lower() != low:
                    continue
                rec = caps.get(key)
                if not isinstance(rec, dict):
                    continue
                if 'no_responses_until_epoch' in rec:
                    rec.pop('no_responses_until_epoch', None)
                    removed_any = True
                if not rec:
                    caps.pop(key, None)
                else:
                    caps[key] = rec
            if not removed_any:
                return
            caps = _prune_ai_upstreams_state_capabilities(caps)
            if caps:
                cfg['capabilities'] = caps
            else:
                cfg.pop('capabilities', None)
            cfg['version'] = int(cfg.get('version') or 1) if isinstance(cfg.get('version'), int) else 1
            cfg['updated_at'] = utcnow().isoformat()
            _write_ai_upstreams_state_raw(cfg)
            try:
                path = _ai_upstreams_state_file_path()
                AI_UPSTREAM_STATE_FILE_STATE['mtime'] = path.stat().st_mtime if path.exists() else None
            except Exception:
                pass

def _clear_upstream_chat_unsupported(upstream_name: str) -> None:
    """
    Clear the persisted "chat unsupported" capability signal for an upstream.

    Used by qualification probes: if /chat/completions succeeds, we should stop forcing /responses.
    """
    name = _normalize_upstream_name(upstream_name) or str(upstream_name or '').strip()
    if not name:
        return
    low = name.strip().lower()
    with UPSTREAM_ENDPOINT_CAP_LOCK:
        UPSTREAM_NO_CHAT_UNTIL.pop(low, None)
    with AI_UPSTREAM_STATE_LOCK:
        with _best_effort_interprocess_lock(_ai_upstreams_state_lock_file_path()):
            cfg = _read_ai_upstreams_state_raw()
            caps = cfg.get('capabilities')
            if not isinstance(caps, dict) or not caps:
                return
            removed_any = False
            for key in list(caps.keys()):
                if str(key).strip().lower() != low:
                    continue
                rec = caps.get(key)
                if not isinstance(rec, dict):
                    continue
                if 'no_chat_until_epoch' in rec:
                    rec.pop('no_chat_until_epoch', None)
                    removed_any = True
                if not rec:
                    caps.pop(key, None)
                else:
                    caps[key] = rec
            if not removed_any:
                return
            caps = _prune_ai_upstreams_state_capabilities(caps)
            if caps:
                cfg['capabilities'] = caps
            else:
                cfg.pop('capabilities', None)
            cfg['version'] = int(cfg.get('version') or 1) if isinstance(cfg.get('version'), int) else 1
            cfg['updated_at'] = utcnow().isoformat()
            _write_ai_upstreams_state_raw(cfg)
            try:
                path = _ai_upstreams_state_file_path()
                AI_UPSTREAM_STATE_FILE_STATE['mtime'] = path.stat().st_mtime if path.exists() else None
            except Exception:
                pass

def _apply_ai_upstreams_state_to_pool(*, now_epoch: Optional[float]=None) -> None:
    """
    Apply persisted runtime state (cooldowns / failure counters) to the in-memory upstream pool.
    This should be called under AI_UPSTREAM_LOCK.
    """
    if not getattr(AI_UPSTREAM_POOL, 'upstreams', None):
        return
    try:
        UPSTREAM_LAST_SUCCESS.clear()
    except Exception:
        pass
    raw = _read_ai_upstreams_state_raw()
    try:
        _apply_ai_upstreams_state_to_pool_cursors(raw)
    except Exception:
        pass
    health_raw = raw.get('health')
    if not isinstance(health_raw, dict) or not health_raw:
        return
    now = float(now_epoch if now_epoch is not None else time.time())
    for up in list(getattr(AI_UPSTREAM_POOL, 'upstreams', None) or []):
        if not up or not getattr(up, 'name', None):
            continue
        rec = health_raw.get(up.name) or health_raw.get(str(up.name).strip().lower())
        if not isinstance(rec, dict):
            continue
        h = (getattr(AI_UPSTREAM_POOL, 'health', None) or {}).get(up.name)
        if not h:
            continue
        cd = _parse_optional_float(rec.get('cooldown_until_epoch'))
        if cd is not None and float(cd or 0.0) > now:
            h.cooldown_until_epoch = float(cd)
        quarantine = _parse_optional_float(rec.get('quarantine_until_epoch'))
        if quarantine is not None and float(quarantine or 0.0) > now:
            try:
                h.quarantine_until_epoch = float(quarantine)
            except Exception:
                pass
        failures = _parse_optional_int(rec.get('consecutive_failures'))
        if failures is not None and int(failures) > int(getattr(h, 'consecutive_failures', 0) or 0):
            h.consecutive_failures = int(failures)
        status = _parse_optional_int(rec.get('last_status'))
        if status is not None:
            h.last_status = status
        if 'last_error' in rec:
            h.last_error = str(rec.get('last_error') or '')[:200]
        success_epoch = _parse_optional_float(rec.get('last_success_epoch'))
        if success_epoch is not None:
            h.last_success_epoch = float(success_epoch)
        try:
            model = str(rec.get('last_success_model') or '').strip()
            if model and success_epoch is not None and (now - float(success_epoch) <= float(AI_UPSTREAM_SUCCESS_RETENTION_SECS)):
                UPSTREAM_LAST_SUCCESS[str(up.name).strip().lower()] = {'model': model, 'epoch': float(success_epoch)}
        except Exception:
            pass

def _get_upstream_last_success_model(upstream_name: str, *, now_epoch: Optional[float]=None) -> Optional[str]:
    key = str(upstream_name or '').strip().lower()
    if not key:
        return None
    now = float(now_epoch if now_epoch is not None else time.time())
    rec = UPSTREAM_LAST_SUCCESS.get(key)
    if not isinstance(rec, dict):
        return None
    try:
        epoch = float(rec.get('epoch') or 0.0)
    except Exception:
        epoch = 0.0
    if epoch <= 0:
        return None
    if now - epoch > float(AI_UPSTREAM_SUCCESS_RETENTION_SECS):
        try:
            UPSTREAM_LAST_SUCCESS.pop(key, None)
        except Exception:
            pass
        return None
    model = str(rec.get('model') or '').strip()
    return model or None

def _apply_ai_upstreams_state_to_models(*, now_epoch: Optional[float]=None) -> None:
    raw = _read_ai_upstreams_state_raw()
    models_raw = raw.get('models')
    if not isinstance(models_raw, dict) or not models_raw:
        return
    now = float(now_epoch if now_epoch is not None else time.time())
    with UPSTREAM_MODEL_LOCK:
        for upstream_name, entries in list(models_raw.items()):
            if not isinstance(upstream_name, str) or not upstream_name.strip():
                continue
            if not isinstance(entries, dict) or not entries:
                continue
            bucket = UPSTREAM_MODEL_UNAVAILABLE.setdefault(upstream_name, {})
            for model_key, until in list(entries.items()):
                if not isinstance(model_key, str) or not model_key.strip():
                    continue
                until_val = _parse_optional_float(until)
                if until_val is None or float(until_val) <= now:
                    continue
                key = model_key.strip().lower()
                prev = float(bucket.get(key) or 0.0)
                if float(until_val) > prev:
                    bucket[key] = float(until_val)

def _persist_ai_upstream_runtime_health(upstream_name: str, *, cooldown_until_epoch: Optional[float], quarantine_until_epoch: Optional[float]=None, consecutive_failures: Optional[int], last_status: Optional[int], last_error: Optional[str]) -> None:
    name = _normalize_upstream_name(upstream_name) or str(upstream_name or '').strip()
    if not name:
        return
    now_epoch = time.time()
    with AI_UPSTREAM_STATE_LOCK:
        with _best_effort_interprocess_lock(_ai_upstreams_state_lock_file_path()):
            cfg = _read_ai_upstreams_state_raw()
            health = cfg.get('health')
            if not isinstance(health, dict):
                health = {}
            rec = health.get(name)
            if not isinstance(rec, dict):
                rec = {}
            if cooldown_until_epoch is not None:
                rec['cooldown_until_epoch'] = float(cooldown_until_epoch)
            if quarantine_until_epoch is not None:
                rec['quarantine_until_epoch'] = float(quarantine_until_epoch)
            if consecutive_failures is not None:
                rec['consecutive_failures'] = int(consecutive_failures)
            if last_status is not None:
                rec['last_status'] = int(last_status)
            if last_error is not None:
                rec['last_error'] = str(last_error or '')[:200]
            rec['updated_at'] = utcnow().isoformat()
            health[name] = rec
            health = _prune_ai_upstreams_state_health(health, now_epoch=now_epoch)
            if health:
                cfg['health'] = health
            else:
                cfg.pop('health', None)
            cfg['version'] = int(cfg.get('version') or 1) if isinstance(cfg.get('version'), int) else 1
            cfg['updated_at'] = utcnow().isoformat()
            _write_ai_upstreams_state_raw(cfg)
            try:
                path = _ai_upstreams_state_file_path()
                AI_UPSTREAM_STATE_FILE_STATE['mtime'] = path.stat().st_mtime if path.exists() else None
            except Exception:
                pass

def _persist_ai_upstream_success(upstream_name: str, *, model: str) -> None:
    """
    Persist the last known-good model for an upstream.

    This is intentionally file-driven (data/ai_upstreams_state.json) so "auto" routing can
    remain stable across restarts without requiring any env/config tweaks.
    """
    name = _normalize_upstream_name(upstream_name) or str(upstream_name or '').strip()
    model_value = str(model or '').strip()
    if not name or not model_value:
        return
    now_epoch = time.time()
    with AI_UPSTREAM_STATE_LOCK:
        with _best_effort_interprocess_lock(_ai_upstreams_state_lock_file_path()):
            cfg = _read_ai_upstreams_state_raw()
            health = cfg.get('health')
            if not isinstance(health, dict):
                health = {}
            rec = health.get(name)
            if not isinstance(rec, dict):
                rec = {}
            rec['cooldown_until_epoch'] = 0.0
            rec['quarantine_until_epoch'] = 0.0
            rec['consecutive_failures'] = 0
            rec['last_status'] = 200
            rec['last_error'] = ''
            rec['last_success_epoch'] = float(now_epoch)
            rec['last_success_model'] = str(model_value)[:128]
            rec['updated_at'] = utcnow().isoformat()
            health[name] = rec
            health = _prune_ai_upstreams_state_health(health, now_epoch=now_epoch)
            if health:
                cfg['health'] = health
            else:
                cfg.pop('health', None)
            cfg['version'] = int(cfg.get('version') or 1) if isinstance(cfg.get('version'), int) else 1
            cfg['updated_at'] = utcnow().isoformat()
            _write_ai_upstreams_state_raw(cfg)
            try:
                path = _ai_upstreams_state_file_path()
                AI_UPSTREAM_STATE_FILE_STATE['mtime'] = path.stat().st_mtime if path.exists() else None
            except Exception:
                pass
    try:
        UPSTREAM_LAST_SUCCESS[name.strip().lower()] = {'model': model_value, 'epoch': float(now_epoch)}
    except Exception:
        pass

def _clear_ai_upstream_runtime_health(upstream_name: str) -> None:
    name = _normalize_upstream_name(upstream_name) or str(upstream_name or '').strip()
    if not name:
        return
    try:
        UPSTREAM_LAST_SUCCESS.pop(name.strip().lower(), None)
    except Exception:
        pass
    with AI_UPSTREAM_STATE_LOCK:
        with _best_effort_interprocess_lock(_ai_upstreams_state_lock_file_path()):
            cfg = _read_ai_upstreams_state_raw()
            health = cfg.get('health')
            if not isinstance(health, dict) or not health:
                return
            if name in health:
                health.pop(name, None)
            low = name.lower()
            for key in list(health.keys()):
                if str(key).strip().lower() == low:
                    health.pop(key, None)
            health = _prune_ai_upstreams_state_health(health)
            if health:
                cfg['health'] = health
            else:
                cfg.pop('health', None)
            cfg['version'] = int(cfg.get('version') or 1) if isinstance(cfg.get('version'), int) else 1
            cfg['updated_at'] = utcnow().isoformat()
            _write_ai_upstreams_state_raw(cfg)
            try:
                path = _ai_upstreams_state_file_path()
                AI_UPSTREAM_STATE_FILE_STATE['mtime'] = path.stat().st_mtime if path.exists() else None
            except Exception:
                pass

def _persist_ai_upstream_model_cooldown(upstream_name: str, model: str, *, until_epoch: float) -> None:
    name = _normalize_upstream_name(upstream_name) or str(upstream_name or '').strip()
    key = (model or '').strip().lower()
    if not name or not key:
        return
    now_epoch = time.time()
    if float(until_epoch) <= now_epoch:
        return
    with AI_UPSTREAM_STATE_LOCK:
        with _best_effort_interprocess_lock(_ai_upstreams_state_lock_file_path()):
            cfg = _read_ai_upstreams_state_raw()
            models = cfg.get('models')
            if not isinstance(models, dict):
                models = {}
            bucket = models.get(name)
            if not isinstance(bucket, dict):
                bucket = {}
            prev = _parse_optional_float(bucket.get(key))
            if prev is not None and float(prev) >= float(until_epoch) - 5.0:
                return
            bucket[key] = float(until_epoch)
            models[name] = bucket
            models = _prune_ai_upstreams_state_models(models, now_epoch=now_epoch)
            if models:
                cfg['models'] = models
            else:
                cfg.pop('models', None)
            cfg['version'] = int(cfg.get('version') or 1) if isinstance(cfg.get('version'), int) else 1
            cfg['updated_at'] = utcnow().isoformat()
            _write_ai_upstreams_state_raw(cfg)
            try:
                path = _ai_upstreams_state_file_path()
                AI_UPSTREAM_STATE_FILE_STATE['mtime'] = path.stat().st_mtime if path.exists() else None
            except Exception:
                pass

def _clear_ai_upstream_model_cooldown(upstream_name: str, model: str) -> None:
    name = _normalize_upstream_name(upstream_name) or str(upstream_name or '').strip()
    key = (model or '').strip().lower()
    if not name or not key:
        return
    with AI_UPSTREAM_STATE_LOCK:
        with _best_effort_interprocess_lock(_ai_upstreams_state_lock_file_path()):
            cfg = _read_ai_upstreams_state_raw()
            models = cfg.get('models')
            if not isinstance(models, dict) or not models:
                return
            bucket = models.get(name)
            if isinstance(bucket, dict):
                bucket.pop(key, None)
                if not bucket:
                    models.pop(name, None)
                else:
                    models[name] = bucket
            models = _prune_ai_upstreams_state_models(models)
            if models:
                cfg['models'] = models
            else:
                cfg.pop('models', None)
            cfg['version'] = int(cfg.get('version') or 1) if isinstance(cfg.get('version'), int) else 1
            cfg['updated_at'] = utcnow().isoformat()
            _write_ai_upstreams_state_raw(cfg)
            try:
                path = _ai_upstreams_state_file_path()
                AI_UPSTREAM_STATE_FILE_STATE['mtime'] = path.stat().st_mtime if path.exists() else None
            except Exception:
                pass

def _clear_ai_upstream_capabilities_for_upstream(upstream_name: str) -> None:
    name = _normalize_upstream_name(upstream_name) or str(upstream_name or '').strip()
    if not name:
        return
    low = name.strip().lower()
    with UPSTREAM_ENDPOINT_CAP_LOCK:
        UPSTREAM_NO_RESPONSES_UNTIL.pop(low, None)
        UPSTREAM_NO_CHAT_UNTIL.pop(low, None)
    with AI_UPSTREAM_STATE_LOCK:
        with _best_effort_interprocess_lock(_ai_upstreams_state_lock_file_path()):
            cfg = _read_ai_upstreams_state_raw()
            caps = cfg.get('capabilities')
            if not isinstance(caps, dict) or not caps:
                return
            if name in caps:
                caps.pop(name, None)
            for key in list(caps.keys()):
                if str(key).strip().lower() == low:
                    caps.pop(key, None)
            caps = _prune_ai_upstreams_state_capabilities(caps)
            if caps:
                cfg['capabilities'] = caps
            else:
                cfg.pop('capabilities', None)
            cfg['version'] = int(cfg.get('version') or 1) if isinstance(cfg.get('version'), int) else 1
            cfg['updated_at'] = utcnow().isoformat()
            _write_ai_upstreams_state_raw(cfg)
            try:
                path = _ai_upstreams_state_file_path()
                AI_UPSTREAM_STATE_FILE_STATE['mtime'] = path.stat().st_mtime if path.exists() else None
            except Exception:
                pass

def _clear_ai_upstream_model_cooldowns_for_upstream(upstream_name: str) -> None:
    name = _normalize_upstream_name(upstream_name) or str(upstream_name or '').strip()
    if not name:
        return
    with AI_UPSTREAM_STATE_LOCK:
        with _best_effort_interprocess_lock(_ai_upstreams_state_lock_file_path()):
            cfg = _read_ai_upstreams_state_raw()
            models = cfg.get('models')
            if not isinstance(models, dict) or not models:
                return
            if name in models:
                models.pop(name, None)
            low = name.lower()
            for key in list(models.keys()):
                if str(key).strip().lower() == low:
                    models.pop(key, None)
            models = _prune_ai_upstreams_state_models(models)
            if models:
                cfg['models'] = models
            else:
                cfg.pop('models', None)
            cfg['version'] = int(cfg.get('version') or 1) if isinstance(cfg.get('version'), int) else 1
            cfg['updated_at'] = utcnow().isoformat()
            _write_ai_upstreams_state_raw(cfg)
            try:
                path = _ai_upstreams_state_file_path()
                AI_UPSTREAM_STATE_FILE_STATE['mtime'] = path.stat().st_mtime if path.exists() else None
            except Exception:
                pass

def _rebuild_ai_upstream_pool(*, preserve_health: bool=True) -> None:
    global AI_UPSTREAM_POOL, DEFAULT_AI_UPSTREAM_URLS, DEFAULT_AI_UPSTREAM_KEYS, DEFAULT_AI_UPSTREAM_KEY_SET
    global AI_UPSTREAM_BACKOFF_EXPONENT_CAP, AI_UPSTREAM_RETRY_AFTER_FLOOR_SECS
    upstreams: Tuple[AIUpstream, ...] = tuple()
    if has_app_context():
        upstreams = _build_effective_ai_upstreams()
    quota_cooldown_secs = 300
    error_cooldown_secs = 30
    quota_cooldown_max_secs = 1800
    error_cooldown_max_secs = 1800
    backoff_exponent_cap = 6
    retry_after_floor_secs = 1
    if has_app_context():
        routing, overrides = _read_ai_routing_from_file()
        if overrides.get('quota_cooldown_secs'):
            parsed = _parse_non_negative_int(routing.get('quota_cooldown_secs'))
            if parsed is not None:
                quota_cooldown_secs = max(0, int(parsed))
        if overrides.get('error_cooldown_secs'):
            parsed = _parse_non_negative_int(routing.get('error_cooldown_secs'))
            if parsed is not None:
                error_cooldown_secs = max(0, int(parsed))
        if overrides.get('quota_cooldown_max_secs'):
            parsed = _parse_non_negative_int(routing.get('quota_cooldown_max_secs'))
            if parsed is not None:
                quota_cooldown_max_secs = max(0, int(parsed))
        if overrides.get('error_cooldown_max_secs'):
            parsed = _parse_non_negative_int(routing.get('error_cooldown_max_secs'))
            if parsed is not None:
                error_cooldown_max_secs = max(0, int(parsed))
        if overrides.get('backoff_exponent_cap'):
            parsed = _parse_non_negative_int(routing.get('backoff_exponent_cap'))
            if parsed is not None:
                backoff_exponent_cap = max(0, int(parsed))
        if overrides.get('retry_after_floor_secs'):
            parsed = _parse_non_negative_int(routing.get('retry_after_floor_secs'))
            if parsed is not None:
                retry_after_floor_secs = max(0, int(parsed))
    new_pool = AIUpstreamPool(tuple(upstreams), strategy='priority', quota_cooldown_secs=int(quota_cooldown_secs), error_cooldown_secs=int(error_cooldown_secs), quota_cooldown_max_secs=int(quota_cooldown_max_secs), error_cooldown_max_secs=int(error_cooldown_max_secs))
    AI_UPSTREAM_BACKOFF_EXPONENT_CAP = int(backoff_exponent_cap)
    AI_UPSTREAM_RETRY_AFTER_FLOOR_SECS = int(retry_after_floor_secs)
    disabled = _disabled_upstream_set() if has_app_context() else set()
    old_health = getattr(AI_UPSTREAM_POOL, 'health', {}) if preserve_health else {}
    for up in new_pool.upstreams:
        h = new_pool.health.get(up.name)
        if not h:
            continue
        prev = old_health.get(up.name) if isinstance(old_health, dict) else None
        if prev:
            try:
                h.cooldown_until_epoch = float(getattr(prev, 'cooldown_until_epoch', 0.0) or 0.0)
                h.quarantine_until_epoch = float(getattr(prev, 'quarantine_until_epoch', 0.0) or 0.0)
                h.consecutive_failures = int(getattr(prev, 'consecutive_failures', 0) or 0)
                h.last_error = str(getattr(prev, 'last_error', '') or '')[:200]
                h.last_status = getattr(prev, 'last_status', None)
                h.last_success_epoch = getattr(prev, 'last_success_epoch', None)
                h.disabled = bool(getattr(prev, 'disabled', False))
            except Exception:
                pass
        else:
            try:
                raw = _read_ai_upstreams_state_raw()
                persisted = raw.get('health')
                if isinstance(persisted, dict):
                    rec = persisted.get(up.name) or persisted.get(str(up.name).strip().lower())
                    if isinstance(rec, dict):
                        cd = _parse_optional_float(rec.get('cooldown_until_epoch'))
                        if cd is not None:
                            h.cooldown_until_epoch = float(cd or 0.0)
                        quarantine = _parse_optional_float(rec.get('quarantine_until_epoch'))
                        if quarantine is not None:
                            try:
                                h.quarantine_until_epoch = float(quarantine or 0.0)
                            except Exception:
                                pass
                        failures = _parse_optional_int(rec.get('consecutive_failures'))
                        if failures is not None:
                            h.consecutive_failures = max(0, int(failures))
                        status = _parse_optional_int(rec.get('last_status'))
                        if status is not None:
                            h.last_status = int(status)
                        if 'last_error' in rec:
                            h.last_error = str(rec.get('last_error') or '')[:200]
                        success_epoch = _parse_optional_float(rec.get('last_success_epoch'))
                        if success_epoch is not None:
                            h.last_success_epoch = float(success_epoch)
            except Exception:
                pass
        if up.name and up.name.strip().lower() in disabled:
            try:
                h.disabled = True
            except Exception:
                pass
    AI_UPSTREAM_POOL = new_pool
    DEFAULT_AI_UPSTREAM_URLS = default_upstream_urls(AI_UPSTREAM_POOL)
    DEFAULT_AI_UPSTREAM_KEYS = default_upstream_keys(AI_UPSTREAM_POOL)
    DEFAULT_AI_UPSTREAM_KEY_SET = {str(k).strip() for k in DEFAULT_AI_UPSTREAM_KEYS if str(k).strip()}
    _refresh_ai_health_settings_from_file()
    _refresh_ai_model_health_settings_from_file()
    _refresh_ai_preflight_settings_from_file()
    _refresh_ai_runtime_settings_from_file()
    try:
        path = _ai_upstreams_file_path()
        AI_UPSTREAM_FILE_STATE['mtime'] = path.stat().st_mtime if path.exists() else None
    except Exception:
        pass

def ensure_ai_upstream_dynamic_loaded() -> None:
    global AI_UPSTREAM_DYNAMIC_LOADED
    if not has_app_context():
        return
    try:
        path = _ai_upstreams_file_path()
        mtime = path.stat().st_mtime if path.exists() else None
    except Exception:
        mtime = None
    try:
        state_path = _ai_upstreams_state_file_path()
        state_mtime = state_path.stat().st_mtime if state_path.exists() else None
    except Exception:
        state_mtime = None
    with AI_UPSTREAM_LOCK:
        if not AI_UPSTREAM_DYNAMIC_LOADED:
            _maybe_migrate_ai_settings_to_file()
            _maybe_migrate_ai_upstreams_file_schema()
            _rebuild_ai_upstream_pool(preserve_health=True)
            _refresh_ai_runtime_settings_from_file()
            try:
                _apply_ai_upstreams_state_to_pool()
            except Exception:
                pass
            try:
                _apply_ai_upstreams_state_to_models()
            except Exception:
                pass
            try:
                _apply_ai_upstreams_state_to_capabilities()
            except Exception:
                pass
            AI_UPSTREAM_DYNAMIC_LOADED = True
            AI_UPSTREAM_FILE_STATE['mtime'] = mtime
            AI_UPSTREAM_STATE_FILE_STATE['mtime'] = state_mtime
            return
        if AI_UPSTREAM_FILE_STATE.get('mtime') != mtime:
            _rebuild_ai_upstream_pool(preserve_health=True)
            _refresh_ai_runtime_settings_from_file()
            AI_UPSTREAM_FILE_STATE['mtime'] = mtime
            try:
                _apply_ai_upstreams_state_to_pool()
            except Exception:
                pass
            try:
                _apply_ai_upstreams_state_to_models()
            except Exception:
                pass
            try:
                _apply_ai_upstreams_state_to_capabilities()
            except Exception:
                pass
            AI_UPSTREAM_STATE_FILE_STATE['mtime'] = state_mtime
            return
        if AI_UPSTREAM_STATE_FILE_STATE.get('mtime') != state_mtime:
            try:
                _apply_ai_upstreams_state_to_pool()
            except Exception:
                pass
            try:
                _apply_ai_upstreams_state_to_models()
            except Exception:
                pass
            try:
                _apply_ai_upstreams_state_to_capabilities()
            except Exception:
                pass
            AI_UPSTREAM_STATE_FILE_STATE['mtime'] = state_mtime

def _read_app_setting(key: str) -> Optional[str]:
    if not has_app_context():
        return None
    try:
        rec = AppSetting.query.filter_by(key=key).first()
        if not rec:
            return None
        return str(rec.value or '')
    except Exception:
        return None

def _app_setting_exists(key: str) -> bool:
    if not has_app_context():
        return False
    try:
        return AppSetting.query.filter_by(key=key).first() is not None
    except Exception:
        return False

def _upsert_app_setting(key: str, value: str) -> None:
    existing = AppSetting.query.filter_by(key=key).first()
    if existing:
        existing.value = value
        db.session.commit()
        return
    db.session.add(AppSetting(key=key, value=value))
    db.session.commit()

def _delete_app_setting(key: str) -> None:
    existing = AppSetting.query.filter_by(key=key).first()
    if existing:
        db.session.delete(existing)
        db.session.commit()

def _parse_bool_setting(raw: Optional[str]) -> Optional[bool]:
    if raw is None:
        return None
    value = str(raw).strip().lower()
    if value in ('1', 'true', 'yes', 'y', 'on'):
        return True
    if value in ('0', 'false', 'no', 'n', 'off'):
        return False
    return None

def _normalize_string_list(raw: Any) -> List[str]:
    if raw is None:
        return []
    items: List[str] = []
    if isinstance(raw, (list, tuple)):
        for entry in raw:
            if entry is None:
                continue
            s = str(entry).strip()
            if s:
                items.append(s)
    else:
        text = str(raw or '')
        for part in re.split('[\\n,]+', text):
            s = str(part or '').strip()
            if s:
                items.append(s)
    seen: set[str] = set()
    out: List[str] = []
    for item in items:
        key = item.strip().lower()
        if not key or key in seen:
            continue
        seen.add(key)
        out.append(item.strip())
    return out

def _normalize_upstream_allow_deny_lists() -> Tuple[List[str], List[str]]:
    defaults, overrides = _read_ai_defaults_from_file()
    allow_raw = defaults.get('upstream_allowlist') if overrides.get('upstream_allowlist') else None
    deny_raw = defaults.get('upstream_denylist') if overrides.get('upstream_denylist') else None
    allow = [_normalize_upstream_name(v) for v in _normalize_string_list(allow_raw)]
    deny = [_normalize_upstream_name(v) for v in _normalize_string_list(deny_raw)]
    return ([v for v in allow if v], [v for v in deny if v])

def _normalize_model_allow_deny_lists() -> Tuple[List[str], List[str]]:
    defaults, overrides = _read_ai_defaults_from_file()
    allow_raw = defaults.get('model_allowlist') if overrides.get('model_allowlist') else None
    deny_raw = defaults.get('model_denylist') if overrides.get('model_denylist') else None
    allow = _normalize_string_list(allow_raw)
    deny = _normalize_string_list(deny_raw)
    return (allow, deny)

def _model_policy_keys(model: str) -> set[str]:
    raw = str(model or '').strip()
    if not raw:
        return set()
    low = raw.lower()
    tail = _normalize_model_tail(low)
    keys: set[str] = {low}
    if tail:
        keys.add(tail.lower())
        try:
            segments = _split_model_segments(tail)
        except Exception:
            segments = []
        if segments and str(segments[-1]).isdigit() and (len(str(segments[-1])) >= 6):
            base = '-'.join((str(s) for s in segments[:-1] if str(s)))
            if base:
                keys.add(base.lower())
    return keys

def _model_allowed_by_lists(model: str, allow: List[str], deny: List[str]) -> bool:
    keys = _model_policy_keys(model)
    if not keys:
        return False
    deny_set: set[str] = set()
    for entry in deny or []:
        deny_set |= _model_policy_keys(entry)
    if deny_set and keys & deny_set:
        return False
    if allow:
        allow_set: set[str] = set()
        for entry in allow:
            allow_set |= _model_policy_keys(entry)
        return bool(keys & allow_set)
    return True

def _merge_ai_upstream_exclusions(existing: Any, incoming: Any) -> List[Dict[str, Any]]:
    """
    Merge multiple exclusion lists into a stable, de-duplicated list keyed by upstream name.

    Each item is expected to look like:
      {"upstream": "<name>", "reasons": ["cooldown", ...], ...optional metadata...}
    """
    merged: Dict[str, Dict[str, Any]] = {}
    for src in (existing or [], incoming or []):
        if not isinstance(src, list):
            continue
        for item in src:
            if not isinstance(item, dict):
                continue
            name = str(item.get('upstream') or '').strip()
            if not name:
                continue
            rec = merged.setdefault(name, {'upstream': name, 'reasons': []})
            reasons = item.get('reasons')
            if isinstance(reasons, str) and reasons.strip():
                reasons_list = [reasons.strip()]
            elif isinstance(reasons, list):
                reasons_list = [str(r).strip() for r in reasons if str(r).strip()]
            else:
                reasons_list = []
            for reason in reasons_list:
                if reason not in rec['reasons']:
                    rec['reasons'].append(reason)
            for key in ('cooldown_remaining_secs', 'quarantine_remaining_secs'):
                if key in item:
                    try:
                        val = int(item.get(key) or 0)
                    except Exception:
                        val = 0
                    prev = rec.get(key)
                    if prev is None:
                        rec[key] = val
                    else:
                        try:
                            rec[key] = max(int(prev), val)
                        except Exception:
                            rec[key] = val
    return list(merged.values())

def _filter_upstreams_by_policy(candidates: List[AIUpstream], *, forced_upstream_name: Optional[str]=None, excluded: Optional[List[Dict[str, Any]]]=None) -> List[AIUpstream]:
    allow, deny = _normalize_upstream_allow_deny_lists()
    deny_set = {n.lower() for n in deny if n}
    allow_set = {n.lower() for n in allow if n}
    forced_low = str(forced_upstream_name or '').strip().lower()
    out: List[AIUpstream] = []
    for up in candidates or []:
        if not up or not up.name:
            continue
        name_low = str(up.name).strip().lower()
        if deny_set and name_low in deny_set:
            if excluded is not None:
                excluded.append({'upstream': up.name, 'reasons': ['denylist']})
            continue
        if allow_set and name_low not in allow_set and (not forced_low or name_low != forced_low):
            if excluded is not None:
                excluded.append({'upstream': up.name, 'reasons': ['not_in_allowlist']})
            continue
        out.append(up)
    return out

def get_effective_ai_defaults() -> Dict[str, Any]:
    url = ''
    model = ''
    stream = AI_STREAM
    key = ''
    upstream_name = ''
    model_priority = _effective_ai_model_priority_enabled()
    strategy = _effective_ai_routing_strategy()
    exploration_rate = _effective_ai_exploration_rate()
    exploration_min_calls = int(DEFAULT_AI_EXPLORATION_MIN_CALLS)
    connect_timeout_secs = int(DEFAULT_AI_POOL_CONNECT_TIMEOUT_SECS)
    upstream_timeout_secs = int(DEFAULT_AI_POOL_UPSTREAM_TIMEOUT_SECS)
    upstream_allowlist: List[str] = []
    upstream_denylist: List[str] = []
    model_allowlist: List[str] = []
    model_denylist: List[str] = []
    routing, overrides = _read_ai_routing_from_file()
    if overrides.get('stream'):
        raw_stream = routing.get('stream')
        stream_override = raw_stream if isinstance(raw_stream, bool) else _parse_bool_setting(str(raw_stream)) if raw_stream is not None else None
        if stream_override is not None:
            stream = stream_override
    if overrides.get('upstream_name'):
        upstream_name = str(routing.get('upstream_name') or '').strip()
    if overrides.get('strategy'):
        override = _normalize_routing_strategy(routing.get('strategy'))
        if override:
            strategy = str(override)
    if overrides.get('exploration_rate'):
        parsed = _parse_optional_float(routing.get('exploration_rate'))
        if parsed is not None:
            exploration_rate = max(0.0, min(0.5, float(parsed)))
    if overrides.get('exploration_min_calls'):
        parsed = _parse_non_negative_int(routing.get('exploration_min_calls'))
        if parsed is not None:
            exploration_min_calls = max(0, int(parsed))
    if overrides.get('connect_timeout_secs'):
        parsed = _parse_optional_int(routing.get('connect_timeout_secs'))
        if parsed is not None:
            connect_timeout_secs = max(1, int(parsed))
    if overrides.get('upstream_timeout_secs'):
        parsed = _parse_optional_int(routing.get('upstream_timeout_secs'))
        if parsed is not None:
            upstream_timeout_secs = max(1, int(parsed))
    if overrides.get('upstream_allowlist') or overrides.get('upstream_denylist'):
        upstream_allowlist, upstream_denylist = _normalize_upstream_allow_deny_lists()
    if overrides.get('model_allowlist') or overrides.get('model_denylist'):
        model_allowlist, model_denylist = _normalize_model_allow_deny_lists()
    return {'url': url, 'model': model, 'stream': bool(stream), 'key': key, 'has_key': bool(key), 'upstream_name': upstream_name, 'model_priority': model_priority, 'strategy': str(strategy or ''), 'exploration_rate': float(exploration_rate), 'exploration_min_calls': int(exploration_min_calls), 'connect_timeout_secs': int(connect_timeout_secs), 'upstream_timeout_secs': int(upstream_timeout_secs), 'upstream_allowlist': upstream_allowlist, 'upstream_denylist': upstream_denylist, 'model_allowlist': model_allowlist, 'model_denylist': model_denylist, 'overrides': {**(overrides or {})}}

def get_effective_ai_health_settings() -> Dict[str, Any]:
    enabled = bool(AI_UPSTREAM_HEALTH_SCORE_ENABLED)
    penalty_weight = float(AI_UPSTREAM_HEALTH_PENALTY_WEIGHT)
    window_mins = int(AI_UPSTREAM_HEALTH_WINDOW_MINS)
    min_calls = int(AI_UPSTREAM_HEALTH_MIN_CALLS)
    cfg = _read_ai_health_settings_from_file()
    overrides = {'enabled': 'enabled' in cfg, 'penalty_weight': 'penalty_weight' in cfg, 'window_mins': 'window_mins' in cfg, 'min_calls': 'min_calls' in cfg}
    if overrides['enabled']:
        raw_enabled = cfg.get('enabled')
        parsed_enabled = raw_enabled if isinstance(raw_enabled, bool) else _parse_bool_setting(raw_enabled) if raw_enabled is not None else None
        if parsed_enabled is not None:
            enabled = bool(parsed_enabled)
    if overrides['penalty_weight']:
        parsed_penalty = _parse_optional_float(cfg.get('penalty_weight'))
        if parsed_penalty is not None and parsed_penalty >= 0:
            penalty_weight = float(parsed_penalty)
    if overrides['window_mins']:
        parsed_window = _parse_optional_int(cfg.get('window_mins'))
        if parsed_window is not None:
            window_mins = max(1, int(parsed_window))
    if overrides['min_calls']:
        parsed_min_calls = _parse_non_negative_int(cfg.get('min_calls'))
        if parsed_min_calls is not None:
            min_calls = max(0, int(parsed_min_calls))
    return {'enabled': bool(enabled), 'penalty_weight': float(penalty_weight), 'window_mins': int(window_mins), 'min_calls': int(min_calls), 'overrides': overrides}

def get_effective_ai_model_health_settings() -> Dict[str, Any]:
    enabled = bool(AI_UPSTREAM_MODEL_HEALTH_ENABLED)
    window_mins = int(AI_UPSTREAM_MODEL_HEALTH_WINDOW_MINS)
    min_calls = int(AI_UPSTREAM_MODEL_HEALTH_MIN_CALLS)
    latency_weight = float(AI_UPSTREAM_MODEL_HEALTH_LATENCY_WEIGHT)
    profile = str(AI_UPSTREAM_MODEL_HEALTH_PROFILE or '').strip().lower()
    ttl_secs = int(AI_UPSTREAM_MODEL_HEALTH_TTL_SECS)
    cfg = _read_ai_model_health_settings_from_file()
    overrides = {'enabled': 'enabled' in cfg, 'window_mins': 'window_mins' in cfg, 'min_calls': 'min_calls' in cfg, 'latency_weight': 'latency_weight' in cfg, 'profile': 'profile' in cfg, 'ttl_secs': 'ttl_secs' in cfg}
    if overrides['enabled']:
        raw_enabled = cfg.get('enabled')
        parsed_enabled = raw_enabled if isinstance(raw_enabled, bool) else _parse_bool_setting(raw_enabled) if raw_enabled is not None else None
        if parsed_enabled is not None:
            enabled = bool(parsed_enabled)
    if overrides['window_mins']:
        parsed_window = _parse_optional_int(cfg.get('window_mins'))
        if parsed_window is not None:
            window_mins = max(1, int(parsed_window))
    if overrides['min_calls']:
        parsed_min_calls = _parse_non_negative_int(cfg.get('min_calls'))
        if parsed_min_calls is not None:
            min_calls = max(0, int(parsed_min_calls))
    if overrides['latency_weight']:
        parsed_weight = _parse_optional_float(cfg.get('latency_weight'))
        if parsed_weight is not None and parsed_weight >= 0:
            latency_weight = float(parsed_weight)
    if overrides['profile']:
        profile = str(cfg.get('profile') or '').strip().lower()
    if overrides['ttl_secs']:
        parsed_ttl = _parse_optional_int(cfg.get('ttl_secs'))
        if parsed_ttl is not None:
            ttl_secs = max(5, int(parsed_ttl))
    if not profile:
        profile = 'balanced'
    if profile == 'conservative':
        if not overrides['window_mins']:
            window_mins = max(window_mins, 60)
        if not overrides['min_calls']:
            min_calls = max(min_calls, 20)
        if not overrides['latency_weight']:
            latency_weight = max(latency_weight, 0.02)
    elif profile == 'aggressive':
        if not overrides['window_mins']:
            window_mins = max(1, min(window_mins, 10))
        if not overrides['min_calls']:
            min_calls = max(0, min_calls)
        if not overrides['latency_weight']:
            latency_weight = max(latency_weight, 0.1)
    return {'enabled': bool(enabled), 'window_mins': int(window_mins), 'min_calls': int(min_calls), 'latency_weight': float(latency_weight), 'profile': profile, 'ttl_secs': int(ttl_secs), 'overrides': overrides}

def get_effective_ai_catalog_filter_settings() -> Dict[str, Any]:
    settings = dict(AI_CATALOG_FILTER_DEFAULTS)
    cfg = _read_ai_catalog_filter_settings_from_file()
    overrides = {'enabled': 'enabled' in cfg, 'max_age_mins': 'max_age_mins' in cfg, 'strict_on_explicit': 'strict_on_explicit' in cfg, 'strict_on_default': 'strict_on_default' in cfg, 'fail_open_on_missing': 'fail_open_on_missing' in cfg}
    raw_enabled = cfg.get('enabled')
    parsed_enabled = raw_enabled if isinstance(raw_enabled, bool) else _parse_bool_setting(raw_enabled) if raw_enabled is not None else None
    if parsed_enabled is not None:
        settings['enabled'] = bool(parsed_enabled)
    raw_age = cfg.get('max_age_mins')
    parsed_age = _parse_optional_int(raw_age)
    if parsed_age is not None:
        settings['max_age_mins'] = max(1, int(parsed_age))
    raw_strict_explicit = cfg.get('strict_on_explicit')
    parsed_strict_explicit = raw_strict_explicit if isinstance(raw_strict_explicit, bool) else _parse_bool_setting(raw_strict_explicit) if raw_strict_explicit is not None else None
    if parsed_strict_explicit is not None:
        settings['strict_on_explicit'] = bool(parsed_strict_explicit)
    raw_strict_default = cfg.get('strict_on_default')
    parsed_strict_default = raw_strict_default if isinstance(raw_strict_default, bool) else _parse_bool_setting(raw_strict_default) if raw_strict_default is not None else None
    if parsed_strict_default is not None:
        settings['strict_on_default'] = bool(parsed_strict_default)
    raw_fail_open = cfg.get('fail_open_on_missing')
    parsed_fail_open = raw_fail_open if isinstance(raw_fail_open, bool) else _parse_bool_setting(raw_fail_open) if raw_fail_open is not None else None
    if parsed_fail_open is not None:
        settings['fail_open_on_missing'] = bool(parsed_fail_open)
    return {**settings, 'overrides': overrides}

def get_effective_ai_preflight_settings() -> Dict[str, Any]:
    enabled = bool(AI_UPSTREAM_PREFLIGHT_ENABLED)
    interval_secs = int(AI_UPSTREAM_PREFLIGHT_INTERVAL_SECS)
    models = _normalize_preflight_models(AI_UPSTREAM_PREFLIGHT_MODELS_RAW)
    if not models:
        models = list(_experience_first_canonical_models())
    probe_enabled = bool(AI_UPSTREAM_PREFLIGHT_PROBE_ENABLED)
    probe_prompt = str(AI_UPSTREAM_PREFLIGHT_PROBE_PROMPT or '').strip()
    probe_timeout_secs = int(AI_UPSTREAM_PREFLIGHT_PROBE_TIMEOUT_SECS)
    probe_max_tokens = int(AI_UPSTREAM_PREFLIGHT_PROBE_MAX_TOKENS)
    probe_max_models = int(AI_UPSTREAM_PREFLIGHT_PROBE_MAX_MODELS)
    cfg = _read_ai_preflight_settings_from_file()
    overrides = {'enabled': 'enabled' in cfg, 'interval_secs': 'interval_secs' in cfg, 'models': 'models' in cfg, 'probe_enabled': 'probe_enabled' in cfg, 'probe_prompt': 'probe_prompt' in cfg, 'probe_timeout_secs': 'probe_timeout_secs' in cfg, 'probe_max_tokens': 'probe_max_tokens' in cfg, 'probe_max_models': 'probe_max_models' in cfg}
    if overrides['enabled']:
        raw_enabled = cfg.get('enabled')
        parsed_enabled = raw_enabled if isinstance(raw_enabled, bool) else _parse_bool_setting(raw_enabled) if raw_enabled is not None else None
        if parsed_enabled is not None:
            enabled = bool(parsed_enabled)
    if overrides['interval_secs']:
        parsed_interval = _parse_optional_int(cfg.get('interval_secs'))
        if parsed_interval is not None:
            interval_secs = max(60, int(parsed_interval))
    if overrides['models']:
        models_override = _normalize_preflight_models(cfg.get('models'))
        models = models_override or list(_experience_first_canonical_models())
    if overrides['probe_enabled']:
        raw_probe = cfg.get('probe_enabled')
        parsed_probe = raw_probe if isinstance(raw_probe, bool) else _parse_bool_setting(raw_probe) if raw_probe is not None else None
        if parsed_probe is not None:
            probe_enabled = bool(parsed_probe)
    if overrides['probe_prompt']:
        probe_prompt = str(cfg.get('probe_prompt') or '').strip()
    if overrides['probe_timeout_secs']:
        parsed = _parse_optional_int(cfg.get('probe_timeout_secs'))
        if parsed is not None:
            probe_timeout_secs = max(5, int(parsed))
    if overrides['probe_max_tokens']:
        parsed = _parse_optional_int(cfg.get('probe_max_tokens'))
        if parsed is not None:
            probe_max_tokens = max(1, int(parsed))
    if overrides['probe_max_models']:
        parsed = _parse_optional_int(cfg.get('probe_max_models'))
        if parsed is not None:
            probe_max_models = max(1, min(5, int(parsed)))
    return {'enabled': bool(enabled), 'interval_secs': int(interval_secs), 'models': models, 'probe_enabled': bool(probe_enabled), 'probe_prompt': str(probe_prompt), 'probe_timeout_secs': int(probe_timeout_secs), 'probe_max_tokens': int(probe_max_tokens), 'probe_max_models': int(probe_max_models), 'overrides': overrides}
CORE_INTENT_PRIORITY = ['generate_case', 'edit_case', 'optimize_ie', 'troubleshoot', 'explain_flow', 'summarize', 'clarify']
FLOW_BUILDER_INTENTS = {'generate_case', 'edit_case', 'optimize_ie'}
NARRATIVE_INTENTS = {'explain_flow', 'summarize', 'troubleshoot', 'clarify'}
MAX_SECONDARY_INTENTS = 2

def _normalize_core_intent(value: Any) -> Optional[str]:
    if not isinstance(value, str):
        return None
    normalized = value.strip()
    return normalized if normalized in CORE_INTENT_PRIORITY else None

def _rank_core_intents(primary: Optional[str], intents: List[str]) -> List[str]:
    """
    Deduplicate and order intents with deterministic priority.
    Primary (when present) is kept first; the rest follow CORE_INTENT_PRIORITY.
    """
    seen = set()
    merged: List[str] = []

    def add(intent: Optional[str]):
        norm = _normalize_core_intent(intent)
        if norm and norm not in seen:
            seen.add(norm)
            merged.append(norm)
    add(primary)
    for intent in intents or []:
        add(intent)
    if not merged:
        return []
    priority_map = {intent: idx for idx, intent in enumerate(CORE_INTENT_PRIORITY)}
    if primary:
        head, rest = (merged[:1], merged[1:])
        return head + sorted(rest, key=lambda x: priority_map.get(x, len(priority_map)))
    return sorted(merged, key=lambda x: priority_map.get(x, len(priority_map)))

def _build_intent_router_user_content(history: List[Dict[str, str]], control_payload: Optional[Dict[str, Any]], selection: Optional[Dict[str, Any]], attachments: Optional[List[Dict[str, Any]]]) -> Optional[str]:
    """
    Compose a user message for intent routing with CONTROL/selection/attachments hints.
    Uses the latest user message content; appends structured blocks when available.
    """
    last_user_index = -1
    for idx, msg in enumerate(history):
        if msg.get('role') == 'user':
            last_user_index = idx
    if last_user_index == -1:
        return None
    content = str(history[last_user_index].get('content') or '')
    selection_block = selection_to_prompt_block(selection)
    if selection_block:
        content = inject_selection_block(content, selection_block)
    if isinstance(control_payload, dict):
        content = append_block_if_missing(content, 'CONTROL', json.dumps(control_payload, ensure_ascii=False))
    if isinstance(attachments, list) and attachments:
        summary = [{'name': att.get('name'), 'kind': att.get('kind'), 'size': att.get('size')} for att in attachments]
        content = append_block_if_missing(content, 'ATTACHMENTS', json.dumps(summary, ensure_ascii=False))
    recent = []
    for msg in reversed(history):
        if msg.get('role') in ('user', 'assistant'):
            recent.append({'role': msg.get('role'), 'content': msg.get('content')})
        if len(recent) >= 10:
            break
    if recent:
        content = append_block_if_missing(content, 'HISTORY_RECENT', json.dumps(list(reversed(recent)), ensure_ascii=False))
    return content or None

def route_intent_v2(history: List[Dict[str, str]], control_payload: Optional[Dict[str, Any]], selection: Optional[Dict[str, Any]], attachments: Optional[List[Dict[str, Any]]], overrides: Optional[dict]) -> Optional[Dict[str, Any]]:
    """
    Global intent router using LLM. Returns dict compatible with decide_core_intent output.
    Falls back to None on failure so callers can use legacy routing.
    """
    if not AI_INTENT_ROUTER_V2:
        return None
    user_content = _build_intent_router_user_content(history, control_payload, selection, attachments)
    if not user_content:
        return None
    messages = [{'role': 'system', 'content': INTENT_ROUTER_SYSTEM_PROMPT}, {'role': 'user', 'content': user_content}]
    resp = call_llm_json(messages, overrides)
    append_ai_log({'stage': 'intent_router', 'messages': messages, 'response': resp})
    if not isinstance(resp, dict):
        return None
    intents_raw = resp.get('intents') if isinstance(resp.get('intents'), list) else []
    inferred: List[str] = []
    for entry in intents_raw:
        norm = _normalize_core_intent(entry)
        if norm and norm not in inferred:
            inferred.append(norm)
    primary = _normalize_core_intent(resp.get('primary_intent'))
    if not primary and inferred:
        primary = inferred[0]
    clar_qs = resp.get('clarifying_questions') if isinstance(resp.get('clarifying_questions'), list) else []
    if not primary:
        primary = 'clarify' if 'clarify' in (inferred or []) else None
    core_intents = _rank_core_intents(primary, inferred)
    prefers_generate = primary in FLOW_BUILDER_INTENTS
    if not prefers_generate:
        has_selection = bool(selection)
        has_image = any(((att or {}).get('kind') == 'image' for att in attachments or []))
        prefers_generate = has_selection or has_image
    prefer_flow_builder = prefers_generate
    if clar_qs:
        resp['clarifying_questions'] = clar_qs
    return {'primary_core_intent': primary, 'allowed_core_intents': core_intents, 'core_intents': core_intents, 'prefer_flow_builder': prefer_flow_builder, 'intent_payload': resp, 'clarifying_questions': clar_qs or []}

def decide_core_intent(control_payload: Optional[Dict[str, Any]], selection: Optional[Dict[str, Any]], attachments: Optional[List[Dict[str, Any]]]) -> Dict[str, Any]:
    """
    Lightweight router for CoreIntent. Uses selection/attachment hints only.
    """
    primary = None
    allowed_intents: List[str] = []
    if isinstance(control_payload, dict):
        raw_allowed = control_payload.get('allowed_intents') or control_payload.get('allowed_core_intents')
        if isinstance(raw_allowed, str) and raw_allowed.strip():
            allowed_intents = [raw_allowed.strip()]
        elif isinstance(raw_allowed, list):
            allowed_intents = [str(x).strip() for x in raw_allowed if str(x).strip()]
    has_selection = bool(selection)
    has_image = False
    if isinstance(attachments, list):
        for att in attachments:
            if (att or {}).get('kind') == 'image':
                has_image = True
                break
    if allowed_intents:
        primary = _normalize_core_intent(allowed_intents[0])
    elif has_image:
        primary = 'generate_case'
    elif has_selection:
        primary = 'edit_case'
    prefers_flow_builder = False
    if allowed_intents:
        prefers_flow_builder = primary in {'generate_case', 'edit_case'}
    else:
        prefers_flow_builder = primary in FLOW_BUILDER_INTENTS or has_selection or has_image
    core_intents = _rank_core_intents(primary, allowed_intents)
    return {'primary_core_intent': primary, 'allowed_core_intents': core_intents, 'core_intents': core_intents, 'prefer_flow_builder': prefers_flow_builder}

def is_host_in_private_range(host: str) -> bool:
    try:
        addr = ipaddress.ip_address(host)
    except ValueError:
        return False
    return any((addr in rng for rng in PROHIBITED_IP_RANGES))

def resolve_hostname_ips(hostname: str) -> List[str]:
    try:
        infos = socket.getaddrinfo(hostname, None)
    except socket.gaierror:
        return []
    addresses = []
    for info in infos:
        if info and len(info) >= 5:
            candidate = info[4][0]
            addresses.append(candidate)
    return addresses

def validate_custom_ai_url(url: str) -> str:
    parsed = urlparse((url or '').strip())
    if not parsed.scheme or parsed.scheme.lower() not in ('https', 'http'):
        raise ValueError('only http/https urls are allowed for custom AI endpoints')
    host = (parsed.hostname or '').lower()
    if not host:
        raise ValueError('invalid AI endpoint host')
    if host in PROHIBITED_HOSTS or any((host.endswith(suffix) for suffix in PROHIBITED_HOST_SUFFIXES)):
        raise ValueError('AI endpoint host is not allowed')
    if is_host_in_private_range(host):
        raise ValueError('AI endpoint host must not be a private network IP')
    if re.match('^\\d+\\.\\d+\\.\\d+\\.\\d+$', host):
        raise ValueError('AI endpoint must be addressed via hostname, not raw IP')
    for addr in resolve_hostname_ips(host):
        try:
            ip_obj = ipaddress.ip_address(addr)
        except ValueError:
            continue
        if any((ip_obj in rng for rng in PROHIBITED_IP_RANGES)):
            raise ValueError('AI endpoint resolves to a private network address')
    return parsed.geturl()

def normalize_path_key(raw_path: Any) -> Optional[str]:
    if raw_path is None:
        return None
    if isinstance(raw_path, str):
        tokens = [segment.strip() for segment in raw_path.split('>') if segment.strip()]
    elif isinstance(raw_path, list):
        tokens = [str(token).strip() for token in raw_path if str(token).strip()]
    else:
        return None
    if not tokens:
        return None
    return '>'.join(tokens)

def flatten_ie_values(nodes: Optional[List[dict]]) -> List[Dict[str, Any]]:
    values: List[Dict[str, Any]] = []

    def walk(items: Optional[List[dict]], trail: Optional[List[str]]=None):
        if not items:
            return
        trail = trail or []
        for item in items:
            label = item.get('name') or item.get('id') or 'IE'
            current_path = trail + [str(label)]
            children = item.get('children') or []
            if children:
                walk(children, current_path)
                continue
            raw_val = item.get('val_default')
            entry: Dict[str, Any] = {'key': str(label), 'value': '' if raw_val is None else str(raw_val), 'path': current_path}
            node_id = item.get('id')
            if node_id:
                entry['node_id'] = str(node_id)
            values.append(entry)
    walk(nodes, [])
    return values

def _infer_from_message_id(message_id: str) -> Dict[str, str]:
    parsed = parse_message_id(message_id)
    if parsed:
        return {'protocol': parsed.get('protocol') or 'Unknown', 'src': parsed.get('src') or 'Unknown', 'dst': parsed.get('dst') or 'Unknown'}
    proto = 'Unknown'
    parts = str(message_id).split('.')
    if len(parts) >= 2:
        proto = parts[1]
    return {'protocol': proto, 'src': 'Unknown', 'dst': 'Unknown'}

def build_generated_step(message_id: str) -> Optional[Dict[str, Any]]:
    data = MESSAGE_LOOKUP.get(message_id)
    if data:
        doc = data.get('doc') or {}
        return {'id': message_id, 'label': data.get('message') or data.get('name') or message_id, 'protocol': data.get('protocol') or 'Unknown', 'src': data.get('from_role') or data.get('from') or 'Unknown', 'dst': data.get('to_role') or data.get('to') or 'Unknown', 'summary': doc.get('summary_en') or doc.get('comment_md') or '', 'ie_values': flatten_ie_values(data.get('ie_tree') or []), 'source': data.get('source', 'core'), 'doc_status': doc.get('status', 'rich')}
    inferred = _infer_from_message_id(message_id)
    return {'id': message_id, 'label': message_id, 'protocol': inferred.get('protocol') or 'Unknown', 'src': inferred.get('src') or 'Unknown', 'dst': inferred.get('dst') or 'Unknown', 'summary': '', 'ie_values': [], 'source': 'ai_stub', 'doc_status': 'stub'}

def _doc_status_lower(entry: Any) -> str:
    """Return the normalized document status for a library message entry."""
    if not isinstance(entry, dict):
        return ''
    doc = entry.get('doc') if isinstance(entry.get('doc'), dict) else {}
    return str(doc.get('status') or entry.get('doc_status') or '').strip().lower()

def build_steps_from_ids(ids: List[str]) -> List[Dict[str, Any]]:
    steps: List[Dict[str, Any]] = []
    for mid in ids:
        step = build_generated_step(mid)
        if step:
            steps.append(step)
    return steps

def prune_idx_cache():
    with AI_IDX_CACHE_LOCK:
        if len(AI_IDX_CACHE) <= AI_IDX_CACHE_MAX:
            return
        sorted_tokens = sorted(AI_IDX_CACHE.items(), key=lambda item: item[1].get('created', 0))
        for token, _ in sorted_tokens[:-AI_IDX_CACHE_MAX]:
            AI_IDX_CACHE.pop(token, None)

def issue_idx_token() -> (str, Dict[str, Any]):
    mapping = {}
    public_map: Dict[str, Any] = {}
    idx_counter = 0
    seen_ids: set[str] = set()
    for msg in ai_engine.messages:
        if str((msg or {}).get('source') or '').strip().lower() == 'custom':
            continue
        if _doc_status_lower(msg) == 'stub':
            continue
        if AI_SUPPORTED_LIMIT > 0 and idx_counter >= AI_SUPPORTED_LIMIT:
            break
        mid = str(msg.get('id') or '').strip()
        if not mid:
            continue
        if mid in seen_ids:
            continue
        seen_ids.add(mid)
        idx_counter += 1
        idx_key = str(idx_counter)
        mapping[idx_key] = mid
        public_map[idx_key] = _build_public_idx_entry(msg)
    entry = {'map': mapping, 'list': list(mapping.keys()), 'public_map': public_map, 'created': time.time()}
    token = uuid.uuid4().hex
    with AI_IDX_CACHE_LOCK:
        AI_IDX_CACHE[token] = entry
    prune_idx_cache()
    return (token, entry)

def issue_idx_token_for_flow_draft(flow_steps: List[Any]) -> (str, Dict[str, Any]):
    """
    Issue an idxEntry token for a procedure draft by *filtering the library* using draft hints
    (protocols + endpoints). This avoids relying on heuristics from the raw user prompt.

    Contract goal: the second-stage LLM sees a narrowed, scenario-relevant mapping and can choose
    message_idx when it recognizes an existing message; otherwise it keeps message_key.
    """
    protocols: set[str] = set()
    nodes: set[str] = set()
    must_ids: List[str] = []
    must_seen: set[str] = set()

    def add_must(mid: str) -> None:
        mid = str(mid or '').strip()
        if not mid or mid in must_seen:
            return
        must_seen.add(mid)
        must_ids.append(mid)
    for raw in flow_steps or []:
        if not isinstance(raw, dict):
            continue
        mk_raw = raw.get('message_key') or raw.get('messageKey')
        if not isinstance(mk_raw, dict):
            continue
        mk = normalize_message_key_payload(mk_raw, src_node=raw.get('srcNode') or mk_raw.get('from') or mk_raw.get('srcNode') or raw.get('from'), dst_node=raw.get('dstNode') or mk_raw.get('to') or mk_raw.get('dstNode') or raw.get('to'), src_alias=raw.get('src') or mk_raw.get('src'), dst_alias=raw.get('dst') or mk_raw.get('dst'))
        proto = str(mk.get('protocol') or '').strip()
        if proto:
            protocols.add(proto)
        src = str(mk.get('from') or mk.get('srcNode') or '').strip()
        dst = str(mk.get('to') or mk.get('dstNode') or '').strip()
        if src:
            nodes.add(src)
        if dst:
            nodes.add(dst)
        try:
            built = build_message_id_from_key(mk)
            val = (built or {}).get('validation') if isinstance((built or {}).get('validation'), dict) else {}
            if not bool(val.get('ok')):
                continue
            mid = (built or {}).get('message_id')
            if mid:
                lookup = MESSAGE_LOOKUP.get(str(mid))
                if isinstance(lookup, dict):
                    if str(lookup.get('source') or '').strip().lower() != 'custom' and _doc_status_lower(lookup) != 'stub':
                        add_must(str(mid))
        except Exception:
            continue
    by_id: Dict[str, Dict[str, Any]] = {}
    for msg in ai_engine.messages:
        if str((msg or {}).get('source') or '').strip().lower() == 'custom':
            continue
        if _doc_status_lower(msg) == 'stub':
            continue
        mid = str((msg or {}).get('id') or '').strip()
        if not mid:
            continue
        by_id.setdefault(mid, msg)
    selected_ids: List[str] = []
    selected_set: set[str] = set()
    for mid in must_ids:
        if mid in selected_set:
            continue
        selected_set.add(mid)
        selected_ids.append(mid)
    for mid, msg in by_id.items():
        if mid in selected_set:
            continue
        proto = str((msg or {}).get('protocol') or '').strip()
        if protocols and proto not in protocols:
            continue
        if nodes:
            src = str((msg or {}).get('from') or (msg or {}).get('src') or '').strip()
            dst = str((msg or {}).get('to') or (msg or {}).get('dst') or '').strip()
            if src not in nodes and dst not in nodes:
                continue
        selected_set.add(mid)
        selected_ids.append(mid)
    hard_cap = int(AI_IDX_ENTRY_MAX_ITEMS or 0) if AI_IDX_ENTRY_MAX_ITEMS else 0
    if hard_cap > 0 and len(selected_ids) > hard_cap:
        keep = selected_ids[:hard_cap]
        if must_ids:
            keep_set = set(keep)
            for mid in must_ids:
                if mid in keep_set:
                    continue
                replaced = False
                for idx in range(len(keep) - 1, -1, -1):
                    if keep[idx] in must_seen:
                        continue
                    keep_set.discard(keep[idx])
                    keep[idx] = mid
                    keep_set.add(mid)
                    replaced = True
                    break
                if not replaced:
                    break
        selected_ids = keep
    mapping: Dict[str, str] = {}
    public_map: Dict[str, Any] = {}
    idx_counter = 0
    for mid in selected_ids:
        if AI_SUPPORTED_LIMIT > 0 and idx_counter >= AI_SUPPORTED_LIMIT:
            break
        idx_counter += 1
        token = str(idx_counter)
        mapping[token] = mid
        msg = MESSAGE_LOOKUP.get(mid) or by_id.get(mid)
        public_map[token] = _build_public_idx_entry(msg) if isinstance(msg, dict) else {'label': mid}
    entry = {'mode': 'draft', 'draft_hints': {'protocols': sorted(protocols), 'nodes': sorted(nodes)}, 'map': mapping, 'list': list(mapping.keys()), 'public_map': public_map, 'created': time.time()}
    token = uuid.uuid4().hex
    with AI_IDX_CACHE_LOCK:
        AI_IDX_CACHE[token] = entry
    prune_idx_cache()
    return (token, entry)

def get_idx_entry(token: Optional[str]) -> (str, Dict[str, Any]):
    if token:
        with AI_IDX_CACHE_LOCK:
            cached = AI_IDX_CACHE.get(token)
            if cached is not None:
                return (token, cached)
    return issue_idx_token()

def build_idx_entry_payload(idx_entry: Optional[Dict[str, Any]]) -> Dict[str, Any]:
    mapping = idx_entry.get('map') if isinstance(idx_entry, dict) else None
    raw_list = idx_entry.get('list') if isinstance(idx_entry, dict) else None
    safe_map: Dict[str, str] = {}
    if isinstance(mapping, dict):
        for key, val in mapping.items():
            if key is None or val is None:
                continue
            key_str = str(key).strip()
            val_str = str(val).strip()
            if not key_str or not val_str:
                continue
            if len(key_str) > AI_IDX_ENTRY_MAX_TOKEN_LEN or not key_str.isdigit():
                continue
            if len(val_str) > AI_IDX_ENTRY_MAX_MESSAGE_ID_LEN:
                continue
            safe_map[key_str] = val_str
    safe_list: List[str] = []
    if isinstance(raw_list, list):
        for item in raw_list:
            token = str(item).strip()
            if not token:
                continue
            if len(token) > AI_IDX_ENTRY_MAX_TOKEN_LEN or not token.isdigit():
                continue
            if token:
                safe_list.append(token)
    if not safe_list:
        safe_list = list(safe_map.keys())
    deduped = list(dict.fromkeys([token for token in safe_list if token in safe_map]))
    try:
        deduped = sorted(deduped, key=lambda token: int(token))
    except Exception:
        pass
    return {'map': safe_map, 'list': deduped}

def _collect_message_idx_tokens(value: Any) -> List[str]:
    """
    Walk an arbitrary payload (dict/list) and collect any message_idx tokens referenced.
    """
    tokens: List[str] = []

    def walk(node: Any):
        if node is None:
            return
        if isinstance(node, list):
            for item in node:
                walk(item)
            return
        if isinstance(node, dict):
            for key, child in node.items():
                if key in ('message_idx', 'messageIdx'):
                    if child is None:
                        continue
                    token = str(child).strip()
                    if not token:
                        continue
                    if len(token) > AI_IDX_ENTRY_MAX_TOKEN_LEN or not token.isdigit():
                        continue
                    tokens.append(token)
                    continue
                walk(child)
            return
    walk(value)
    deduped = list(dict.fromkeys(tokens))
    try:
        deduped = sorted(deduped, key=lambda token: int(token))
    except Exception:
        pass
    return deduped

def _subset_idx_entry_payload(idx_payload: Dict[str, Any], used_tokens: List[str]) -> Dict[str, Any]:
    raw_map = idx_payload.get('map') if isinstance(idx_payload, dict) else None
    if not isinstance(raw_map, dict) or not raw_map:
        return {'map': {}, 'list': []}
    if not used_tokens:
        return {'map': {token: str(raw_map[token]) for token in raw_map.keys() if raw_map.get(token)}, 'list': list(raw_map.keys())}
    filtered = [token for token in used_tokens if token in raw_map]
    if not filtered:
        return {'map': {token: str(raw_map[token]) for token in raw_map.keys() if raw_map.get(token)}, 'list': list(raw_map.keys())}
    return {'map': {token: str(raw_map[token]) for token in filtered if raw_map.get(token)}, 'list': filtered}

def _validate_idx_entry_override(raw: Any) -> Optional[str]:
    if raw is None:
        return None
    if not isinstance(raw, dict):
        return 'idxEntry must be an object'
    raw_map = raw.get('map')
    if not isinstance(raw_map, dict):
        return 'idxEntry.map must be an object'
    if len(raw_map) > AI_IDX_ENTRY_MAX_ITEMS:
        return f'idxEntry.map too large (max {AI_IDX_ENTRY_MAX_ITEMS})'
    for key, val in raw_map.items():
        if key is None or val is None:
            continue
        key_str = str(key).strip()
        if not key_str:
            continue
        if len(key_str) > AI_IDX_ENTRY_MAX_TOKEN_LEN:
            return f'idxEntry.map contains an oversized token (max {AI_IDX_ENTRY_MAX_TOKEN_LEN})'
        if not key_str.isdigit():
            return 'idxEntry.map tokens must be numeric'
        val_str = str(val).strip()
        if not val_str:
            continue
        if len(val_str) > AI_IDX_ENTRY_MAX_MESSAGE_ID_LEN:
            return f'idxEntry.map contains an oversized messageId (max {AI_IDX_ENTRY_MAX_MESSAGE_ID_LEN})'
    raw_list = raw.get('list')
    if raw_list is not None:
        if not isinstance(raw_list, list):
            return 'idxEntry.list must be an array'
        if len(raw_list) > AI_IDX_ENTRY_MAX_ITEMS:
            return f'idxEntry.list too large (max {AI_IDX_ENTRY_MAX_ITEMS})'
        for item in raw_list:
            token = str(item).strip()
            if not token:
                continue
            if len(token) > AI_IDX_ENTRY_MAX_TOKEN_LEN:
                return f'idxEntry.list contains an oversized token (max {AI_IDX_ENTRY_MAX_TOKEN_LEN})'
            if not token.isdigit():
                return 'idxEntry.list tokens must be numeric'
    return None

def inject_selection_block(content: str, block: str) -> str:
    block = (block or '').strip()
    if not block:
        return content
    marker = '[[CASE_CONTEXT]]'
    idx = content.find(marker)
    if idx == -1:
        trimmed = content.rstrip()
        if trimmed:
            return f'{trimmed}\n\n{block}'
        return block
    before = content[:idx].rstrip()
    after = content[idx:].lstrip()
    parts = []
    if before:
        parts.append(before)
    parts.append(block)
    if after:
        parts.append(after)
    return '\n\n'.join(parts)

def wrap_context_block(label: str, body: Optional[str]) -> str:
    trimmed = (body or '').strip()
    if not trimmed:
        return ''
    return f'[[{label}]]\n{trimmed}\n[[END_{label}]]'

def append_block_if_missing(content: str, label: str, block_body: Optional[str], *, replace: bool=False) -> str:
    block = wrap_context_block(label, block_body)
    working = content or ''
    if not block:
        return working
    has_existing = f'[[{label}]]' in working
    if replace and has_existing:
        pattern = re.compile(f'\\[\\[{label}\\]\\].*?\\[\\[END_{label}\\]\\]', re.DOTALL)
        working = pattern.sub('', working).strip()
        has_existing = False
    if not replace and has_existing:
        return working
    trimmed = working.rstrip()
    return trimmed + '\n\n' + block if trimmed else block

def _build_procedure_hint(user_text: str) -> Optional[str]:
    """If user mentions a known procedure, return a compact template block for the AI."""
    from blueprints.procedures import _procedures
    if not _procedures:
        return None
    text_lower = user_text.lower()
    matched = None
    for proc in _procedures:
        keywords = proc['name'].lower().split() + [proc.get('dallas_case_id', '')]
        if any((kw and kw in text_lower for kw in keywords if len(kw) > 3)):
            matched = proc
            break
    if not matched:
        return None
    steps_text = '\n'.join((f"  {s['step']}. [{s.get('protocol', '')}] {s.get('from', '')} -> {s.get('to', '')}: {s.get('description', '')[:60]}" for s in matched['steps'] if s.get('type') == 'message' and s.get('from')))
    return f"[[PROCEDURE_TEMPLATE]]\nRef: {matched['name']} ({matched.get('spec_ref', '')})\n{steps_text}\n[[END_PROCEDURE_TEMPLATE]]"

def build_llm_messages(history: List[Dict[str, str]], idx_entry: Dict[str, Any], selection: Optional[Dict[str, Any]]=None, context_blocks: Optional[Dict[str, Optional[str]]]=None, system_prompt: Optional[str]=None) -> List[Dict[str, str]]:
    messages: List[Dict[str, str]] = [{'role': 'system', 'content': system_prompt or LLM_ASSISTANT_PROMPT}]
    supported_block = None
    if idx_entry:
        public_map = idx_entry.get('public_map') or idx_entry.get('map', {})
        supported_block = '\n'.join(['[[SUPPORTED_MESSAGES]]', f"message_idx_list: {json.dumps(idx_entry.get('list', []))}", f'message_idx_map: {json.dumps(public_map, ensure_ascii=False)}', '[[END_SUPPORTED_MESSAGES]]'])
    selection_block = selection_to_prompt_block(selection)
    last_user_index = -1
    for idx, msg in enumerate(history):
        if msg.get('role') == 'user':
            last_user_index = idx
    for idx, msg in enumerate(history):
        role = msg.get('role')
        content = str(msg.get('content') or '')
        if role == 'user' and idx == last_user_index:
            if selection_block:
                content = inject_selection_block(content, selection_block)
            if supported_block:
                trimmed = content.rstrip()
                content = trimmed + '\n\n' + supported_block if trimmed else supported_block
            proc_hint = _build_procedure_hint(content)
            if proc_hint:
                content = content.rstrip() + '\n\n' + proc_hint
            if context_blocks:
                content = append_block_if_missing(content, 'CONTROL', context_blocks.get('control_json'))
                content = append_block_if_missing(content, 'SESSION_CONTEXT', context_blocks.get('session_summary'))
                content = append_block_if_missing(content, 'CASE_CONTEXT', context_blocks.get('case_context'), replace=True)
                content = append_block_if_missing(content, 'AI_PREVIEW_CONTEXT', context_blocks.get('preview_context'), replace=True)
                content = append_block_if_missing(content, 'ATTACHMENT_CASE_DRAFT', context_blocks.get('attachment_case_draft'))
                content = append_block_if_missing(content, 'HISTORY', context_blocks.get('history_summary'))
                content = append_block_if_missing(content, 'FOCUS_STEPS', context_blocks.get('focus_summary'))
                content = append_block_if_missing(content, 'FOCUS_IE', context_blocks.get('focus_ie'))
                content = append_block_if_missing(content, 'PROTOCOL_RULES', context_blocks.get('protocol_rules') or PROTOCOL_RULES_BLOCK)
                content = append_block_if_missing(content, 'STEP_SCHEMA_HINT', context_blocks.get('step_schema_hint') or STEP_SCHEMA_HINT_BLOCK, replace=True)
            else:
                content = append_block_if_missing(content, 'STEP_SCHEMA_HINT', STEP_SCHEMA_HINT_BLOCK, replace=True)
        messages.append({'role': role, 'content': content})
    return messages

def build_contextual_user_message(history: List[Dict[str, str]], idx_entry: Dict[str, Any], selection: Optional[Dict[str, Any]]=None, context_blocks: Optional[Dict[str, Optional[str]]]=None) -> Optional[str]:
    """Reuse the same context injection logic as build_llm_messages but return only the latest user content."""
    supported_block = None
    if idx_entry:
        public_map = idx_entry.get('public_map') or idx_entry.get('map', {})
        supported_block = '\n'.join(['[[SUPPORTED_MESSAGES]]', f"message_idx_list: {json.dumps(idx_entry.get('list', []))}", f'message_idx_map: {json.dumps(public_map, ensure_ascii=False)}', '[[END_SUPPORTED_MESSAGES]]'])
    selection_block = selection_to_prompt_block(selection)
    last_user_index = -1
    for idx, msg in enumerate(history):
        if msg.get('role') == 'user':
            last_user_index = idx
    if last_user_index == -1:
        return None
    content = str(history[last_user_index].get('content') or '')
    if selection_block:
        content = inject_selection_block(content, selection_block)
    if supported_block:
        trimmed = content.rstrip()
        content = trimmed + '\n\n' + supported_block if trimmed else supported_block
    if context_blocks:
        content = append_block_if_missing(content, 'CONTROL', context_blocks.get('control_json'))
        content = append_block_if_missing(content, 'SESSION_CONTEXT', context_blocks.get('session_summary'))
        content = append_block_if_missing(content, 'CASE_CONTEXT', context_blocks.get('case_context'), replace=True)
        content = append_block_if_missing(content, 'AI_PREVIEW_CONTEXT', context_blocks.get('preview_context'), replace=True)
        content = append_block_if_missing(content, 'ATTACHMENT_CASE_DRAFT', context_blocks.get('attachment_case_draft'))
        content = append_block_if_missing(content, 'HISTORY', context_blocks.get('history_summary'))
        content = append_block_if_missing(content, 'FOCUS_STEPS', context_blocks.get('focus_summary'))
        content = append_block_if_missing(content, 'FOCUS_IE', context_blocks.get('focus_ie'))
        content = append_block_if_missing(content, 'PROTOCOL_RULES', context_blocks.get('protocol_rules') or PROTOCOL_RULES_BLOCK)
        content = append_block_if_missing(content, 'STEP_SCHEMA_HINT', context_blocks.get('step_schema_hint') or STEP_SCHEMA_HINT_BLOCK, replace=True)
    return content or None

def safe_json_object_from_response(resp: Any) -> Optional[dict]:
    """Extract JSON object from forward_to_llm response."""
    try:
        if isinstance(resp, Response):
            if resp.status_code and resp.status_code != 200:
                return None
            text = resp.get_data(as_text=True)
            if not text:
                return None
            try:
                parsed = json.loads(text)
                if isinstance(parsed, dict):
                    return parsed
            except json.JSONDecodeError:
                return None
        elif isinstance(resp, tuple):
            return None
        elif isinstance(resp, dict):
            return resp
    except Exception:
        return None
    return None

def extract_json_payload(text: str) -> Optional[str]:
    if not text:
        return None
    fenced = None
    if '```' in text:
        match = re.search('```json([\\s\\S]*?)```', text, re.IGNORECASE)
        if match:
            fenced = match.group(1).strip()
    if fenced:
        return fenced
    trimmed = text.strip()
    if trimmed.startswith('{') and trimmed.endswith('}'):
        return trimmed
    first = trimmed.find('{')
    last = trimmed.rfind('}')
    if first != -1 and last > first:
        return trimmed[first:last + 1]
    return None

def call_llm_json(messages: List[Dict[str, str]], overrides: Optional[dict]) -> Optional[dict]:
    """Invoke upstream LLM with JSON response expectation and return parsed dict."""
    payload = {'messages': messages, 'temperature': 0.2, 'top_p': 1.0, 'response_format': {'type': 'json_object'}, 'stream': False}
    resp = forward_to_llm(payload, overrides, False)
    parsed_obj = safe_json_object_from_response(resp)
    if parsed_obj and 'choices' in parsed_obj:
        assistant_text = extract_assistant_text(parsed_obj)
        block = extract_json_payload(assistant_text)
        if block:
            try:
                parsed_obj = json.loads(block)
            except json.JSONDecodeError:
                parsed_obj = None
        else:
            parsed_obj = None
    return parsed_obj
FLOW_EDIT_CHANGE_KINDS = {'expand', 'shrink', 'refactor', 'replace_all', 'auto'}

def _extract_last_user_text(history: List[Dict[str, str]]) -> str:
    last_user = ''
    for msg in reversed(history or []):
        if (msg or {}).get('role') == 'user':
            last_user = str((msg or {}).get('content') or '')
            break
    return last_user.strip()

def _safe_parse_control_json(context_blocks: Optional[Dict[str, Optional[str]]]) -> Dict[str, Any]:
    if not isinstance(context_blocks, dict):
        return {}
    raw = context_blocks.get('control_json')
    if not isinstance(raw, str) or not raw.strip():
        return {}
    try:
        parsed = json.loads(raw)
        return parsed if isinstance(parsed, dict) else {}
    except Exception:
        return {}

def _normalize_flow_change_kind(value: Any) -> str:
    if isinstance(value, str):
        kind = value.strip()
        if kind in FLOW_EDIT_CHANGE_KINDS:
            return kind
    return 'auto'

def _is_flow_edit_intent(payload: Any) -> bool:
    if not isinstance(payload, dict):
        return False
    if not isinstance(payload.get('user_goal'), str) or not payload.get('user_goal').strip():
        return False
    change_kind = payload.get('change_kind')
    if not isinstance(change_kind, str):
        return False
    return change_kind.strip() in FLOW_EDIT_CHANGE_KINDS

def _coerce_router_payload_to_flow_intent(router_payload: Optional[Dict[str, Any]], history: List[Dict[str, str]], context_blocks: Optional[Dict[str, Optional[str]]]) -> Dict[str, Any]:
    """
    Convert the *global router* output schema into a minimal FlowEditIntent.
    This avoids passing the wrong schema into Editor/Critic (which expect FlowEditIntent).
    """
    router_payload = router_payload if isinstance(router_payload, dict) else {}
    control = _safe_parse_control_json(context_blocks)
    change_kind = _normalize_flow_change_kind(router_payload.get('change_kind') or control.get('user_change_hint') or control.get('expected_change'))
    edit_target = control.get('edit_target') or control.get('editTarget')
    target_scope = 'workspace_case' if edit_target == 'workspace' else 'current_draft'
    if change_kind == 'expand':
        may_remove_steps = False
        may_reorder_steps = False
    elif change_kind == 'shrink':
        may_remove_steps = True
        may_reorder_steps = False
    elif change_kind == 'refactor':
        may_remove_steps = False
        may_reorder_steps = True
    elif change_kind == 'replace_all':
        may_remove_steps = True
        may_reorder_steps = True
    else:
        may_remove_steps = False
        may_reorder_steps = False
    user_text = _extract_last_user_text(history)
    primary_intent = router_payload.get('primary_intent')
    if isinstance(primary_intent, str):
        primary_intent = primary_intent.strip()
    else:
        primary_intent = None
    if primary_intent == 'generate_case':
        prefix = 'Generate a complete signaling flow.'
    elif primary_intent in ('edit_case', 'optimize_ie'):
        prefix = 'Update the signaling flow.'
    else:
        prefix = ''
    if prefix and user_text:
        user_goal = f'{prefix} {user_text}'
    else:
        user_goal = user_text or prefix or 'Update the signaling flow.'
    clarifying = router_payload.get('clarifying_questions')
    if not isinstance(clarifying, list):
        clarifying = []
    clarifying_questions = [str(q).strip() for q in clarifying if str(q).strip()]
    confidence = router_payload.get('confidence')
    try:
        confidence_value = float(confidence)
    except (TypeError, ValueError):
        confidence_value = 0.65
    confidence_value = min(max(confidence_value, 0.0), 1.0)
    return {'user_goal': user_goal, 'change_kind': change_kind, 'must_preserve': [], 'may_remove_steps': bool(router_payload.get('may_remove_steps')) if 'may_remove_steps' in router_payload else may_remove_steps, 'may_reorder_steps': bool(router_payload.get('may_reorder_steps')) if 'may_reorder_steps' in router_payload else may_reorder_steps, 'target_scope': str(router_payload.get('target_scope') or target_scope), 'need_clarification': bool(router_payload.get('need_clarification')), 'clarifying_questions': clarifying_questions, 'confidence': confidence_value}

def run_three_stage_pipeline(history: List[Dict[str, str]], idx_entry: Dict[str, Any], selection: Optional[Dict[str, Any]], context_blocks: Dict[str, Optional[str]], overrides: Optional[dict], intent_payload: Optional[Dict[str, Any]]=None, *, two_stage_reuse: bool=False) -> Optional[Dict[str, Any]]:
    """
    Experimental Intent -> Editor -> Critic pipeline.
    Returns an Assistant-like payload (natural_language/full_flow_steps/etc.) or None on failure.
    """
    base_idx_entry = {} if two_stage_reuse else idx_entry
    user_content = build_contextual_user_message(history, base_idx_entry, selection, context_blocks)
    if not user_content:
        return None
    provided_payload = intent_payload if isinstance(intent_payload, dict) else None
    intent_json = None
    intent_source = None
    if _is_flow_edit_intent(provided_payload):
        intent_json = provided_payload
        intent_source = 'provided_flow_intent'
        append_ai_log({'stage': 'intent', 'messages': [], 'response': intent_json, 'source': intent_source})
    else:
        intent_messages = [{'role': 'system', 'content': INTENT_SYSTEM_PROMPT}, {'role': 'user', 'content': user_content}]
        intent_json = call_llm_json(intent_messages, overrides)
        intent_source = 'pipeline'
        append_ai_log({'stage': 'intent', 'messages': intent_messages, 'response': intent_json, 'source': intent_source})
        if not _is_flow_edit_intent(intent_json):
            intent_json = _coerce_router_payload_to_flow_intent(provided_payload, history, context_blocks)
            intent_source = 'synthetic'
            append_ai_log({'stage': 'intent', 'messages': [], 'response': intent_json, 'source': intent_source})
    if not isinstance(intent_json, dict) or not intent_json.get('change_kind'):
        return None
    if intent_json.get('need_clarification'):
        return {'meta': {'primary_intent': 'clarify', 'intents': ['clarify'], 'change_kind': intent_json.get('change_kind'), 'confidence': intent_json.get('confidence')}, 'natural_language': intent_json.get('ambiguity_explanation') if isinstance(intent_json.get('ambiguity_explanation'), str) else 'Clarification required.', 'clarifying_questions': intent_json.get('clarifying_questions') or [], 'intent_payload': intent_json}
    critic_feedback_block = None
    final_response = None
    preview_flow_steps: List[Any] = []
    max_attempts = 4
    for attempt in range(max_attempts):
        editor_user = append_block_if_missing(user_content, 'INTENT_JSON', json.dumps(intent_json, ensure_ascii=False), replace=True)
        editor_user = append_block_if_missing(editor_user, 'CURRENT_FULL_FLOW', context_blocks.get('preview_context') or context_blocks.get('case_context'))
        editor_user = append_block_if_missing(editor_user, 'CASE_CONTEXT', context_blocks.get('case_context'), replace=True)
        editor_user = append_block_if_missing(editor_user, 'AI_PREVIEW_CONTEXT', context_blocks.get('preview_context'), replace=True)
        if critic_feedback_block:
            editor_user = append_block_if_missing(editor_user, 'CRITIC_FEEDBACK', critic_feedback_block, replace=True)
        editor_system_prompt = EDITOR_KEY_ONLY_SYSTEM_PROMPT if two_stage_reuse else EDITOR_SYSTEM_PROMPT
        editor_messages = [{'role': 'system', 'content': editor_system_prompt}, {'role': 'user', 'content': editor_user}]
        editor_json = call_llm_json(editor_messages, overrides)
        append_ai_log({'stage': 'editor', 'messages': editor_messages, 'response': editor_json})
        if not isinstance(editor_json, dict):
            if attempt < max_attempts - 1:
                critic_feedback_block = json.dumps({'verdict': 'reject', 'reasons': ['editor_output_not_valid_json'], 'user_facing_explanation': 'Editor output must be a single JSON object (no markdown/code fences).', 'clarifying_questions': []}, ensure_ascii=False)
                continue
            return None
        editor_meta = editor_json.get('meta') if isinstance(editor_json, dict) else None
        if isinstance(editor_meta, dict) and editor_meta.get('primary_intent') == 'clarify':
            return {'meta': {'primary_intent': 'clarify', 'intents': ['clarify'], 'change_kind': editor_meta.get('change_kind'), 'confidence': editor_meta.get('confidence')}, 'natural_language': editor_json.get('natural_language') or editor_json.get('naturalLanguage') or 'Clarification required.', 'clarifying_questions': editor_json.get('clarifying_questions') or editor_json.get('clarifyingQuestions') or [], 'intent_payload': intent_json}
        full_flow = editor_json.get('full_flow_steps') or []
        if not isinstance(full_flow, list):
            full_flow = []
        preview_flow_steps = full_flow
        critic_user = append_block_if_missing(user_content, 'INTENT_JSON', json.dumps(intent_json, ensure_ascii=False), replace=True)
        critic_user = append_block_if_missing(critic_user, 'OLD_FLOW', context_blocks.get('preview_context') or '')
        critic_user = append_block_if_missing(critic_user, 'NEW_FLOW', json.dumps(full_flow, ensure_ascii=False))
        critic_messages = [{'role': 'system', 'content': CRITIC_SYSTEM_PROMPT}, {'role': 'user', 'content': critic_user}]
        critic_json = call_llm_json(critic_messages, overrides)
        append_ai_log({'stage': 'critic', 'messages': critic_messages, 'response': critic_json})

        def validate_flow_steps(flow: List[Dict[str, Any]]) -> List[str]:
            issues: List[str] = []
            for idx, step in enumerate(flow or []):
                mk = step.get('message_key') or step.get('messageKey')
                if not isinstance(mk, dict):
                    continue
                proto = (mk.get('protocol') or '').upper()
                if proto == 'PFCP':
                    pfcp_block = mk.get('pfcp') if isinstance(mk.get('pfcp'), dict) else {}
                    if not mk.get('pfcp_msg_type'):
                        pfcp_type = mk.get('pfcp_message_type') or pfcp_block.get('message_type') or pfcp_block.get('msg_type') or pfcp_block.get('msgType') or pfcp_block.get('messageType') or pfcp_block.get('message_type_code')
                        if pfcp_type:
                            mk['pfcp_msg_type'] = pfcp_type
                if proto == 'SIP':
                    try:
                        sip = mk.get('sip') if isinstance(mk.get('sip'), dict) else {}
                        msg_type = str(mk.get('type') or '').lower()
                        status = str(sip.get('status') or '').strip()
                        cseq_method = str(sip.get('cseq_method') or sip.get('cseqMethod') or '').strip().upper()
                        if msg_type == 'response' and status and cseq_method and isinstance(mk.get('message'), str):
                            msg = str(mk.get('message') or '')
                            mk['message'] = f'{status}_{cseq_method}'
                    except Exception:
                        pass
                if not mk.get('message'):
                    name = build_http_message_name_from_key(mk)
                    if name:
                        mk['message'] = name
                    else:
                        op = mk.get('operation')
                        if op:
                            mk['message'] = op
                        else:
                            issues.append(f'step_{idx + 1}: message_key missing message')
                            continue
                try:
                    normalized_key = normalize_message_key_payload(mk)
                    built = build_message_id_from_key(normalized_key)
                except Exception as exc:
                    issues.append(f'step_{idx + 1}: {exc}')
                    continue
                validation = built.get('validation') or {}
                if not validation.get('ok'):
                    errors = validation.get('errors') or []
                    issues.append(f"step_{idx + 1}: {', '.join(errors)}")
            context_issues, _ = validate_flow_context(flow or [], idx_entry)
            if context_issues:
                issues.extend(context_issues)
            return issues
        flow_steps = full_flow
        critic_notes = None
        clarifying_questions = None
        retry_requested = False
        if isinstance(critic_json, dict):
            verdict = critic_json.get('verdict')
            if verdict == 'reject':
                clarifying_questions = critic_json.get('clarifying_questions')
                critic_notes = critic_json.get('user_facing_explanation') or critic_json.get('reasons')
                if attempt < max_attempts - 1:
                    feedback_payload = {'verdict': verdict, 'reasons': critic_json.get('reasons'), 'user_facing_explanation': critic_notes, 'clarifying_questions': clarifying_questions}
                    critic_feedback_block = json.dumps(feedback_payload, ensure_ascii=False)
                    retry_requested = True
                else:
                    flow_steps = []
            if verdict == 'auto_fix' and critic_json.get('fixed_full_flow_steps'):
                flow_steps = critic_json.get('fixed_full_flow_steps') or flow_steps
                if isinstance(flow_steps, list) and flow_steps:
                    preview_flow_steps = flow_steps
            if critic_notes is None:
                critic_notes = critic_json.get('user_facing_explanation') or critic_json.get('reasons')
        if retry_requested:
            continue
        validation_issues = validate_flow_steps(flow_steps)
        if validation_issues:
            if attempt < max_attempts - 1:
                feedback_payload = {'verdict': 'reject', 'reasons': (critic_json.get('reasons') if isinstance(critic_json, dict) else []) + validation_issues, 'user_facing_explanation': critic_notes or 'Flow rejected due to message_key validation failures.', 'clarifying_questions': clarifying_questions or ['Please provide complete message_key fields (family/protocol/message/type/from/to).', 'For HTTP/SBI, include interface and http.method or http.status.', 'For HTTP/SBI, ensure each response appears after a prior request (with reversed from/to).', "For SIP responses, include the transaction method; canonical message is '<status>_<METHOD>' (e.g. 200_INVITE). Status-only like '200-OK' is invalid."]}
                critic_feedback_block = json.dumps(feedback_payload, ensure_ascii=False)
                retry_requested = True
                continue
            critic_json = critic_json or {}
            critic_json['verdict'] = 'reject'
            critic_json['reasons'] = (critic_json.get('reasons') or []) + validation_issues
            critic_notes = critic_notes or 'Flow rejected due to message_key validation failures.'
            clarifying_questions = clarifying_questions or ['Please provide complete message_key fields (family/protocol/message/type/from/to).', 'For HTTP/SBI, include interface and http.method or http.status.', 'For HTTP/SBI, ensure each response appears after a prior request (with reversed from/to).', "For SIP responses, include the transaction method; canonical message is '<status>_<METHOD>' (e.g. 200_INVITE). Status-only like '200-OK' is invalid."]
            if isinstance(flow_steps, list) and flow_steps:
                preview_flow_steps = flow_steps
            flow_steps = []
        reuse_token = None
        reuse_meta = None
        reuse_errors: List[Dict[str, Any]] = []
        if two_stage_reuse and isinstance(flow_steps, list) and flow_steps:
            try:
                reuse_token, reuse_idx_entry = issue_idx_token_for_flow_draft(flow_steps)
                reuse_map = reuse_idx_entry.get('map') if isinstance(reuse_idx_entry, dict) else None
                if isinstance(reuse_map, dict) and reuse_map:
                    public_map = reuse_idx_entry.get('public_map') or reuse_map
                    supported_block = '\n'.join(['[[SUPPORTED_MESSAGES]]', f"message_idx_list: {json.dumps(reuse_idx_entry.get('list', []))}", f'message_idx_map: {json.dumps(public_map, ensure_ascii=False)}', '[[END_SUPPORTED_MESSAGES]]'])

                    def _run_reuse_attempt(attempt_index: int, errors: List[Dict[str, Any]]) -> Optional[List[Any]]:
                        reuse_user = 'Run a reuse pass over the draft flow.\n'
                        reuse_user = append_block_if_missing(reuse_user, 'DRAFT_FULL_FLOW', json.dumps(flow_steps, ensure_ascii=False), replace=True)
                        if errors:
                            reuse_user = append_block_if_missing(reuse_user, 'REUSE_ERRORS', json.dumps(errors, ensure_ascii=False, indent=2), replace=True)
                        reuse_user = (reuse_user.rstrip() + '\n\n' + supported_block).strip()
                        reuse_user = append_block_if_missing(reuse_user, 'PROTOCOL_RULES', context_blocks.get('protocol_rules') or PROTOCOL_RULES_BLOCK)
                        reuse_user = append_block_if_missing(reuse_user, 'STEP_SCHEMA_HINT', context_blocks.get('step_schema_hint') or STEP_SCHEMA_HINT_BLOCK, replace=True)
                        reuse_messages = [{'role': 'system', 'content': PROCEDURE_REUSE_SYSTEM_PROMPT}, {'role': 'user', 'content': reuse_user}]
                        reuse_json = call_llm_json(reuse_messages, overrides)
                        append_ai_log({'stage': 'reuse', 'attempt': attempt_index + 1, 'messages': reuse_messages, 'response': reuse_json})
                        reuse_flow = reuse_json.get('full_flow_steps') if isinstance(reuse_json, dict) else None
                        return reuse_flow if isinstance(reuse_flow, list) else None

                    def _validate_reuse_flow(candidate: List[Any]) -> Tuple[bool, List[Any], List[Dict[str, Any]]]:
                        """
                        Validate the reuse pass output strictly:
                        - step count must match
                        - if message_idx present: token must be in idxEntry.map AND message_key must be absent
                        - if message_idx absent: message_key must be present (dict) AND message_idx absent
                        """
                        errors: List[Dict[str, Any]] = []
                        if len(candidate) != len(flow_steps):
                            errors.append({'code': 'length_mismatch', 'expected': len(flow_steps), 'got': len(candidate)})
                            return (False, flow_steps, errors)
                        sanitized: List[Any] = []
                        for step_index, step in enumerate(candidate):
                            if not isinstance(step, dict):
                                errors.append({'code': 'step_not_object', 'step': step_index + 1})
                                sanitized.append(step)
                                continue
                            midx = step.get('message_idx')
                            if midx is None:
                                midx = step.get('messageIdx')
                            mk = step.get('message_key') or step.get('messageKey')
                            if midx is not None and mk is not None:
                                errors.append({'code': 'both_selectors', 'step': step_index + 1})
                                sanitized.append(step)
                                continue
                            if midx is not None:
                                token = str(midx).strip()
                                if not token or token not in reuse_map:
                                    errors.append({'code': 'invalid_message_idx', 'step': step_index + 1, 'message_idx': str(midx)})
                                    sanitized.append(step)
                                    continue
                                step.pop('message_key', None)
                                step.pop('messageKey', None)
                                step['message_idx'] = token
                                step.pop('messageIdx', None)
                                sanitized.append(step)
                                continue
                            if not isinstance(mk, dict):
                                errors.append({'code': 'missing_message_key', 'step': step_index + 1})
                                sanitized.append(step)
                                continue
                            step.pop('message_idx', None)
                            step.pop('messageIdx', None)
                            sanitized.append(step)
                        return (len(errors) == 0, sanitized, errors)
                    max_reuse_attempts = 2
                    reuse_candidate = None
                    reuse_errors = []
                    for attempt_index in range(max_reuse_attempts):
                        reuse_flow = _run_reuse_attempt(attempt_index, reuse_errors)
                        if not isinstance(reuse_flow, list):
                            reuse_errors = [{'code': 'missing_full_flow_steps'}]
                            continue
                        ok, sanitized_flow, reuse_errors = _validate_reuse_flow(reuse_flow)
                        if ok:
                            reuse_candidate = sanitized_flow
                            break
                    if reuse_candidate is not None:
                        flow_steps = reuse_candidate
                        preview_flow_steps = flow_steps
                        try:
                            steps_with_idx = 0
                            steps_with_key = 0
                            for step in flow_steps:
                                if not isinstance(step, dict):
                                    continue
                                if step.get('message_idx') is not None or step.get('messageIdx') is not None:
                                    steps_with_idx += 1
                                elif isinstance(step.get('message_key') or step.get('messageKey'), dict):
                                    steps_with_key += 1
                            reuse_meta = {'enabled': True, 'mode': 'draft', 'idx_entry_count': len(reuse_map), 'steps_total': len(flow_steps), 'steps_with_idx': steps_with_idx, 'steps_with_key': steps_with_key}
                        except Exception:
                            reuse_meta = {'enabled': True, 'mode': 'draft', 'idx_entry_count': len(reuse_map)}
                    else:
                        meta = editor_json.get('meta') if isinstance(editor_json, dict) else {}
                        try:
                            meta = dict(meta) if isinstance(meta, dict) else {}
                        except Exception:
                            meta = {}
                        meta['reuse_pass'] = {'enabled': True, 'mode': 'draft', 'failed': True, 'errors': reuse_errors}
                        editor_json['meta'] = meta
                        preview_flow_steps = full_flow
                        flow_steps = []
            except Exception:
                reuse_token = None
        final_response = {'meta': editor_json.get('meta') or {}, 'natural_language': editor_json.get('natural_language') or editor_json.get('naturalLanguage') or '', 'full_flow_steps': flow_steps, 'preview_full_flow_steps': preview_flow_steps, 'change_summary': editor_json.get('change_summary'), 'ie_suggestions': editor_json.get('ie_suggestions') or editor_json.get('ieSuggestions') or [], 'clarifying_questions': clarifying_questions or editor_json.get('clarifying_questions') or editor_json.get('clarifyingQuestions') or [], 'critic_verdict': critic_json, 'critic_notes': critic_notes}
        try:
            meta = final_response.get('meta') if isinstance(final_response.get('meta'), dict) else {}
            reuse_pass = meta.get('reuse_pass') if isinstance(meta, dict) else None
            if isinstance(reuse_pass, dict) and reuse_pass.get('failed'):
                diags = final_response.get('diagnostics')
                if not isinstance(diags, list):
                    diags = []
                for err in reuse_pass.get('errors') or []:
                    diags.append({'id': None, 'severity': 'error', 'title': 'Reuse pass failed', 'description': json.dumps(err, ensure_ascii=False), 'related_step_ids': [], 'related_ie_ids': []})
                final_response['diagnostics'] = diags
                if not isinstance(final_response.get('clarifying_questions'), list) or not final_response.get('clarifying_questions'):
                    final_response['clarifying_questions'] = ['Reuse pass failed: message_idx must be selected from [[SUPPORTED_MESSAGES]] only. Please retry generation.']
        except Exception:
            pass
        if reuse_token:
            final_response['supportToken'] = reuse_token
            try:
                meta = final_response.get('meta') if isinstance(final_response.get('meta'), dict) else {}
                if isinstance(meta, dict) and isinstance(meta.get('reuse_pass'), dict) and meta.get('reuse_pass', {}).get('failed'):
                    final_response['meta'] = meta
                else:
                    meta['reuse_pass'] = reuse_meta or {'enabled': True, 'mode': 'draft'}
                    final_response['meta'] = meta
            except Exception:
                pass
        break
    return final_response

def extract_ids_from_text(text: str, key: str='message_ids') -> List[str]:
    pattern = f'"{re.escape(key)}"\\s*:\\s*\\[([^\\]]+)\\]'
    match = re.search(pattern, text or '', re.IGNORECASE)
    if not match:
        return []
    tokens = (token.strip().strip('"\'') for token in match.group(1).split(','))
    return [token for token in tokens if token]

def resolve_ids_from_idx(idx_values: List[str], idx_entry: Dict[str, Any]) -> List[str]:
    mapping = idx_entry.get('map', {})
    resolved = []
    for idx_value in idx_values:
        mid = mapping.get(str(idx_value))
        if mid:
            resolved.append(mid)
    return resolved

def extract_steps_from_text(text: str, idx_entry: Dict[str, Any]) -> List[Dict[str, Any]]:
    block = extract_json_payload(text)
    ids: List[str] = []
    if block:
        try:
            parsed = json.loads(block)
            if isinstance(parsed.get('message_idx'), list):
                ids = resolve_ids_from_idx(parsed['message_idx'], idx_entry)
            elif isinstance(parsed.get('message_ids'), list):
                ids = [str(v) for v in parsed['message_ids']]
        except json.JSONDecodeError:
            ids = []
    if not ids:
        idx_tokens = extract_ids_from_text(text, 'message_idx')
        if idx_tokens:
            ids = resolve_ids_from_idx(idx_tokens, idx_entry)
        else:
            ids = extract_ids_from_text(text, 'message_ids')
    return build_steps_from_ids(ids)

def resolve_message_id(value: Any, idx_entry: Dict[str, Any]) -> Optional[str]:
    if value is None:
        return None
    mapping = idx_entry.get('map', {})
    key = str(value)
    if key in mapping:
        return mapping[key]
    return key

def apply_ie_overrides(step: Dict[str, Any], overrides: Dict[str, Any]):
    if not overrides or 'ie_values' not in step:
        return

    def coerce_value(value: Any) -> str:
        if value is None:
            return ''
        return str(value)
    by_node: Dict[str, str] = {}
    by_path: Dict[str, str] = {}
    by_label: Dict[str, str] = {}
    for label, raw in overrides.items():
        target_value = None
        target_node = None
        target_path = None
        if isinstance(raw, dict):
            target_value = raw.get('value')
            target_node = raw.get('node_id') or raw.get('nodeId')
            target_path = normalize_path_key(raw.get('path') or raw.get('ie_path') or raw.get('iePath'))
        else:
            target_value = raw
        if target_value is None and raw is None:
            target_value = ''
        if target_node:
            by_node[str(target_node)] = coerce_value(target_value)
        if target_path:
            by_path[target_path] = coerce_value(target_value)
        if label is not None:
            by_label[str(label)] = coerce_value(target_value)
    if not (by_node or by_path or by_label):
        return
    for entry in step.get('ie_values', []):
        node_id = entry.get('node_id') or entry.get('nodeId')
        if node_id and node_id in by_node:
            entry['value'] = by_node[node_id]
            continue
        path_key = normalize_path_key(entry.get('path'))
        if path_key and path_key in by_path:
            entry['value'] = by_path[path_key]
            continue
        key = entry.get('key')
        if key and key in by_label:
            entry['value'] = by_label[key]

def build_steps_from_unified(raw_steps: List[Any], idx_entry: Dict[str, Any], force_message_key_only: bool=False) -> List[Dict[str, Any]]:
    steps: List[Dict[str, Any]] = []
    mapping = idx_entry.get('map', {}) if isinstance(idx_entry, dict) else {}
    reverse_mapping = {str(mid): str(idx) for idx, mid in mapping.items()} if mapping else {}

    def _maybe_extend_idx_entry_for_existing(mid_value: str) -> Optional[str]:
        """
        Deterministic gate: if a step's message_key resolves to an existing message_id in the library
        but is not present in idxEntry (top-K miss), allocate a new token and reuse it.
        """
        if force_message_key_only:
            return None
        if not isinstance(idx_entry, dict):
            return None
        mid_str = str(mid_value or '').strip()
        if not mid_str:
            return None
        existing_msg = MESSAGE_LOOKUP.get(mid_str)
        if not isinstance(existing_msg, dict):
            return None
        src = str(existing_msg.get('source') or '').strip().lower()
        if src == 'custom' or _doc_status_lower(existing_msg) == 'stub':
            return None
        existing = reverse_mapping.get(mid_str)
        if existing:
            return existing
        idx_map = idx_entry.get('map')
        idx_list = idx_entry.get('list')
        public_map = idx_entry.get('public_map')
        if not isinstance(idx_map, dict):
            idx_map = {}
            idx_entry['map'] = idx_map
        if not isinstance(public_map, dict):
            public_map = {}
            idx_entry['public_map'] = public_map
        if not isinstance(idx_list, list):
            idx_list = []
            idx_entry['list'] = idx_list
        if len(idx_map) >= int(AI_IDX_ENTRY_MAX_ITEMS or 0):
            return None
        max_token = 0
        for k in idx_map.keys():
            try:
                max_token = max(max_token, int(str(k)))
            except Exception:
                continue
        token = str(max_token + 1)
        idx_map[token] = mid_str
        public_map[token] = _build_public_idx_entry(MESSAGE_LOOKUP.get(mid_str)) if isinstance(MESSAGE_LOOKUP.get(mid_str), dict) else {'label': mid_str}
        idx_list.append(token)
        try:
            idx_entry['list'] = sorted(list(dict.fromkeys([str(x) for x in idx_list if str(x).strip()])), key=lambda x: int(x))
        except Exception:
            idx_entry['list'] = list(dict.fromkeys([str(x) for x in idx_list if str(x).strip()]))
        reverse_mapping[mid_str] = token
        mapping[token] = mid_str
        return token
    for raw in raw_steps:
        source_override = None
        target_override = None
        is_new = False
        idx_value = None
        legacy_id_value = None
        validation = None
        message_key = None
        canonical_src = None
        canonical_dst = None
        mid = None
        if isinstance(raw, str):
            mid_candidate = resolve_message_id(raw, idx_entry)
            mid = mid_candidate if mid_candidate in MESSAGE_LOOKUP else None
            overrides = {}
        elif isinstance(raw, dict):
            overrides = raw.get('ie_overrides') or raw.get('ieValues') or {}
            source_override = raw.get('source_node') or raw.get('sourceNode') or raw.get('src')
            target_override = raw.get('target_node') or raw.get('targetNode') or raw.get('dst')
            src_node_hint = raw.get('srcNode') or raw.get('source_node') or raw.get('sourceNode') or raw.get('from')
            dst_node_hint = raw.get('dstNode') or raw.get('target_node') or raw.get('targetNode') or raw.get('to')
            src_alias = raw.get('src')
            dst_alias = raw.get('dst')
            message_key_raw = raw.get('message_key') or raw.get('messageKey')
            if isinstance(message_key_raw, dict):
                message_key = normalize_message_key_payload(message_key_raw, src_node=src_node_hint, dst_node=dst_node_hint, src_alias=src_alias, dst_alias=dst_alias)
            idx_value = raw.get('message_idx')
            if idx_value is None:
                idx_value = raw.get('messageIdx')
            if isinstance(idx_value, list) and idx_value:
                idx_value = idx_value[0]
            legacy_id_value = raw.get('message_id') or raw.get('id')
            canonical_src = (message_key.get('from') if message_key else None) or src_node_hint
            canonical_dst = (message_key.get('to') if message_key else None) or dst_node_hint
            if idx_value is not None:
                idx_token = str(idx_value).strip()
                resolved = mapping.get(idx_token)
                if resolved:
                    mid = resolved
                    is_new = False
                    idx_value = None if force_message_key_only else idx_token
                    if not force_message_key_only:
                        message_key = None
                else:
                    mid = None
                    idx_value = None
            if mid is None and message_key:
                try:
                    built = build_message_id_from_key(message_key)
                    mid = built.get('message_id')
                    validation = built.get('validation')
                    parts = built.get('parts') or {}
                    canonical_src = parts.get('src') or canonical_src
                    canonical_dst = parts.get('dst') or canonical_dst
                    if not force_message_key_only:
                        mapped_idx = reverse_mapping.get(str(mid)) if mid else None
                        if not mapped_idx and mid:
                            mapped_idx = _maybe_extend_idx_entry_for_existing(str(mid))
                        if mapped_idx:
                            idx_value = mapped_idx
                            message_key = None
                            is_new = False
                        else:
                            is_new = True
                    else:
                        is_new = True
                except Exception as exc:
                    mid = None
                    validation = {'ok': False, 'errors': [str(exc)], 'warnings': [], 'normalized_id': None, 'parts': None}
            elif mid is None and legacy_id_value:
                legacy_mid = resolve_message_id(legacy_id_value, idx_entry)
                mid = legacy_mid if legacy_mid in MESSAGE_LOOKUP else None
            if not force_message_key_only:
                if mid and (idx_value is None or not str(idx_value).strip()):
                    mapped_idx = reverse_mapping.get(str(mid))
                    if mapped_idx:
                        idx_value = mapped_idx
                        message_key = None
                        is_new = False
            if force_message_key_only:
                idx_value = None
                if not message_key:
                    parts = parse_message_id(str(mid))
                    if isinstance(parts, dict):
                        derived_key = {'family': parts.get('family'), 'protocol': parts.get('protocol'), 'message': parts.get('message'), 'from': parts.get('src'), 'to': parts.get('dst'), 'release': parts.get('release'), 'srcNode': parts.get('src'), 'dstNode': parts.get('dst')}
                        message_key = normalize_message_key_payload(derived_key, src_node=parts.get('src'), dst_node=parts.get('dst'), src_alias=None, dst_alias=None)
            is_new = is_new or bool(raw.get('is_new_message') or raw.get('isNewMessage'))
        else:
            continue
        if not mid:
            continue
        step = build_generated_step(mid)
        if not step:
            continue
        step['message_id'] = mid
        step['messageId'] = mid
        if force_message_key_only:
            step.pop('message_idx', None)
            step.pop('messageIdx', None)
        apply_ie_overrides(step, overrides if isinstance(overrides, dict) else {})
        if source_override:
            step['src'] = str(source_override)
        if target_override:
            step['dst'] = str(target_override)
        if canonical_src:
            step['srcNode'] = str(canonical_src)
        if canonical_dst:
            step['dstNode'] = str(canonical_dst)
        if not force_message_key_only and idx_value is not None and isinstance(idx_value, str) and idx_value.strip():
            step['message_idx'] = idx_value.strip()
        if message_key:
            step['message_key'] = message_key
            step['messageKey'] = message_key
        if is_new or step.get('source') == 'ai_stub':
            step['is_new_message'] = True
            validation = validation or validate_message_id(mid, raw if isinstance(raw, dict) else None)
            if not validation.get('ok'):
                step['doc_status'] = 'stub_invalid'
                step['validation_errors'] = validation.get('errors', [])
        steps.append(step)
    return steps

def build_preview_steps_from_raw(raw_steps: List[Any], idx_entry: Dict[str, Any]) -> List[Dict[str, Any]]:
    """
    Build a display-first step list that preserves ordering and keeps invalid/unresolvable steps.

    This is intended for the AI preview UI only. The client must block "Apply to workspace"
    when any preview step has applyable=false.
    """
    steps: List[Dict[str, Any]] = []
    mapping = idx_entry.get('map', {}) if isinstance(idx_entry, dict) else {}
    reverse_mapping = {str(mid): str(idx) for idx, mid in mapping.items()} if mapping else {}

    def coerce_idx(value: Any) -> Optional[str]:
        if value is None:
            return None
        if isinstance(value, list):
            value = value[0] if value else None
        if value is None:
            return None
        token = str(value).strip()
        return token or None
    for index, raw in enumerate(raw_steps or [], start=1):
        fallback_id = f'preview-step-{index}'
        applyable = False
        validation_errors: List[str] = []
        source_override = None
        target_override = None
        canonical_src = None
        canonical_dst = None
        resolved_mid: Optional[str] = None
        idx_value: Optional[str] = None
        message_key: Optional[Dict[str, Any]] = None
        overrides: Dict[str, Any] = {}
        if isinstance(raw, str):
            mid_candidate = resolve_message_id(raw, idx_entry)
            if mid_candidate and mid_candidate in MESSAGE_LOOKUP:
                resolved_mid = mid_candidate
                applyable = True
            else:
                validation_errors.append('unresolvable_message_id')
        elif isinstance(raw, dict):
            overrides = raw.get('ie_overrides') or raw.get('ieValues') or {}
            source_override = raw.get('source_node') or raw.get('sourceNode') or raw.get('src')
            target_override = raw.get('target_node') or raw.get('targetNode') or raw.get('dst')
            src_node_hint = raw.get('srcNode') or raw.get('source_node') or raw.get('sourceNode') or raw.get('from')
            dst_node_hint = raw.get('dstNode') or raw.get('target_node') or raw.get('targetNode') or raw.get('to')
            src_alias = raw.get('src')
            dst_alias = raw.get('dst')
            mk_raw = raw.get('message_key') or raw.get('messageKey')
            if isinstance(mk_raw, dict):
                message_key = normalize_message_key_payload(mk_raw, src_node=src_node_hint, dst_node=dst_node_hint, src_alias=src_alias, dst_alias=dst_alias)
                if not message_key.get('message'):
                    auto_name = build_http_message_name_from_key(message_key)
                    if auto_name:
                        message_key['message'] = auto_name
                if not message_key.get('type'):
                    inferred = infer_message_key_type(message_key)
                    if inferred:
                        message_key['type'] = inferred
            idx_value = coerce_idx(raw.get('message_idx') if raw.get('message_idx') is not None else raw.get('messageIdx'))
            canonical_src = (message_key.get('from') if message_key else None) or src_node_hint
            canonical_dst = (message_key.get('to') if message_key else None) or dst_node_hint
            if idx_value:
                resolved_mid = mapping.get(idx_value)
                if resolved_mid:
                    applyable = True
                    message_key = None
                else:
                    resolved_mid = None
                    if not message_key:
                        validation_errors.append(f'unsupported_message_idx:{idx_value}')
            if resolved_mid is None and message_key:
                try:
                    built = build_message_id_from_key(message_key)
                    resolved_mid = built.get('message_id')
                    validation = built.get('validation') or {}
                    applyable = bool(resolved_mid) and bool(validation.get('ok'))
                    if not applyable:
                        errs = validation.get('errors') or []
                        if isinstance(errs, list):
                            validation_errors.extend([str(e) for e in errs if e is not None])
                    parts = built.get('parts') or {}
                    canonical_src = parts.get('src') or canonical_src
                    canonical_dst = parts.get('dst') or canonical_dst
                    mapped_idx = reverse_mapping.get(str(resolved_mid)) if resolved_mid else None
                    if mapped_idx and applyable:
                        idx_value = mapped_idx
                        message_key = None
                except Exception as exc:
                    resolved_mid = None
                    applyable = False
                    validation_errors.append(str(exc))
        else:
            validation_errors.append('invalid_step_shape')
        step = build_generated_step(resolved_mid) if resolved_mid else {'id': fallback_id, 'label': fallback_id, 'protocol': 'Unknown', 'src': 'Unknown', 'dst': 'Unknown', 'summary': '', 'ie_values': [], 'source': 'ai_stub', 'doc_status': 'preview_only'}
        if not resolved_mid:
            step['id'] = fallback_id
        if resolved_mid:
            step['message_id'] = resolved_mid
            step['messageId'] = resolved_mid
        apply_ie_overrides(step, overrides if isinstance(overrides, dict) else {})
        if source_override:
            step['src'] = str(source_override)
        if target_override:
            step['dst'] = str(target_override)
        if canonical_src:
            step['srcNode'] = str(canonical_src)
        if canonical_dst:
            step['dstNode'] = str(canonical_dst)
        if idx_value:
            step['message_idx'] = idx_value
            step['messageIdx'] = idx_value
        if message_key:
            step['message_key'] = message_key
            step['messageKey'] = message_key
        if resolved_mid:
            exists = ai_engine.get_message(resolved_mid) is not None
            if not exists:
                step['is_new_message'] = True
                step['isNewMessage'] = True
        step['applyable'] = bool(applyable)
        if validation_errors:
            step['validation_errors'] = validation_errors
            step['doc_status'] = 'stub_invalid' if resolved_mid else 'preview_only'
        steps.append(step)
    _, context_errors = validate_flow_context(raw_steps or [], idx_entry)
    if context_errors:
        for step_index, errors in context_errors.items():
            if step_index < 0 or step_index >= len(steps):
                continue
            step = steps[step_index]
            step['applyable'] = False
            existing = step.get('validation_errors')
            if not isinstance(existing, list):
                existing = []
            for err in errors:
                if err and err not in existing:
                    existing.append(err)
            if existing:
                step['validation_errors'] = existing
    return steps

def parse_unified_payload(text: str, idx_entry: Dict[str, Any], *, force_message_key_only: bool=False) -> Optional[Dict[str, Any]]:
    block = extract_json_payload(text)
    if not block:
        return None
    try:
        parsed = json.loads(block)
    except json.JSONDecodeError:
        return None
    raw_meta = parsed.get('meta') if isinstance(parsed.get('meta'), dict) else {}
    meta_payload = dict(raw_meta)
    core_intents: List[str] = []
    meta_intents = meta_payload.get('intents')
    if isinstance(meta_intents, (list, tuple)):
        for entry in meta_intents:
            if isinstance(entry, str):
                trimmed = entry.strip()
                if trimmed:
                    core_intents.append(trimmed)
    primary_core_intent = meta_payload.get('primary_intent')
    if not primary_core_intent and core_intents:
        primary_core_intent = core_intents[0]
    confidence_value = meta_payload.get('confidence')
    legacy_intent = map_core_intent_to_legacy(primary_core_intent) or normalize_intent(parsed.get('intent'))
    notes = parsed.get('natural_language') or parsed.get('notes') or parsed.get('content') or ''
    meta_payload['core_intents'] = core_intents
    meta_payload['primary_core_intent'] = primary_core_intent
    if confidence_value is not None:
        try:
            meta_payload['intent_confidence'] = float(confidence_value)
        except (TypeError, ValueError):
            pass
    meta_payload['raw_intent'] = meta_payload.get('raw_intent') or primary_core_intent or parsed.get('intent')
    clarifying_questions_payload = parsed.get('clarifying_questions') or parsed.get('clarifyingQuestions')
    clarifying_questions: List[str] = []
    if isinstance(clarifying_questions_payload, (list, tuple)):
        for question in clarifying_questions_payload:
            if isinstance(question, str):
                trimmed = question.strip()
                if trimmed:
                    clarifying_questions.append(trimmed)
    meta_payload['clarifying_questions'] = clarifying_questions
    result: Dict[str, Any] = {'intent': legacy_intent, 'content': notes, 'notes': notes, 'natural_language': notes, 'test_case_steps': [], 'diagnostics': [], 'ie_suggestions': [], 'reference_flow': [], 'clarifyingQuestions': clarifying_questions, 'clarificationOptions': [], 'followups': [], 'explanations': [], 'meta': meta_payload}
    raw_steps = parsed.get('test_case_steps') or []
    raw_steps_list = raw_steps if isinstance(raw_steps, list) else []
    unknown_idx: List[str] = []
    idx_map = idx_entry.get('map', {}) if isinstance(idx_entry, dict) else {}
    if raw_steps_list and idx_map:
        for raw in raw_steps_list:
            if not isinstance(raw, dict):
                continue
            idx_val = raw.get('message_idx')
            if idx_val is None:
                idx_val = raw.get('messageIdx')
            if isinstance(idx_val, list) and idx_val:
                idx_val = idx_val[0]
            if idx_val is None:
                continue
            token = str(idx_val).strip()
            if token and token not in idx_map:
                unknown_idx.append(token)
    result['preview_test_case_steps'] = build_preview_steps_from_raw(raw_steps_list, idx_entry) if raw_steps_list else []
    steps = build_steps_from_unified(raw_steps_list, idx_entry, force_message_key_only=force_message_key_only)
    result['test_case_steps'] = steps
    raw_full_flow = parsed.get('full_flow_steps') or []
    raw_full_flow_list = raw_full_flow if isinstance(raw_full_flow, list) else []
    if raw_full_flow_list:
        if idx_map:
            for raw in raw_full_flow_list:
                if not isinstance(raw, dict):
                    continue
                idx_val = raw.get('message_idx')
                if idx_val is None:
                    idx_val = raw.get('messageIdx')
                if isinstance(idx_val, list) and idx_val:
                    idx_val = idx_val[0]
                if idx_val is None:
                    continue
                token = str(idx_val).strip()
                if token and token not in idx_map:
                    unknown_idx.append(token)
        result['preview_full_flow_steps'] = build_preview_steps_from_raw(raw_full_flow_list, idx_entry)
        result['full_flow_steps'] = build_steps_from_unified(raw_full_flow_list, idx_entry, force_message_key_only=force_message_key_only)
    raw_ie_suggestions = parsed.get('ie_suggestions') or parsed.get('ieSuggestions') or []
    ie_suggestions: List[Dict[str, Any]] = []
    if isinstance(raw_ie_suggestions, list):
        for suggestion in raw_ie_suggestions:
            if not isinstance(suggestion, dict):
                continue
            ie_id = suggestion.get('ie_id') or suggestion.get('ieId')
            suggestion_type = suggestion.get('type')
            rationale = suggestion.get('rationale') or suggestion.get('reason')
            if not ie_id or not suggestion_type or (not rationale):
                continue
            entry = {'ie_id': str(ie_id), 'type': str(suggestion_type), 'rationale': str(rationale)}
            if suggestion.get('recommended_value') is not None:
                entry['recommended_value'] = suggestion.get('recommended_value')
            affected = suggestion.get('affected_step_ids') or suggestion.get('affectedStepIds') or []
            if isinstance(affected, (list, tuple)):
                entry['affected_step_ids'] = [str(token) for token in affected if token is not None]
            ie_suggestions.append(entry)
    result['ie_suggestions'] = ie_suggestions
    raw_diagnostics = parsed.get('diagnostics') or []
    diagnostics: List[Dict[str, Any]] = []
    if isinstance(raw_diagnostics, list):
        for item in raw_diagnostics:
            if not isinstance(item, dict):
                continue
            entry = {'id': item.get('id'), 'title': item.get('title') or item.get('issue') or '', 'issue': item.get('issue') or item.get('problem') or '', 'suggestion': item.get('suggestion') or item.get('action') or item.get('description') or '', 'ie': item.get('ie') or item.get('ie_name') or '', 'confidence': item.get('confidence'), 'message_ids': []}
            description = item.get('description')
            if isinstance(description, str):
                entry['description'] = description
            idx_values = item.get('message_idx') or item.get('message_ids') or []
            if isinstance(idx_values, (str, int)):
                idx_values = [idx_values]
            if isinstance(idx_values, list):
                entry['message_ids'] = resolve_ids_from_idx([str(v) for v in idx_values], idx_entry)
            severity = item.get('severity')
            if isinstance(severity, str):
                severity_norm = severity.strip().lower()
                if severity_norm in ('info', 'warning', 'error'):
                    entry['severity'] = severity_norm
            related_steps = item.get('related_step_ids') or item.get('relatedStepIds')
            if isinstance(related_steps, (list, tuple)):
                entry['related_step_ids'] = [str(token) for token in related_steps if token is not None]
            related_ies = item.get('related_ie_ids') or item.get('relatedIeIds')
            if isinstance(related_ies, (list, tuple)):
                entry['related_ie_ids'] = [str(token) for token in related_ies if token is not None]
            diagnostics.append(entry)
    if unknown_idx:
        for token in unknown_idx:
            diagnostics.append({'id': None, 'severity': 'error', 'title': 'Unsupported message_idx', 'issue': f'message_idx "{token}" is not present in message_idx_map.', 'suggestion': 'Choose a message_idx from [[SUPPORTED_MESSAGES]] or omit message_idx and provide a complete message_key for a new message.', 'message_ids': []})
        if not clarifying_questions:
            clarifying_questions.append('Some steps referenced message_idx values that are not in [[SUPPORTED_MESSAGES]]. Please retry with valid message_idx values or provide message_key objects for new messages.')
            result['clarifyingQuestions'] = clarifying_questions
            meta_payload['clarifying_questions'] = clarifying_questions
    result['diagnostics'] = diagnostics
    ref_idx = parsed.get('reference_idx') or parsed.get('reference_message_idx') or []
    resolved_reference: List[str] = []
    if isinstance(ref_idx, (str, int)):
        ref_idx = [ref_idx]
    if isinstance(ref_idx, list) and ref_idx:
        resolved_reference = resolve_ids_from_idx([str(v) for v in ref_idx], idx_entry)
    result['reference_flow'] = build_steps_from_ids(resolved_reference)
    clarification_options: List[Dict[str, str]] = []
    used_option_ids = set()
    if clarifying_questions:
        for idx_q, question in enumerate(clarifying_questions, start=1):
            option_id = f'clarify_{idx_q}'
            clarification_options.append({'id': option_id, 'label': question})
            used_option_ids.add(option_id)
    options = parsed.get('clarification_options') or parsed.get('clarificationOptions') or []
    if isinstance(options, list):
        for opt in options:
            if isinstance(opt, dict):
                opt_id = opt.get('id')
                label = opt.get('label') or opt_id
                if opt_id:
                    opt_id_str = str(opt_id)
                    if opt_id_str not in used_option_ids:
                        clarification_options.append({'id': opt_id_str, 'label': str(label or opt_id)})
                        used_option_ids.add(opt_id_str)
            elif isinstance(opt, str):
                if opt not in used_option_ids:
                    clarification_options.append({'id': opt, 'label': opt})
                    used_option_ids.add(opt)
    result['clarificationOptions'] = clarification_options
    followups_payload = parsed.get('followups')
    followups: List[Dict[str, Any]] = []
    if isinstance(followups_payload, list):
        for item in followups_payload:
            if not isinstance(item, dict):
                continue
            label = item.get('label')
            if not label:
                continue
            followups.append({'id': item.get('id'), 'label': label, 'description': item.get('description'), 'action': item.get('action')})
    result['followups'] = followups
    explanations_payload = parsed.get('explanations')
    explanations: List[Dict[str, Any]] = []
    if isinstance(explanations_payload, list):
        for entry in explanations_payload:
            if not isinstance(entry, dict):
                continue
            target = entry.get('target')
            if not isinstance(target, dict):
                continue
            normalized_target = {'kind': target.get('kind') or 'message_step', 'message_id': target.get('message_id') or target.get('messageId'), 'index_in_flow': target.get('index_in_flow') or target.get('indexInFlow'), 'ie_path': target.get('ie_path') or target.get('iePath'), 'ie_name': target.get('ie_name') or target.get('ieName')}
            spec_refs_payload = entry.get('spec_refs') or entry.get('specRefs')
            spec_refs: List[Dict[str, Any]] = []
            if isinstance(spec_refs_payload, list):
                for ref in spec_refs_payload:
                    if isinstance(ref, dict) and ref.get('name'):
                        spec_refs.append({'name': ref.get('name'), 'section': ref.get('section'), 'note': ref.get('note'), 'url': ref.get('url')})
            what_if_payload = entry.get('what_if') or entry.get('whatIf')
            what_if: List[Dict[str, Any]] = []
            if isinstance(what_if_payload, list):
                for variant in what_if_payload:
                    if isinstance(variant, dict) and variant.get('variant'):
                        what_if.append({'variant': variant.get('variant'), 'effect': variant.get('effect'), 'risk': variant.get('risk')})
            explanations.append({'id': entry.get('id'), 'target': normalized_target, 'summary': entry.get('summary'), 'details_md': entry.get('details_md') or entry.get('detailsMd'), 'spec_refs': spec_refs, 'what_if': what_if})
    result['explanations'] = explanations
    if not legacy_intent:
        if steps:
            legacy_intent = INTENT_CASE
        elif diagnostics:
            legacy_intent = INTENT_TROUBLESHOOT
        elif clarification_options:
            legacy_intent = INTENT_CLARIFICATION
        else:
            legacy_intent = INTENT_GENERAL
    result['intent'] = legacy_intent
    return result

def build_unified_response(text: str, idx_entry: Dict[str, Any], support_token: str, *, force_message_key_only: bool=False):
    parsed = parse_unified_payload(text, idx_entry, force_message_key_only=force_message_key_only)
    idx_payload = build_idx_entry_payload(idx_entry)
    used_tokens = _collect_message_idx_tokens(parsed) if parsed else []
    idx_payload = _subset_idx_entry_payload(idx_payload, used_tokens)
    if not parsed:
        try:
            fail_path = os.path.join(os.path.dirname(__file__), 'failed_payload.txt')
            with open(fail_path, 'a', encoding='utf-8') as fh:
                fh.write(f'\n===== Failed Payload =====\n{text}\n')
        except Exception:
            pass
        fallback = {'intent': None, 'content': text, 'notes': text, 'natural_language': text, 'test_case_steps': [], 'diagnostics': [], 'ie_suggestions': [], 'reference_flow': [], 'clarifyingQuestions': [], 'clarificationOptions': [], 'followups': [], 'explanations': [], 'meta': {'context_used': 'fallback_text', 'raw_intent': None, 'preview_action': 'keep'}}
        fallback['supportToken'] = support_token
        fallback['idxEntry'] = idx_payload
        return fallback
    parsed['supportToken'] = support_token
    parsed['idxEntry'] = idx_payload
    return parsed

def _collect_text_fragments(value: Any) -> List[str]:
    fragments: List[str] = []

    def walk(node: Any):
        if node is None:
            return
        if isinstance(node, str):
            if node:
                fragments.append(node)
            return
        if isinstance(node, (list, tuple)):
            for item in node:
                walk(item)
            return
        if isinstance(node, dict):
            if isinstance(node.get('text'), str):
                walk(node['text'])
            if isinstance(node.get('value'), str):
                walk(node['value'])
            if 'content' in node:
                walk(node['content'])
            if 'message' in node:
                walk(node['message'])
            if 'output' in node:
                walk(node['output'])
            if 'output_text' in node:
                walk(node['output_text'])
    walk(value)
    return fragments

def flatten_text(value: Any) -> str:
    parts = _collect_text_fragments(value)
    return ''.join(parts)

def extract_assistant_text(payload: Any) -> str:
    if not isinstance(payload, dict):
        return ''

    def _fallback_any_text(value: Any) -> str:
        ignore_keys = {'id', 'model', 'object', 'created', 'type', 'role', 'finish_reason', 'system_fingerprint', 'usage', 'prompt_tokens', 'completion_tokens', 'total_tokens'}

        def looks_like_identifier(text: str) -> bool:
            t = str(text or '').strip()
            if not t:
                return True
            if len(t) <= 2:
                return True
            if t.startswith(('chatcmpl-', 'cmpl-', 'req_', 'request id', 'request_id')):
                return True
            if re.fullmatch('[0-9a-fA-F-]{16,}', t):
                return True
            return False

        def walk(node: Any) -> Optional[str]:
            if node is None:
                return None
            if isinstance(node, str):
                s = node.strip()
                if s and (not looks_like_identifier(s)):
                    return s
                return None
            if isinstance(node, (int, float, bool)):
                return None
            if isinstance(node, list):
                for item in node:
                    hit = walk(item)
                    if hit:
                        return hit
                return None
            if isinstance(node, dict):
                for key in ('output_text', 'content', 'text', 'message', 'output', 'answer', 'completion', 'result', 'data'):
                    if key in node:
                        hit = walk(node.get(key))
                        if hit:
                            return hit
                for k, v in node.items():
                    k_low = str(k or '').strip().lower()
                    if k_low in ignore_keys:
                        continue
                    if isinstance(v, str):
                        s = v.strip()
                        if s and (not looks_like_identifier(s)):
                            return s
                    hit = walk(v)
                    if hit:
                        return hit
                return None
            return None
        return walk(value) or ''
    choices = payload.get('choices')
    if isinstance(choices, list):
        for choice in choices:
            if not isinstance(choice, dict):
                continue
            message = choice.get('message')
            if message:
                text = flatten_text(message)
                if text:
                    return text
            for key in ('text', 'delta', 'content'):
                text = flatten_text(choice.get(key))
                if text:
                    return text
    response_obj = payload.get('response')
    if isinstance(response_obj, dict):
        text = flatten_text(response_obj.get('output_text')) or flatten_text(response_obj.get('content'))
        if text:
            return text
    for key in ('output_text', 'output', 'content', 'text', 'data', 'result'):
        text = flatten_text(payload.get(key))
        if text:
            return text
    return _fallback_any_text(payload)

def parse_stream_payload(payload: Any) -> Tuple[str, Optional[str], bool, Optional[str]]:
    if not isinstance(payload, dict):
        return ('', None, False, None)
    if payload.get('error'):
        err = payload['error']
        if isinstance(err, dict):
            message = err.get('message') or err.get('error') or json.dumps(err)
        else:
            message = str(err)
        return ('', None, True, message)
    delta_parts: List[str] = []
    final_text: Optional[str] = None
    done = False
    event_type = str(payload.get('type') or '').lower()

    def add_delta(block: Any):
        text = flatten_text(block)
        if text:
            delta_parts.append(text)
    top_delta = payload.get('delta')
    if top_delta:
        add_delta(top_delta)
    choices = payload.get('choices')
    if isinstance(choices, list):
        for choice in choices:
            if not isinstance(choice, dict):
                continue
            if choice.get('delta'):
                add_delta(choice['delta'])
            message = choice.get('message')
            if message:
                text = flatten_text(message)
                if text:
                    final_text = text
            finish_reason = choice.get('finish_reason')
            if finish_reason:
                done = True
    response_obj = payload.get('response')
    if isinstance(response_obj, dict):
        text = flatten_text(response_obj.get('output_text')) or flatten_text(response_obj.get('content'))
        if text:
            final_text = text
        status = str(response_obj.get('status') or '').lower()
        if status == 'completed':
            done = True
    if not delta_parts and payload.get('output'):
        add_delta(payload['output'])
    if event_type.endswith('.completed'):
        done = True
    for key in ('output_text',):
        if not final_text and payload.get(key):
            text = flatten_text(payload.get(key))
            if text:
                final_text = text
    return (''.join(delta_parts), final_text, done, None)

def normalize_openai_url(raw: str) -> str:
    base = (raw or '').strip().rstrip('/')
    if not base:
        return ''
    if base.endswith('/chat/completions'):
        return base
    if base.endswith('/v1'):
        return f'{base}/chat/completions'
    if '/v1/' in base:
        return base
    return f'{base}/v1/chat/completions'

def build_root_v1(raw: str) -> str:
    base = (raw or '').strip().rstrip('/')
    if not base:
        return ''
    if '/v1/' in base:
        idx = base.find('/v1/')
        if idx >= 0:
            return base[:idx + 3]
    if base.endswith('/v1'):
        return base
    if base.endswith('/'):
        return f'{base}v1'
    return f'{base}/v1'

def extract_host(url: str) -> str:
    try:
        return (urlparse(url).hostname or '').lower()
    except Exception:
        return (url or '').lower()

def messages_to_text(messages):
    parts = []
    for msg in messages or []:
        role = msg.get('role')
        if role not in ('system', 'user'):
            continue
        content = msg.get('content')
        if isinstance(content, str):
            parts.append(content)
        elif isinstance(content, list):
            parts.append(''.join((str(p.get('text', '')) for p in content)))
    return '\n'.join(filter(None, parts))

def merge_settings(overrides: Optional[dict]) -> dict:
    defaults = get_effective_ai_defaults()
    merged = {'url': defaults.get('url') or '', 'model': defaults.get('model') or '', 'key': defaults.get('key') or '', 'stream': bool(defaults.get('stream'))}
    if not overrides or not isinstance(overrides, dict):
        return merged
    if overrides.get('url'):
        merged['url'] = validate_custom_ai_url(overrides['url'])
    if overrides.get('model'):
        merged['model'] = overrides['model']
    if 'key' in overrides:
        key_value = _normalize_setting_str(overrides.get('key'))
        merged['key'] = key_value
    if 'stream' in overrides:
        merged['stream'] = bool(overrides['stream'])
    return merged

def adjust_model_for_host(model: str, base_url: str) -> str:
    return model

def canonical_allowed_model(model: Optional[str]) -> Optional[str]:
    low = (model or '').strip().lower()
    if not low:
        return None
    lookup = _get_effective_canonical_lookup()
    return lookup.get(low)

def _split_model_segments(raw: str) -> List[str]:
    return re.findall('[a-z]+|\\d+', (raw or '').lower())

def _normalize_model_tail(raw: str) -> str:
    value = (raw or '').strip().lower()
    if not value:
        return ''
    tail = value.split('/')[-1]
    return tail.split(':')[0]

def _model_family(model_id: str) -> str:
    tail = _normalize_model_tail(model_id or '')
    low = tail.lower()
    if low.startswith('gpt'):
        return 'gpt'
    if 'claude' in low:
        return 'claude'
    if 'gemini' in low:
        return 'gemini'
    return low.split('-', 1)[0] if low else ''

def _experience_first_model_family_rank(model_id: str) -> int:
    fam = _model_family(model_id)
    if fam == 'gpt':
        return 0
    if fam == 'claude':
        return 1
    if fam == 'gemini':
        return 2
    return 9

def _experience_first_canonical_models() -> List[str]:
    canonical = [str(m).strip() for m in _get_effective_canonical_models() if str(m).strip()]
    canonical_index = {m: i for i, m in enumerate(canonical)}
    canonical.sort(key=lambda m: (_experience_first_model_family_rank(m), canonical_index.get(m, 10 ** 9)))
    return canonical

def _rank_upstream_catalog_models(models: set[str]) -> List[str]:
    """
    Best-effort ranking for upstream /models ids when canonical preferences don't match.
    Keep generic and heuristic (no upstream-specific model name hardcoding).
    """
    items = [str(m).strip() for m in models or set() if str(m).strip()]
    if not items:
        return []

    def score(mid: str) -> Tuple[int, int, int, str]:
        tail = _normalize_model_tail(mid)
        low = tail.lower() if tail else str(mid).lower()
        fam_rank = _experience_first_model_family_rank(low)
        penalty = 0
        for bad in ('preview', 'flash', 'mini', 'lite', 'beta', 'alpha', 'test'):
            if bad in low:
                penalty += 2
        for good in ('pro', 'opus', 'sonnet', 'max', 'ultra', 'turbo'):
            if good in low:
                penalty -= 1
        length_penalty = min(50, len(low))
        return (fam_rank, penalty, length_penalty, low)
    return sorted(items, key=score)

def is_allowed_ai_model(model: Optional[str]) -> bool:
    low = (model or '').strip().lower()
    if not low:
        return False
    if canonical_allowed_model(low):
        return True
    tail = _normalize_model_tail(low)
    if canonical_allowed_model(tail):
        return True
    tail_segments = _split_model_segments(tail)
    for base in _get_effective_canonical_models():
        base_low = (base or '').strip().lower()
        if not base_low:
            continue
        base_segments = _split_model_segments(base_low)
        if base_segments and tail_segments[:len(base_segments)] == base_segments:
            return True
    return False

def resolve_model_id_from_catalog(wanted_model: str, catalog: Optional[set[str]]) -> Optional[str]:
    if not catalog:
        return None
    wanted = (wanted_model or '').strip()
    if not wanted:
        return None
    exact = None
    wanted_low = wanted.lower()
    for mid in catalog:
        if str(mid or '').strip().lower() == wanted_low:
            exact = str(mid)
            break
    if exact:
        return exact
    wanted_tail = _normalize_model_tail(wanted_low)
    wanted_keys = _model_key_variants(wanted_low) | _model_policy_keys(wanted_low)
    if wanted_tail:
        wanted_keys |= _model_key_variants(wanted_tail) | _model_policy_keys(wanted_tail)
    best: Optional[str] = None
    best_score: Optional[Tuple[int, int, int]] = None
    for mid in catalog:
        mid_str = str(mid or '').strip()
        if not mid_str:
            continue
        mid_low = mid_str.lower()
        mid_tail = _normalize_model_tail(mid_low)
        score_rank = 0
        if mid_low == wanted_low:
            return mid_str
        if wanted_tail and mid_tail and (mid_tail == wanted_tail):
            score_rank = 3
        else:
            mid_keys = _model_key_variants(mid_low) | _model_policy_keys(mid_low)
            if mid_tail:
                mid_keys |= _model_key_variants(mid_tail) | _model_policy_keys(mid_tail)
            if wanted_keys & mid_keys:
                score_rank = 2 if wanted_tail and wanted_tail in mid_keys else 1
        if score_rank <= 0:
            continue
        score = (-score_rank, len(mid_tail or ''), len(mid_str))
        if best_score is None or score < best_score:
            best_score = score
            best = mid_str
    return best

def _load_upstream_model_catalog_record(upstream_name: str) -> Tuple[Optional[set[str]], Optional[datetime.datetime]]:
    if not upstream_name:
        return (None, None)
    try:
        rec = AIUpstreamModelCatalog.query.filter_by(upstream_name=upstream_name).one_or_none()
    except Exception:
        return (None, None)
    if not rec or not getattr(rec, 'models_json', None):
        return (None, getattr(rec, 'updated_at', None) if rec else None)
    raw = json_loads_safe(rec.models_json, None)
    if not isinstance(raw, list):
        return (None, getattr(rec, 'updated_at', None))
    models = {str(m).strip() for m in raw if str(m).strip()}
    if not models:
        return (None, getattr(rec, 'updated_at', None))
    return (models, getattr(rec, 'updated_at', None))

def _load_upstream_model_catalog_record_case_insensitive(upstream_name: str) -> Tuple[Optional[set[str]], Optional[datetime.datetime]]:
    """
    Loads an upstream's cached /models catalog from DB, matching upstream_name case-insensitively.

    This is mainly for admin UX: config/UI may send "neb" while the stored upstream name is "Neb".
    """
    models, updated_at = _load_upstream_model_catalog_record(upstream_name)
    if models:
        return (models, updated_at)
    key = str(upstream_name or '').strip().lower()
    if not key:
        return (None, None)
    try:
        rec = AIUpstreamModelCatalog.query.filter(func.lower(AIUpstreamModelCatalog.upstream_name) == key).one_or_none()
    except Exception:
        rec = None
    if not rec or not getattr(rec, 'models_json', None):
        return (None, getattr(rec, 'updated_at', None) if rec else None)
    raw = json_loads_safe(rec.models_json, None)
    if not isinstance(raw, list):
        return (None, getattr(rec, 'updated_at', None))
    parsed = {str(m).strip() for m in raw if str(m).strip()}
    if not parsed:
        return (None, getattr(rec, 'updated_at', None))
    return (parsed, getattr(rec, 'updated_at', None))

def match_model_id_from_catalog(value: str, catalog: set[str]) -> Optional[str]:
    """
    Case-insensitive exact match against the upstream's /models ids.

    This is intentionally stricter than resolve_model_id_from_catalog(): admin config should pick
    directly from /models to avoid typos and ambiguous fuzzy matching.
    """
    wanted = str(value or '').strip()
    if not wanted or not catalog:
        return None
    wanted_low = wanted.lower()
    for mid in catalog:
        mid_str = str(mid or '').strip()
        if not mid_str:
            continue
        if mid_str.lower() == wanted_low:
            return mid_str
    return None

def _catalog_is_fresh(updated_at: Optional[datetime.datetime], max_age_mins: int) -> bool:
    if not updated_at:
        return False
    if max_age_mins <= 0:
        return False
    try:
        age_secs = (utcnow() - updated_at).total_seconds()
    except Exception:
        return False
    return age_secs <= float(max_age_mins) * 60.0

def _build_catalog_filter_candidates(requested_model: str, *, explicit_model: bool, upstream: Optional[AIUpstream], base_url: str, include_global_priority: bool, catalog: Optional[set[str]]=None) -> List[str]:
    model_allowlist, model_denylist = _normalize_model_allow_deny_lists()
    upstream_name = str(getattr(upstream, 'name', '') or '').strip() if upstream else ''
    if explicit_model:
        adjusted = adjust_model_for_host(requested_model, base_url)
        resolved = canonical_allowed_model(adjusted) or adjusted
        chain = model_fallback_chain(resolved, base_url, fallbacks_raw=upstream.model_fallbacks_raw if upstream else None)
        out: List[str] = []
        seen: set[str] = set()
        for entry in chain:
            if not entry:
                continue
            if not _model_allowed_by_lists(entry, model_allowlist, model_denylist):
                continue
            if upstream_name and is_model_temporarily_unavailable(upstream_name, entry):
                continue
            key = entry.strip().lower()
            if not key or key in seen:
                continue
            seen.add(key)
            out.append(entry)
            if len(out) >= 8:
                break
        return out
    upstream_pref = str(upstream.preferred_model).strip() if upstream and upstream.preferred_model else ''
    upstream_fallbacks = parse_model_fallbacks(upstream.model_fallbacks_raw) if upstream and upstream.model_fallbacks_raw else []
    allow_noncanonical_set = {upstream_pref.lower()} if upstream_pref else set()
    allow_noncanonical_set |= {str(m).strip().lower() for m in upstream_fallbacks if str(m).strip()}
    canonical = [m for m in list(_get_effective_canonical_models()) if isinstance(m, str) and m.strip()]
    canonical_missing = not canonical
    if canonical_missing and catalog:
        canonical = [str(m).strip() for m in sorted(catalog) if str(m).strip()]
    if include_global_priority:
        raw_candidates = [*canonical, str(requested_model or '').strip(), upstream_pref, *upstream_fallbacks]
    elif upstream_pref or upstream_fallbacks:
        raw_candidates = [upstream_pref, *upstream_fallbacks, str(requested_model or '').strip(), *canonical]
    else:
        raw_candidates = [str(requested_model or '').strip(), *canonical]
    seen: set[str] = set()
    candidates: List[str] = []
    for raw in raw_candidates:
        if not raw:
            continue
        allow_noncanonical = bool(str(raw).strip().lower() in allow_noncanonical_set)
        adjusted = adjust_model_for_host(raw, base_url)
        resolved = canonical_allowed_model(adjusted) or adjusted
        if not allow_noncanonical and (not canonical_missing) and (not is_allowed_ai_model(resolved)):
            continue
        if not _model_allowed_by_lists(resolved, model_allowlist, model_denylist):
            continue
        if upstream_name and is_model_temporarily_unavailable(upstream_name, resolved):
            continue
        key = resolved.strip().lower()
        if not key or key in seen:
            continue
        seen.add(key)
        candidates.append(resolved)
        if len(candidates) >= 8:
            break
    return candidates

def _catalog_supports_candidates(upstream_name: str, candidates: List[str], catalog: set[str]) -> bool:
    if not upstream_name or not candidates or (not catalog):
        return False
    for candidate in candidates:
        mapped = _resolve_upstream_model_mapping(upstream_name, candidate) if upstream_name else None
        if not mapped:
            mapped = resolve_model_id_from_catalog(candidate, catalog)
        if mapped and mapped in catalog:
            return True
    return False

def _should_apply_catalog_filter(explicit_model: bool, settings: Dict[str, Any]) -> bool:
    if not settings.get('enabled'):
        return False
    if explicit_model:
        return bool(settings.get('strict_on_explicit', True))
    return bool(settings.get('strict_on_default', False))

def _evaluate_catalog_filter_for_upstream(upstream: Optional[AIUpstream], *, base_url: str, requested_model: str, explicit_model: bool, include_global_priority: bool, settings: Optional[Dict[str, Any]]=None, include_metadata: bool=False) -> Dict[str, Any]:
    settings = settings or get_effective_ai_catalog_filter_settings()
    decision = {'applied': False, 'allowed': True, 'reason': 'not_applied', 'catalog_updated_at': None, 'catalog_is_fresh': None, 'catalog_models_count': 0}
    if not upstream or not upstream.name:
        decision['reason'] = 'not_applicable'
        return decision
    should_apply = _should_apply_catalog_filter(explicit_model, settings)
    if not should_apply and (not include_metadata):
        return decision
    decision['applied'] = True
    max_age_mins = int(settings.get('max_age_mins') or 0)
    fail_open = bool(settings.get('fail_open_on_missing', True))
    catalog, updated_at = _load_upstream_model_catalog_record(upstream.name)
    if updated_at:
        decision['catalog_updated_at'] = updated_at.isoformat()
    is_fresh = _catalog_is_fresh(updated_at, max_age_mins)
    decision['catalog_is_fresh'] = bool(is_fresh)
    if catalog:
        decision['catalog_models_count'] = len(catalog)
    if not should_apply:
        decision['applied'] = False
        decision['reason'] = 'not_applied'
        return decision
    candidates = _build_catalog_filter_candidates(requested_model, explicit_model=explicit_model, upstream=upstream, base_url=base_url, include_global_priority=include_global_priority, catalog=catalog)
    if not candidates:
        decision['allowed'] = True
        decision['reason'] = 'no_candidates'
        return decision
    if not catalog:
        if fail_open:
            decision['allowed'] = True
            decision['reason'] = 'catalog_missing_fail_open'
        else:
            decision['allowed'] = False
            decision['reason'] = 'catalog_missing'
        return decision
    if not is_fresh:
        if fail_open:
            decision['allowed'] = True
            decision['reason'] = 'catalog_stale_fail_open'
        else:
            decision['allowed'] = False
            decision['reason'] = 'catalog_stale'
        return decision
    if _catalog_supports_candidates(upstream.name, candidates, catalog):
        decision['allowed'] = True
        decision['reason'] = 'catalog_match'
    else:
        decision['allowed'] = False
        decision['reason'] = 'model_not_supported'
    return decision

def _filter_upstream_attempts_by_catalog(attempts: List[Tuple[Optional[AIUpstream], str, str, str]], *, requested_model: str, explicit_model: bool, include_global_priority: bool) -> Tuple[List[Tuple[Optional[AIUpstream], str, str, str]], bool]:
    settings = get_effective_ai_catalog_filter_settings()
    if not _should_apply_catalog_filter(explicit_model, settings):
        return (attempts, False)
    filtered: List[Tuple[Optional[AIUpstream], str, str, str]] = []
    for upstream, base_url, api_key, mode in attempts:
        decision = _evaluate_catalog_filter_for_upstream(upstream, base_url=base_url, requested_model=requested_model, explicit_model=explicit_model, include_global_priority=include_global_priority, settings=settings)
        if not decision.get('applied') or decision.get('allowed'):
            filtered.append((upstream, base_url, api_key, mode))
    return (filtered, True)
UPSTREAM_MODEL_CATALOG_TTL_SECS = 300
UPSTREAM_MODEL_CATALOG_TIMEOUT_SECS = 8
UPSTREAM_MODEL_UNAVAILABLE_COOLDOWN_SECS = 600
UPSTREAM_MODEL_LOCK = threading.Lock()
UPSTREAM_MODEL_CATALOG: Dict[str, Dict[str, Any]] = {}
UPSTREAM_MODEL_UNAVAILABLE: Dict[str, Dict[str, float]] = defaultdict(dict)
UPSTREAM_MODEL_HEALTH_LOCK = threading.Lock()
UPSTREAM_MODEL_HEALTH_CACHE: Dict[str, Any] = {'updated_at': 0.0, 'window_mins': None, 'metrics': {}}

def _extract_model_ids(payload: Any) -> List[str]:
    if isinstance(payload, dict):
        data = payload.get('data')
        if isinstance(data, list):
            out = []
            for item in data:
                if isinstance(item, dict):
                    mid = item.get('id')
                    if isinstance(mid, str) and mid.strip():
                        out.append(mid.strip())
            return out
    return []

def fetch_upstream_model_ids(base_url: str, api_key: str, *, mode: str='auto') -> Optional[set[str]]:
    root = build_root_v1(base_url)
    if not root:
        return None
    url = f'{root}/models'
    headers = build_upstream_headers(api_key, stream=False)
    try:
        resp = requests.get(url, headers=headers, timeout=UPSTREAM_MODEL_CATALOG_TIMEOUT_SECS)
    except requests.RequestException:
        return None
    if not resp.ok:
        return None
    try:
        data = resp.json()
    except Exception:
        return None
    models = _extract_model_ids(data)
    if not models:
        return None
    return {m.strip() for m in models if str(m).strip()}

def get_cached_upstream_models(upstream_name: str, base_url: str, api_key: str, *, mode: str='auto') -> Optional[set[str]]:
    """
    Returns cached model ids for an upstream (best-effort).

    Important: do NOT perform live network fetches here; this runs on the request path.
    Use Admin "refresh catalog" / preflight to populate DB catalogs instead.
    """
    now = time.time()
    with UPSTREAM_MODEL_LOCK:
        rec = UPSTREAM_MODEL_CATALOG.get(upstream_name)
        if rec and now - float(rec.get('updated_at') or 0.0) <= UPSTREAM_MODEL_CATALOG_TTL_SECS:
            cached = rec.get('models')
            if isinstance(cached, set) and cached:
                return cached
    try:
        models, updated_at = _load_upstream_model_catalog_record(upstream_name)
    except Exception:
        models, updated_at = (None, None)
    if not models:
        return None
    with UPSTREAM_MODEL_LOCK:
        UPSTREAM_MODEL_CATALOG[upstream_name] = {'models': models, 'updated_at': now, 'source_updated_at': updated_at.isoformat() if updated_at else None}
    return models

def _get_preflight_models_from_settings() -> List[str]:
    cfg = _read_ai_preflight_settings_from_file()
    if 'models' in cfg:
        models = _normalize_preflight_models(cfg.get('models'))
    else:
        models = _normalize_preflight_models(AI_UPSTREAM_PREFLIGHT_MODELS_RAW)
    return models or list(_experience_first_canonical_models())

def _snapshot_preflight_state() -> Dict[str, Any]:
    with AI_PREFLIGHT_LOCK:
        return dict(AI_PREFLIGHT_STATE)

def _begin_preflight_run(source: str) -> bool:
    with AI_PREFLIGHT_LOCK:
        if AI_PREFLIGHT_STATE.get('running'):
            return False
        AI_PREFLIGHT_STATE['running'] = True
        AI_PREFLIGHT_STATE['last_run_at'] = utcnow().isoformat()
        AI_PREFLIGHT_STATE['last_source'] = source
        AI_PREFLIGHT_STATE['last_error'] = None
        return True

def _finish_preflight_run(*, duration_ms: int, results: Optional[Dict[str, Any]], error: Optional[str]) -> None:
    ok_count = 0
    upstream_count = 0
    models_count = 0
    if results:
        upstream_count = len(results.get('results') or [])
        ok_count = len([row for row in results.get('results') or [] if row.get('ok')])
        models_count = len(results.get('models') or [])
    with AI_PREFLIGHT_LOCK:
        AI_PREFLIGHT_STATE['running'] = False
        AI_PREFLIGHT_STATE['last_duration_ms'] = int(duration_ms)
        AI_PREFLIGHT_STATE['last_error'] = str(error or '') if error else None
        AI_PREFLIGHT_STATE['upstream_count'] = int(upstream_count)
        AI_PREFLIGHT_STATE['ok_count'] = int(ok_count)
        AI_PREFLIGHT_STATE['models_count'] = int(models_count)
        if error is None:
            AI_PREFLIGHT_STATE['last_success_at'] = utcnow().isoformat()

def _probe_upstream_for_preflight(upstream: AIUpstream, *, timeout_secs: int, prompt: str, max_tokens: int, max_models: int, models_override: Optional[List[str]]=None) -> Optional[Dict[str, Any]]:
    if not upstream or not getattr(upstream, 'name', None):
        return None
    base_url = str(getattr(upstream, 'url', '') or '').strip()
    api_key = str(getattr(upstream, 'key', '') or '').strip()
    mode = str(getattr(upstream, 'mode', 'auto') or 'auto')
    if not base_url or not api_key:
        return {'enabled': True, 'ok': False, 'model': None, 'url': None, 'status': None, 'elapsedMs': None, 'message': 'missing_url_or_key'}
    if models_override is not None:
        candidates = [str(m).strip() for m in models_override or [] if str(m).strip()]
    else:
        try:
            candidates = build_model_candidates_for_upstream('', explicit_model=False, upstream=upstream, base_url=base_url, api_key=api_key, mode=mode, include_global_priority=False)
        except Exception:
            candidates = []
    candidates = [str(m).strip() for m in candidates or [] if str(m).strip()]
    candidates = candidates[:max(1, min(int(max_models or 0), 5))]
    if not candidates:
        return {'enabled': True, 'ok': False, 'model': None, 'url': None, 'status': None, 'elapsedMs': None, 'message': 'no_model_candidates'}
    session = requests.Session()
    last_attempt: Optional[Dict[str, Any]] = None
    for model in candidates:
        payload = {'model': model, 'messages': [{'role': 'user', 'content': str(prompt or '').strip() or 'pong'}], 'temperature': 0.0, 'top_p': 1.0, 'max_tokens': int(max_tokens)}
        urls = candidate_urls(base_url, mode=mode, upstream_name=None)
        for url in urls:
            start = time.time()
            resp = None
            try:
                headers = build_upstream_headers(api_key, stream=False)
                body = prepare_body_for_url(url, payload, stream=False)
                resp = session.post(url, headers=headers, json=body, timeout=max(1, int(timeout_secs)), stream=False)
                elapsed_ms = int((time.time() - start) * 1000)
            except requests.RequestException as exc:
                last_attempt = {'enabled': True, 'ok': False, 'model': model, 'url': url, 'status': None, 'elapsedMs': None, 'message': str(exc)}
                break
            if resp is not None and resp.ok:
                parsed = None
                try:
                    parsed = resp.json()
                except Exception:
                    parsed = None
                if parsed is None:
                    try:
                        raw_text = resp.text if hasattr(resp, 'text') else ''
                        if raw_text:
                            parsed = json_loads_safe(raw_text, None)
                    except Exception:
                        parsed = None
                assistant_text = extract_assistant_text(parsed) if parsed is not None else ''
                if not str(assistant_text or '').strip():
                    try:
                        resp.close()
                    except Exception:
                        pass
                    last_attempt = {'enabled': True, 'ok': False, 'model': model, 'url': url, 'status': int(getattr(resp, 'status_code', 200) or 200), 'elapsedMs': int(elapsed_ms), 'message': 'empty_assistant_text'}
                    try:
                        _apply_upstream_failure(upstream, status=int(getattr(resp, 'status_code', 200) or 200), reason='invalid_payload_empty_assistant_text', kind='error', retry_after_secs=int(AI_INVALID_PAYLOAD_COOLDOWN_SECS))
                    except Exception:
                        pass
                    continue
                result = {'enabled': True, 'ok': True, 'model': model, 'url': url, 'status': int(resp.status_code), 'elapsedMs': int(elapsed_ms), 'message': None}
                try:
                    used_model = None
                    if isinstance(parsed, dict):
                        used_model = parsed.get('model') or (parsed.get('response', {}) or {}).get('model')
                    if used_model:
                        result['used_model'] = str(used_model)
                except Exception:
                    pass
                try:
                    if url.endswith('/responses'):
                        _clear_upstream_responses_unsupported(upstream.name)
                    elif url.endswith('/chat/completions'):
                        _clear_upstream_chat_unsupported(upstream.name)
                except Exception:
                    pass
                try:
                    with AI_UPSTREAM_LOCK:
                        AI_UPSTREAM_POOL.mark_success(upstream)
                except Exception:
                    pass
                try:
                    _persist_ai_upstream_success(upstream.name, model=str(model))
                except Exception:
                    pass
                try:
                    with UPSTREAM_MODEL_LOCK:
                        models = UPSTREAM_MODEL_UNAVAILABLE.get(upstream.name) or {}
                        models.pop(str(model).strip().lower(), None)
                    _clear_ai_upstream_model_cooldown(upstream.name, str(model))
                except Exception:
                    pass
                return result
            try:
                snippet = resp.text[:200] if resp is not None else ''
                last_error = f'{resp.status_code}: {snippet}' if resp is not None else 'upstream_error'
            except Exception:
                snippet = ''
                last_error = f'{resp.status_code}: upstream_error' if resp is not None else 'upstream_error'
            msg = _extract_upstream_error_message(resp, snippet, last_error)
            low = (msg or '').lower()
            retry_after_secs = _parse_retry_after_seconds(resp.headers if resp is not None else None)
            if url.endswith('/responses') and resp is not None and (resp.status_code in (400, 404, 405, 409, 422, 500, 501)):
                if resp.status_code in (404, 405, 501) or 'not implemented' in low:
                    try:
                        _mark_upstream_responses_unsupported(upstream.name)
                    except Exception:
                        pass
                    continue
            if url.endswith('/chat/completions') and resp is not None and (resp.status_code in (400, 404, 405, 409, 422, 500, 501)):
                if resp.status_code in (404, 405, 501) or 'not implemented' in low:
                    try:
                        _mark_upstream_chat_unsupported(upstream.name)
                    except Exception:
                        pass
                    continue
            last_attempt = {'enabled': True, 'ok': False, 'model': model, 'url': url, 'status': int(resp.status_code) if resp is not None else None, 'elapsedMs': int(elapsed_ms), 'message': msg or snippet, 'retry_after_secs': int(retry_after_secs) if retry_after_secs is not None else None}
            if resp is not None and resp.status_code in (401, 403):
                try:
                    _apply_upstream_failure(upstream, status=int(resp.status_code), reason=msg or snippet, kind='error', retry_after_secs=int(AI_UPSTREAM_HARD_ERROR_COOLDOWN_SECS))
                except Exception:
                    pass
                return last_attempt
            if resp is not None and resp.status_code == 429:
                try:
                    _apply_upstream_failure(upstream, status=429, reason=msg or snippet, kind='quota', retry_after_secs=retry_after_secs)
                except Exception:
                    pass
                return last_attempt
            try_next_model = should_attempt_model_fallback(int(resp.status_code) if resp is not None else None, msg or snippet)
            if not try_next_model and resp is not None and (resp.status_code in (500, 501)) and ('openai_error' in low):
                try_next_model = True
            if try_next_model:
                try:
                    mark_model_temporarily_unavailable(upstream.name, str(model), cooldown_secs=UPSTREAM_MODEL_UNAVAILABLE_COOLDOWN_SECS)
                except Exception:
                    pass
                break
            try:
                override = _hard_error_retry_after_override_seconds(int(resp.status_code) if resp is not None else None, msg, snippet)
                if override is not None and override > 0:
                    _apply_upstream_failure(upstream, status=int(resp.status_code) if resp is not None else None, reason=msg or snippet, kind='error', retry_after_secs=int(override))
            except Exception:
                pass
            return last_attempt
        continue
    return last_attempt or {'enabled': True, 'ok': False, 'model': candidates[0] if candidates else None, 'url': None, 'status': None, 'elapsedMs': None, 'message': 'probe_failed'}

def _perform_ai_upstreams_preflight(models: Optional[List[str]]=None) -> Dict[str, Any]:
    ensure_ai_upstream_dynamic_loaded()
    cleaned_models = _normalize_preflight_models(models) or list(_experience_first_canonical_models())
    results: List[Dict[str, Any]] = []
    probe_enabled = bool(AI_UPSTREAM_PREFLIGHT_PROBE_ENABLED)
    probe_prompt = str(AI_UPSTREAM_PREFLIGHT_PROBE_PROMPT or '').strip() or 'pong'
    probe_timeout_secs = int(AI_UPSTREAM_PREFLIGHT_PROBE_TIMEOUT_SECS)
    probe_max_tokens = int(AI_UPSTREAM_PREFLIGHT_PROBE_MAX_TOKENS)
    probe_max_models = int(AI_UPSTREAM_PREFLIGHT_PROBE_MAX_MODELS)
    upstreams = list(getattr(AI_UPSTREAM_POOL, 'upstreams', None) or [])
    for up in upstreams:
        base_url = str(up.url or '').strip()
        key = str(up.key or '').strip()
        mode = str(up.mode or 'auto')
        host = _safe_host_from_url(base_url)
        start = time.time()
        ids = fetch_upstream_model_ids(base_url, key, mode=mode) if base_url and key else None
        elapsed_ms = int((time.time() - start) * 1000)
        if ids:
            _record_upstream_model_catalog(upstream_name=up.name, upstream_host=host, mode=mode, models=ids)
            _auto_update_model_map_for_upstream(up.name, ids)
        checks = {}
        resolved: Dict[str, Optional[str]] = {}
        for m in cleaned_models:
            if not ids:
                checks[m] = False
                resolved[m] = None
                continue
            mapped = resolve_model_id_from_catalog(m, ids)
            checks[m] = bool(mapped)
            resolved[m] = str(mapped) if mapped else None
        probe = None
        if probe_enabled:
            try:
                probe = _probe_upstream_for_preflight(up, timeout_secs=probe_timeout_secs, prompt=probe_prompt, max_tokens=probe_max_tokens, max_models=probe_max_models)
            except Exception:
                probe = {'enabled': True, 'ok': False, 'model': None, 'url': None, 'status': None, 'elapsedMs': None, 'message': 'probe_error'}
        results.append({'upstreamName': up.name, 'upstreamHost': host, 'mode': mode, 'ok': bool(ids), 'elapsedMs': elapsed_ms, 'has': checks, 'resolved': resolved, 'probe': probe, 'count': len(ids or [])})
    return {'models': cleaned_models, 'results': results}

def run_ai_upstreams_preflight(models: Optional[List[str]]=None, *, source: str='manual') -> Optional[Dict[str, Any]]:
    if not _begin_preflight_run(source):
        return None
    start = time.time()
    results: Optional[Dict[str, Any]] = None
    error: Optional[str] = None
    try:
        results = _perform_ai_upstreams_preflight(models)
        return results
    except Exception as exc:
        error = str(exc)
        raise
    finally:
        duration_ms = int((time.time() - start) * 1000)
        _finish_preflight_run(duration_ms=duration_ms, results=results, error=error)

def is_model_temporarily_unavailable(upstream_name: str, model: str) -> bool:
    key = (model or '').strip().lower()
    if not key:
        return False
    now = time.time()
    with UPSTREAM_MODEL_LOCK:
        until = float((UPSTREAM_MODEL_UNAVAILABLE.get(upstream_name) or {}).get(key) or 0.0)
        if until <= 0.0:
            return False
        if until <= now:
            try:
                del UPSTREAM_MODEL_UNAVAILABLE[upstream_name][key]
            except Exception:
                pass
            return False
        return True

def mark_model_temporarily_unavailable(upstream_name: str, model: str, *, cooldown_secs: int) -> None:
    key = (model or '').strip().lower()
    if not key:
        return
    until = time.time() + max(1, int(cooldown_secs or 0))
    with UPSTREAM_MODEL_LOCK:
        UPSTREAM_MODEL_UNAVAILABLE[upstream_name][key] = until
    try:
        if int(cooldown_secs or 0) >= 300:
            _persist_ai_upstream_model_cooldown(upstream_name, key, until_epoch=float(until))
    except Exception:
        pass

def _list_model_cooldowns() -> List[Dict[str, Any]]:
    now = time.time()
    out: List[Dict[str, Any]] = []
    with UPSTREAM_MODEL_LOCK:
        for upstream_name, models in list(UPSTREAM_MODEL_UNAVAILABLE.items()):
            if not isinstance(models, dict):
                continue
            entries: List[Dict[str, Any]] = []
            expired: List[str] = []
            for model, until in list(models.items()):
                try:
                    until_val = float(until or 0.0)
                except Exception:
                    until_val = 0.0
                remaining = int(max(0.0, until_val - now))
                if remaining <= 0:
                    expired.append(str(model))
                    continue
                entries.append({'model': str(model), 'cooldown_until_epoch': until_val, 'remaining_secs': remaining})
            for model in expired:
                try:
                    del models[model]
                except Exception:
                    pass
            if entries:
                out.append({'upstreamName': upstream_name, 'models': sorted(entries, key=lambda item: item.get('remaining_secs', 0), reverse=True)})
    return out

def _soonest_model_cooldown_secs(*, upstream_names: Optional[Sequence[str]]=None) -> Optional[int]:
    now = time.time()
    allowed: Optional[set[str]] = None
    if upstream_names:
        allowed = {str(n).strip().lower() for n in upstream_names if str(n).strip()}
        if not allowed:
            allowed = None
    soonest: Optional[int] = None
    with UPSTREAM_MODEL_LOCK:
        for upstream_name, models in (UPSTREAM_MODEL_UNAVAILABLE or {}).items():
            if allowed is not None and str(upstream_name).strip().lower() not in allowed:
                continue
            if not isinstance(models, dict):
                continue
            for until in models.values():
                try:
                    until_val = float(until or 0.0)
                except Exception:
                    continue
                remaining = int(math.ceil(until_val - now))
                if remaining <= 0:
                    continue
                soonest = remaining if soonest is None else min(soonest, remaining)
    return soonest

def _soonest_upstream_cooldown_secs(*, upstream_names: Optional[Sequence[str]]=None) -> Optional[int]:
    now = time.time()
    allowed: Optional[set[str]] = None
    if upstream_names:
        allowed = {str(n).strip().lower() for n in upstream_names if str(n).strip()}
        if not allowed:
            allowed = None
    soonest: Optional[int] = None
    try:
        with AI_UPSTREAM_LOCK:
            ups = list(getattr(AI_UPSTREAM_POOL, 'upstreams', None) or [])
            health = dict(getattr(AI_UPSTREAM_POOL, 'health', None) or {})
    except Exception:
        ups = []
        health = {}
    for up in ups:
        if not up or not getattr(up, 'name', None):
            continue
        name_low = str(up.name).strip().lower()
        if allowed is not None and name_low not in allowed:
            continue
        h = health.get(up.name)
        if not h:
            continue
        if bool(getattr(h, 'disabled', False)):
            continue
        cd_until = float(getattr(h, 'cooldown_until_epoch', 0.0) or 0.0)
        quarantine_until = float(getattr(h, 'quarantine_until_epoch', 0.0) or 0.0)
        blocked_until = max(cd_until, quarantine_until)
        if blocked_until <= now:
            continue
        remaining = int(math.ceil(blocked_until - now))
        if remaining <= 0:
            continue
        soonest = remaining if soonest is None else min(soonest, remaining)
    return soonest

def build_model_candidates_for_upstream(requested_model: str, *, explicit_model: bool, upstream: Optional[AIUpstream], base_url: str, api_key: str, mode: str, include_global_priority: bool=True) -> List[str]:
    upstream_name = upstream.name if upstream else ''
    require_mapping_without_catalog = False
    try:
        require_mapping_without_catalog = bool(_ai_model_map_file_path().is_file())
    except Exception:
        require_mapping_without_catalog = False
    model_allowlist, model_denylist = _normalize_model_allow_deny_lists()
    catalog = None
    if upstream and upstream_name:
        catalog = get_cached_upstream_models(upstream_name, base_url, api_key, mode=mode)
    catalog_filter_settings = get_effective_ai_catalog_filter_settings()
    apply_catalog_filter = _should_apply_catalog_filter(explicit_model, catalog_filter_settings)
    if apply_catalog_filter and (not catalog):
        fail_open = bool(catalog_filter_settings.get('fail_open_on_missing', True))
        if not fail_open:
            return []
    if explicit_model:
        adjusted = adjust_model_for_host(requested_model, base_url)
        resolved = canonical_allowed_model(adjusted) or adjusted
        chain = model_fallback_chain(resolved, base_url, fallbacks_raw=upstream.model_fallbacks_raw if upstream else None)
        mapped_candidates: List[str] = []
        seen: set[str] = set()
        for entry in chain:
            mapped = resolve_model_id_from_catalog(entry, catalog) if catalog else None
            if upstream_name and (not mapped):
                present, mapped_raw = _lookup_upstream_model_mapping_entry(upstream_name, entry)
                if present and mapped_raw is None:
                    continue
                if require_mapping_without_catalog and (not catalog) and (not present):
                    continue
                if mapped_raw and catalog:
                    mapped = resolve_model_id_from_catalog(mapped_raw, catalog)
                elif mapped_raw:
                    mapped = mapped_raw
            if catalog and (not mapped):
                continue
            mapped = mapped or entry
            if not _model_allowed_by_lists(mapped, model_allowlist, model_denylist):
                continue
            if upstream_name and is_model_temporarily_unavailable(upstream_name, mapped):
                continue
            key = mapped.strip().lower()
            if not key or key in seen:
                continue
            seen.add(key)
            mapped_candidates.append(mapped)
            if len(mapped_candidates) >= 2:
                return mapped_candidates
        return mapped_candidates
    upstream_pref = str(upstream.preferred_model).strip() if upstream and upstream.preferred_model else ''
    upstream_fallbacks = parse_model_fallbacks(upstream.model_fallbacks_raw) if upstream and upstream.model_fallbacks_raw else []
    allow_noncanonical_set = {upstream_pref.lower()} if upstream_pref else set()
    allow_noncanonical_set |= {str(m).strip().lower() for m in upstream_fallbacks if str(m).strip()}
    canonical = [str(m).strip() for m in list(_get_effective_canonical_models()) if isinstance(m, str) and str(m).strip()]
    has_canonical_allowlist = bool(canonical)
    canonical_index = {m: i for i, m in enumerate(canonical)}
    canonical.sort(key=lambda m: (_experience_first_model_family_rank(m), canonical_index.get(m, 10 ** 9)))
    if include_global_priority:
        raw_candidates = [*canonical, str(requested_model or '').strip(), upstream_pref, *upstream_fallbacks]
    elif upstream_pref or upstream_fallbacks:
        raw_candidates = [upstream_pref, *upstream_fallbacks, str(requested_model or '').strip(), *canonical]
    else:
        raw_candidates = [str(requested_model or '').strip(), *canonical]
    seen: set[str] = set()
    candidates: List[str] = []
    for raw in raw_candidates:
        if not raw:
            continue
        allow_noncanonical = bool(str(raw).strip().lower() in allow_noncanonical_set)
        adjusted = adjust_model_for_host(raw, base_url)
        resolved = canonical_allowed_model(adjusted) or adjusted
        if not allow_noncanonical and (not is_allowed_ai_model(resolved)):
            continue
        if not _model_allowed_by_lists(resolved, model_allowlist, model_denylist):
            continue
        mapped: Optional[str] = None
        if upstream_name:
            if catalog:
                mapped = resolve_model_id_from_catalog(resolved, catalog)
                if not mapped:
                    present, mapped_raw = _lookup_upstream_model_mapping_entry(upstream_name, resolved)
                    if present and mapped_raw is None:
                        continue
                    if mapped_raw:
                        mapped = resolve_model_id_from_catalog(mapped_raw, catalog)
                if not mapped:
                    if allow_noncanonical:
                        mapped = resolved
                    else:
                        continue
            else:
                present, mapped_raw = _lookup_upstream_model_mapping_entry(upstream_name, resolved)
                if present and mapped_raw is None:
                    continue
                if require_mapping_without_catalog and (not present) and (not allow_noncanonical):
                    continue
                mapped = mapped_raw if present and mapped_raw else resolved
        actual = str(mapped or resolved).strip()
        if not actual:
            continue
        if upstream_name and is_model_temporarily_unavailable(upstream_name, actual):
            continue
        key = actual.lower()
        if key in seen:
            continue
        seen.add(key)
        candidates.append(actual)
    if not candidates and catalog and (not has_canonical_allowlist):
        catalog_models = [str(m).strip() for m in catalog or set() if str(m).strip()]
        catalog_models.sort(key=lambda m: (_experience_first_model_family_rank(m), m.lower()))
        for mid in catalog_models:
            if not _model_allowed_by_lists(mid, model_allowlist, model_denylist):
                continue
            key = mid.strip().lower()
            if not key or key in seen:
                continue
            seen.add(key)
            candidates.append(mid)
            if len(candidates) >= 6:
                break
    if upstream_name and len(candidates) > 1:
        routing_strategy = _effective_ai_routing_strategy()
        exploration_rate = _effective_ai_exploration_rate()
        if routing_strategy == 'ucb':
            candidates = _auto_ucb_order_models(candidates, upstream_name=upstream_name, catalog=catalog, exploration_rate=exploration_rate * 0.5)
        else:
            candidates = _order_model_candidates_by_health(candidates, upstream_name=upstream_name, catalog=catalog)
    prefer_configured_fallbacks = bool(not include_global_priority and (upstream_pref or upstream_fallbacks))

    def _pick_second(options: List[str], first: str) -> Optional[str]:
        if not options:
            return None
        if prefer_configured_fallbacks:
            return options[0]
        base_family = _model_family(first)
        best_other: Optional[str] = None
        best_other_rank: Optional[int] = None
        best_any: Optional[str] = None
        best_any_rank: Optional[int] = None
        for opt in options:
            if not opt:
                continue
            rank = _experience_first_model_family_rank(opt)
            if best_any_rank is None or rank < best_any_rank:
                best_any = opt
                best_any_rank = rank
            fam = _model_family(opt)
            if fam and base_family and (fam == base_family):
                continue
            if best_other_rank is None or rank < best_other_rank:
                best_other = opt
                best_other_rank = rank
        return best_other or best_any

    def _fallback_chain(eligible: List[str]) -> List[str]:
        if not eligible:
            return []
        first = eligible[0]
        if len(eligible) == 1:
            return [first]
        if prefer_configured_fallbacks:
            out: List[str] = []
            used: set[str] = set()
            for opt in eligible[:2]:
                low = str(opt).strip().lower()
                if not low or low in used:
                    continue
                out.append(opt)
                used.add(low)
            remaining = [opt for opt in eligible[2:] if str(opt).strip().lower() not in used]
            third = _pick_second(remaining, out[0] if out else first)
            if third:
                low = str(third).strip().lower()
                if low and low not in used:
                    out.append(third)
                    used.add(low)
            for opt in remaining:
                low = str(opt).strip().lower()
                if not low or low in used:
                    continue
                out.append(opt)
                used.add(low)
                if len(out) >= AI_MAX_MODEL_CANDIDATES_PER_UPSTREAM:
                    break
            return out[:AI_MAX_MODEL_CANDIDATES_PER_UPSTREAM]
        second = _pick_second(eligible[1:], first)
        out: List[str] = [first]
        used = {first.strip().lower()}
        if second:
            out.append(second)
            used.add(second.strip().lower())
        for opt in eligible[1:]:
            low = str(opt).strip().lower()
            if not low or low in used:
                continue
            out.append(opt)
            used.add(low)
            if len(out) >= AI_MAX_MODEL_CANDIDATES_PER_UPSTREAM:
                break
        return out
    chosen: List[str] = []
    seen_actual: set[str] = set()
    if catalog:
        catalog_keys = {str(m).strip().lower() for m in catalog or set() if str(m).strip()}
        eligible_supported: List[str] = []
        eligible_speculative: List[str] = []
        for candidate in candidates:
            mapped = resolve_model_id_from_catalog(candidate, catalog)
            mapped_via_catalog = bool(mapped)
            if not mapped:
                mapped = _resolve_upstream_model_mapping(upstream_name, candidate) if upstream_name else None
            mapped_via_mapping = bool(mapped)
            explicitly_configured = bool(str(candidate).strip().lower() in allow_noncanonical_set)
            if not mapped and str(candidate).strip().lower() in allow_noncanonical_set:
                mapped = candidate
            mapped = mapped or candidate
            in_catalog = bool(catalog_keys and str(mapped).strip().lower() in catalog_keys)
            if not _model_allowed_by_lists(mapped, model_allowlist, model_denylist):
                continue
            if upstream_name and is_model_temporarily_unavailable(upstream_name, mapped):
                continue
            key = mapped.strip().lower()
            if not key or key in seen_actual:
                continue
            seen_actual.add(key)
            supported_hint = bool(mapped_via_catalog or in_catalog or mapped_via_mapping or explicitly_configured)
            if supported_hint:
                eligible_supported.append(mapped)
            else:
                eligible_speculative.append(mapped)
        eligible = eligible_supported + eligible_speculative
        if eligible:
            return _fallback_chain(eligible)
        if not has_canonical_allowlist:
            ranked_catalog = _rank_upstream_catalog_models(set(catalog or set()))
            if ranked_catalog:
                eligible_catalog: List[str] = []
                for mid in ranked_catalog[:50]:
                    if not _model_allowed_by_lists(mid, model_allowlist, model_denylist):
                        continue
                    if upstream_name and is_model_temporarily_unavailable(upstream_name, mid):
                        continue
                    low = mid.strip().lower()
                    if not low or low in seen_actual:
                        continue
                    seen_actual.add(low)
                    eligible_catalog.append(mid)
                if eligible_catalog:
                    return _fallback_chain(eligible_catalog)
    eligible2: List[str] = []
    for candidate in candidates:
        mapped = _resolve_upstream_model_mapping(upstream_name, candidate) if upstream_name else None
        mapped = mapped or candidate
        if not _model_allowed_by_lists(mapped, model_allowlist, model_denylist):
            continue
        if upstream_name and is_model_temporarily_unavailable(upstream_name, mapped):
            continue
        key = mapped.strip().lower()
        if not key or key in seen_actual:
            continue
        seen_actual.add(key)
        eligible2.append(mapped)
    if not eligible2:
        return []
    return _fallback_chain(eligible2)

def parse_model_fallbacks(raw: Optional[str]) -> List[str]:
    if not raw:
        return []
    if isinstance(raw, (list, tuple)):
        parts = [str(v).strip() for v in raw if str(v).strip()]
    else:
        parts = [segment.strip() for segment in str(raw).split(',') if segment.strip()]
    seen: set[str] = set()
    out: List[str] = []
    for part in parts:
        key = part.lower()
        if key in seen:
            continue
        seen.add(key)
        out.append(part)
    return out

def model_fallback_chain(primary: str, base_url: str, fallbacks_raw: Optional[str]=None) -> List[str]:
    """
    Conservative: at most 1 fallback (primary + fallback) to avoid traffic amplification.
    """
    primary_host = adjust_model_for_host(primary, base_url)
    primary_adj = canonical_allowed_model(primary_host) or (str(primary_host).strip() if str(primary_host).strip() else None)
    fallbacks: List[Optional[str]] = []
    routing, overrides = _read_ai_routing_from_file()
    routing_fallbacks = str(routing.get('model_fallbacks_raw') or '').strip() if overrides.get('model_fallbacks_raw') else ''
    effective_raw = fallbacks_raw if fallbacks_raw is not None else routing_fallbacks or ''
    allow_noncanonical = fallbacks_raw is not None
    for m in parse_model_fallbacks(effective_raw):
        host_model = adjust_model_for_host(m, base_url)
        canon = canonical_allowed_model(host_model)
        if canon:
            fallbacks.append(canon)
        elif allow_noncanonical:
            val = str(host_model).strip()
            fallbacks.append(val if val else None)
        else:
            fallbacks.append(host_model if is_allowed_ai_model(host_model) else None)
    chain: List[str] = []
    for candidate in [primary_adj, *fallbacks]:
        if not candidate:
            continue
        if candidate in chain:
            continue
        chain.append(candidate)
    if not chain:
        fallback = _get_effective_canonical_models()
        if fallback:
            chain.append(fallback[0])
    return chain[:2]

def _decode_unicode_escapes_best_effort(text: str) -> str:
    raw = str(text or '')
    if '\\u' not in raw:
        return raw

    def repl(match: re.Match[str]) -> str:
        try:
            return chr(int(match.group(1), 16))
        except Exception:
            return match.group(0)
    try:
        out = re.sub('\\\\\\\\u([0-9a-fA-F]{4})', repl, raw)
        out = re.sub('\\\\u([0-9a-fA-F]{4})', repl, out)
        return out
    except Exception:
        return raw

def should_attempt_model_fallback(status_code: Optional[int], snippet: str) -> bool:
    """
    Try the fallback model for common "quota/model unavailable" cases.
    Keep narrow to avoid masking real errors.
    """
    if status_code == 429:
        return True
    decoded = _decode_unicode_escapes_best_effort(snippet or '')
    low = decoded.lower()
    if status_code in (400, 404, 422, 503):
        model_hint = 'model' in low or '模型' in decoded or '无可用渠道' in decoded
        return model_hint and any((tok in low for tok in ('not found', 'model_not_found', 'unknown', 'invalid', 'does not exist', 'unavailable', 'distributor')))
    if status_code == 500:
        if ('model' in low or '模型' in decoded) and any((tok in low for tok in ('price not set', 'ratio', '未配置', '未设置', '倍 率', '倍率'))):
            return True
    if status_code in (401, 403):
        return any((tok in low for tok in ('quota', 'resource exhausted', 'insufficient', 'rate limit')))
    return False

def is_disallowed_ai_model(model: Optional[str]) -> bool:
    return not is_allowed_ai_model(model)

def candidate_urls(base_url: str, *, mode: str='auto', upstream_name: Optional[str]=None):
    urls = []
    norm = normalize_openai_url(base_url)
    root = build_root_v1(base_url)
    responses = f'{root}/responses' if root else ''
    mode_value = (mode or 'auto').strip().lower()
    if upstream_name and _is_upstream_responses_unsupported(upstream_name):
        for u in (norm,):
            if u and u not in urls:
                urls.append(u)
        return urls
    if upstream_name and _is_upstream_chat_unsupported(upstream_name):
        for u in (responses,):
            if u and u not in urls:
                urls.append(u)
        return urls
    if mode_value == 'chat_only':
        for u in (norm, responses):
            if u and u not in urls:
                urls.append(u)
        return urls
    if mode_value == 'responses_only':
        for u in (responses, norm):
            if u and u not in urls:
                urls.append(u)
        return urls
    for u in (responses, norm):
        if u and u not in urls:
            urls.append(u)
    return urls

def prepare_body_for_url(url: str, payload: dict, stream: bool):
    body = dict(payload)
    if url.endswith('/responses'):
        body = {'model': payload.get('model'), 'input': messages_to_text(payload.get('messages')), 'temperature': payload.get('temperature'), 'top_p': payload.get('top_p')}
        if payload.get('max_tokens') is not None:
            body['max_output_tokens'] = payload.get('max_tokens')
        if payload.get('response_format'):
            body['response_format'] = payload['response_format']
    else:
        body['stream'] = stream
    return body

def build_upstream_headers(api_key: str, stream: bool):
    headers = {'Content-Type': 'application/json', 'User-Agent': 'fw-1126-backend', 'Idempotency-Key': f'ns-{uuid.uuid4().hex[:12]}'}
    if api_key:
        headers['Authorization'] = f'Bearer {api_key}'
    if stream:
        headers['Accept'] = 'text/event-stream'
    return headers

def forward_to_llm(payload: dict, overrides: Optional[dict]=None, stream_override: Optional[bool]=None, return_raw_stream: bool=False):
    try:
        settings = merge_settings(overrides)
    except ValueError as exc:
        append_ai_error_log('forward_to_llm_invalid_settings', error=str(exc), overrides=overrides)
        return (jsonify({'error': 'invalid_settings', 'message': str(exc)}), 400)
    pinned_upstream_name = _normalize_upstream_name(overrides.get('upstream_name')) if isinstance(overrides, dict) else None
    default_mode = is_default_ai_mode(overrides)
    if default_mode:
        ensure_ai_upstream_dynamic_loaded()
        if not getattr(AI_UPSTREAM_POOL, 'upstreams', None):
            return (jsonify({'error': 'no_upstreams_configured', 'message': app.config.get('AI_UPSTREAM_SETUP_MESSAGE', 'No AI upstreams are configured. Please configure upstreams in Admin → AI → Upstreams.')}), 503)
        try:
            now = time.time()
            soonest: Optional[int] = None
            saw_any = False
            with AI_UPSTREAM_LOCK:
                upstreams = list(getattr(AI_UPSTREAM_POOL, 'upstreams', None) or [])
                health = dict(getattr(AI_UPSTREAM_POOL, 'health', None) or {})
            available = False
            for up in upstreams:
                if not up or not getattr(up, 'name', None):
                    continue
                h = health.get(up.name)
                if h and bool(getattr(h, 'disabled', False)):
                    continue
                saw_any = True
                cd_until = float(getattr(h, 'cooldown_until_epoch', 0.0) or 0.0) if h else 0.0
                quarantine_until = float(getattr(h, 'quarantine_until_epoch', 0.0) or 0.0) if h else 0.0
                blocked_until = max(cd_until, quarantine_until)
                if blocked_until <= now:
                    available = True
                    break
                remaining = int(math.ceil(blocked_until - now))
                if remaining > 0:
                    soonest = remaining if soonest is None else min(soonest, remaining)
            if not available and saw_any:
                if soonest is None:
                    return (jsonify({'error': 'no_upstreams_available', 'message': 'No AI upstreams are currently available (disabled or cooling down).'}), 503)
                cooldown_resp = jsonify({'error': 'upstreams_cooldown', 'message': 'All AI upstreams are cooling down. Please retry shortly.', 'retry_after_secs': int(soonest)})
                cooldown_resp.status_code = 429
                cooldown_resp.headers['Retry-After'] = str(int(soonest))
                return cooldown_resp
        except Exception:
            pass
    model_override_raw = str(overrides.get('model') or '').strip() if isinstance(overrides, dict) else ''
    explicit_model_override = bool(model_override_raw)
    requested_model_raw = str(settings.get('model') or '').strip()
    if not requested_model_raw and (not default_mode):
        requested_model_raw = str(payload.get('model') or '').strip()
    if default_mode and (not explicit_model_override):
        requested_model_raw = ''
    if requested_model_raw.lower() in ('auto', 'default'):
        requested_model_raw = ''
    requested_model = requested_model_raw
    explicit_model = bool(requested_model) and (bool(explicit_model_override) or not default_mode)
    base_payload = dict(payload)
    base_payload['messages'] = base_payload.get('messages') or []
    if base_payload.get('temperature') is None:
        base_payload['temperature'] = 0.0
    if base_payload.get('top_p') is None:
        base_payload['top_p'] = 1.0
    if not isinstance(base_payload['messages'], list) or not base_payload['messages']:
        return (jsonify({'error': 'messages_required', 'message': 'messages array is required'}), 400)
    want_stream = settings.get('stream') if stream_override is None else bool(stream_override)
    session = requests.Session()
    request_id = getattr(g, 'request_id', None) if has_request_context() else None
    routing_strategy = _effective_ai_routing_strategy() if default_mode else ''
    defer_rr_advance = bool(default_mode and routing_strategy == 'round_robin')
    upstream_attempts: List[Tuple[Optional[AIUpstream], str, str, str]] = []
    if default_mode and getattr(AI_UPSTREAM_POOL, 'upstreams', None):
        if pinned_upstream_name:
            try:
                allow, deny = _normalize_upstream_allow_deny_lists()
            except Exception:
                allow, deny = ([], [])
            with AI_UPSTREAM_LOCK:
                upstreams_all = list(getattr(AI_UPSTREAM_POOL, 'upstreams', None) or [])
                health_all = dict(getattr(AI_UPSTREAM_POOL, 'health', None) or {})
            pinned = next((u for u in upstreams_all if u and getattr(u, 'name', None) and (str(u.name).strip().lower() == str(pinned_upstream_name).strip().lower())), None)
            if not pinned:
                return (jsonify({'error': 'upstream_not_found', 'message': f"Unknown upstream '{pinned_upstream_name}'.", 'upstream_name': pinned_upstream_name}), 400)
            excluded_by_policy: List[Dict[str, Any]] = []
            allowed = _filter_upstreams_by_policy([pinned], forced_upstream_name=pinned_upstream_name, excluded=excluded_by_policy)
            if not allowed:
                return (jsonify({'error': 'no_upstreams_allowed', 'message': f"Upstream '{pinned.name}' is not allowed by routing policy.", 'upstream_allowlist': list(allow or []), 'upstream_denylist': list(deny or []), 'excluded_upstreams': excluded_by_policy}), 503)
            h = health_all.get(pinned.name)
            if h and bool(getattr(h, 'disabled', False)):
                return (jsonify({'error': 'upstream_disabled', 'message': f"Upstream '{pinned.name}' is disabled.", 'upstream_name': pinned.name}), 503)
            now_epoch = time.time()
            cd_until = float(getattr(h, 'cooldown_until_epoch', 0.0) or 0.0) if h else 0.0
            quarantine_until = float(getattr(h, 'quarantine_until_epoch', 0.0) or 0.0) if h else 0.0
            blocked_until = max(cd_until, quarantine_until)
            if blocked_until > now_epoch:
                retry_after = int(math.ceil(blocked_until - now_epoch))
                cooldown_resp = jsonify({'error': 'upstream_cooldown', 'message': f"Upstream '{pinned.name}' is cooling down. Please retry shortly.", 'retry_after_secs': int(retry_after), 'upstream_name': pinned.name})
                cooldown_resp.status_code = 429
                cooldown_resp.headers['Retry-After'] = str(int(retry_after))
                return cooldown_resp
            upstream_attempts.append((pinned, pinned.url, pinned.key, pinned.mode))
            if has_request_context():
                try:
                    setattr(g, 'ai_default_upstream_name', str(pinned.name))
                    setattr(g, 'ai_default_upstream_attempts', [pinned])
                    setattr(g, 'ai_upstream_routing', {'strategy': str(routing_strategy or ''), 'forced_upstream_name': pinned_upstream_name, 'forced_honored': True, 'candidates': [str(pinned.name)], 'chosen': str(pinned.name), 'upstream_allowlist': list(allow or []), 'upstream_denylist': list(deny or [])})
                    if excluded_by_policy:
                        prev = getattr(g, 'ai_upstream_excluded', None)
                        setattr(g, 'ai_upstream_excluded', _merge_ai_upstream_exclusions(prev, excluded_by_policy))
                except Exception:
                    pass
        else:
            primary = select_default_ai_upstream(overrides, advance_cursor=not defer_rr_advance)
            attempts_from_cache: Optional[List[AIUpstream]] = None
            if has_request_context():
                cached = getattr(g, 'ai_default_upstream_attempts', None)
                if isinstance(cached, list) and cached and all((isinstance(u, AIUpstream) for u in cached)):
                    attempts_from_cache = cached
            if attempts_from_cache:
                for up in attempts_from_cache:
                    upstream_attempts.append((up, up.url, up.key, up.mode))
            else:
                strategy = routing_strategy or _effective_ai_routing_strategy()
                pool_strategy_override = 'round_robin' if strategy == 'round_robin' else None
                with AI_UPSTREAM_LOCK:
                    defaults, _ = _read_ai_defaults_from_file()
                    forced_upstream_name = _normalize_upstream_name(defaults.get('upstream_name')) if isinstance(defaults, dict) else None
                    excluded_by_policy: List[Dict[str, Any]] = []
                    ordered = _filter_upstreams_by_policy(AI_UPSTREAM_POOL.candidates(strategy_override=pool_strategy_override, advance_cursor=False), forced_upstream_name=forced_upstream_name, excluded=excluded_by_policy)
                    health_snapshot = {name: {'consecutive_failures': int(getattr(h, 'consecutive_failures', 0) or 0), 'last_success_epoch': getattr(h, 'last_success_epoch', None)} for name, h in (getattr(AI_UPSTREAM_POOL, 'health', None) or {}).items()}
                if excluded_by_policy and has_request_context():
                    try:
                        prev = getattr(g, 'ai_upstream_excluded', None)
                        setattr(g, 'ai_upstream_excluded', _merge_ai_upstream_exclusions(prev, excluded_by_policy))
                    except Exception:
                        pass
                if strategy == 'ucb':
                    ordered = _auto_ucb_order_upstreams(ordered, now=utcnow(), health_snapshot=health_snapshot)
                elif strategy == 'adaptive':
                    ordered = _adaptive_order_upstreams(ordered, health_snapshot=health_snapshot)
                elif strategy == 'adaptive_latency':
                    ordered = _adaptive_latency_order_upstreams(ordered, now=utcnow(), health_snapshot=health_snapshot)
                elif strategy == 'priority' and AI_UPSTREAM_HEALTH_SCORE_ENABLED:
                    ordered = _health_score_order_upstreams(ordered, now=utcnow())
                seen_names: set[str] = set()
                if primary:
                    upstream_attempts.append((primary, primary.url, primary.key, primary.mode))
                    seen_names.add(primary.name)
                for up in ordered:
                    if up.name in seen_names:
                        continue
                    upstream_attempts.append((up, up.url, up.key, up.mode))
                    seen_names.add(up.name)
        try:
            now_epoch = time.time()
            with AI_UPSTREAM_LOCK:
                health = dict(getattr(AI_UPSTREAM_POOL, 'health', None) or {})
            filtered: List[Tuple[Optional[AIUpstream], str, str, str]] = []
            excluded: List[Dict[str, Any]] = []
            for up, url, key, mode in upstream_attempts:
                if up and getattr(up, 'name', None):
                    h = health.get(up.name)
                    if h and bool(getattr(h, 'disabled', False)):
                        excluded.append({'upstream': up.name, 'reasons': ['disabled']})
                        continue
                    cd_until = float(getattr(h, 'cooldown_until_epoch', 0.0) or 0.0) if h else 0.0
                    quarantine_until = float(getattr(h, 'quarantine_until_epoch', 0.0) or 0.0) if h else 0.0
                    if max(cd_until, quarantine_until) > now_epoch:
                        reasons: List[str] = []
                        remaining: Dict[str, int] = {}
                        if cd_until > now_epoch:
                            reasons.append('cooldown')
                            remaining['cooldown_remaining_secs'] = int(math.ceil(cd_until - now_epoch))
                        if quarantine_until > now_epoch:
                            reasons.append('quarantine')
                            remaining['quarantine_remaining_secs'] = int(math.ceil(quarantine_until - now_epoch))
                        excluded.append({'upstream': up.name, 'reasons': reasons or ['cooldown'], **remaining})
                        continue
                filtered.append((up, url, key, mode))
            upstream_attempts = filtered
            if excluded and has_request_context():
                try:
                    prev = getattr(g, 'ai_upstream_excluded', None)
                    setattr(g, 'ai_upstream_excluded', _merge_ai_upstream_exclusions(prev, excluded))
                except Exception:
                    pass
        except Exception:
            pass
    else:
        base_url = settings.get('url') or ''
        if not str(base_url or '').strip():
            return (jsonify({'error': 'custom_url_required', 'message': 'settings.url is required when using a custom upstream (omit url/key to use routing).'}), 400)
        upstream_attempts.append((None, base_url, str(settings.get('key') or ''), 'auto'))
    if default_mode and getattr(AI_UPSTREAM_POOL, 'upstreams', None) and (not upstream_attempts):
        try:
            allow, deny = _normalize_upstream_allow_deny_lists()
        except Exception:
            allow, deny = ([], [])
        forced_upstream_name = None
        try:
            defaults, _ = _read_ai_defaults_from_file()
            forced_upstream_name = _normalize_upstream_name(defaults.get('upstream_name')) if isinstance(defaults, dict) else None
        except Exception:
            forced_upstream_name = None
        with AI_UPSTREAM_LOCK:
            upstreams_all = list(getattr(AI_UPSTREAM_POOL, 'upstreams', None) or [])
            health_all = dict(getattr(AI_UPSTREAM_POOL, 'health', None) or {})
        excluded_by_policy: List[Dict[str, Any]] = []
        allowed_by_policy = _filter_upstreams_by_policy(upstreams_all, forced_upstream_name=forced_upstream_name, excluded=excluded_by_policy)
        if not allowed_by_policy:
            return (jsonify({'error': 'no_upstreams_allowed', 'message': 'No AI upstreams match routing allow/deny lists.', 'upstream_allowlist': list(allow or []), 'upstream_denylist': list(deny or []), 'excluded_upstreams': excluded_by_policy}), 503)
        if excluded_by_policy and has_request_context():
            try:
                prev = getattr(g, 'ai_upstream_excluded', None)
                setattr(g, 'ai_upstream_excluded', _merge_ai_upstream_exclusions(prev, excluded_by_policy))
            except Exception:
                pass
        now_epoch = time.time()
        soonest: Optional[int] = None
        saw_enabled = False
        for up in allowed_by_policy:
            if not up or not getattr(up, 'name', None):
                continue
            h = health_all.get(up.name)
            if h and bool(getattr(h, 'disabled', False)):
                continue
            saw_enabled = True
            cd_until = float(getattr(h, 'cooldown_until_epoch', 0.0) or 0.0) if h else 0.0
            quarantine_until = float(getattr(h, 'quarantine_until_epoch', 0.0) or 0.0) if h else 0.0
            blocked_until = max(cd_until, quarantine_until)
            if blocked_until <= now_epoch:
                return (jsonify({'error': 'no_upstreams_available', 'message': 'No AI upstreams are currently available.', 'upstream_allowlist': list(allow or []), 'upstream_denylist': list(deny or [])}), 503)
            remaining = int(math.ceil(blocked_until - now_epoch))
            if remaining > 0:
                soonest = remaining if soonest is None else min(soonest, remaining)
        if saw_enabled and soonest is not None:
            cooldown_resp = jsonify({'error': 'upstreams_cooldown', 'message': 'All AI upstreams allowed by routing are cooling down. Please retry shortly.', 'retry_after_secs': int(soonest), 'upstream_allowlist': list(allow or []), 'upstream_denylist': list(deny or [])})
            cooldown_resp.status_code = 429
            cooldown_resp.headers['Retry-After'] = str(int(soonest))
            return cooldown_resp
        return (jsonify({'error': 'no_upstreams_available', 'message': 'No AI upstreams are currently available (disabled).', 'upstream_allowlist': list(allow or []), 'upstream_denylist': list(deny or [])}), 503)
    quota_message: Optional[str] = None
    last_error: Optional[str] = None
    saw_urls = False
    saw_model_candidates = False
    attempted_request = False
    global_penalized_model_keys: set[str] = set()
    if explicit_model:
        model_allowlist, model_denylist = _normalize_model_allow_deny_lists()
        allowed_any = False
        for _, candidate_base_url, _, _ in upstream_attempts:
            adjusted = adjust_model_for_host(str(requested_model), str(candidate_base_url or ''))
            resolved = canonical_allowed_model(adjusted) or adjusted
            if is_allowed_ai_model(resolved) and _model_allowed_by_lists(resolved, model_allowlist, model_denylist):
                allowed_any = True
                break
        if not allowed_any:
            return (jsonify({'error': 'model_forbidden', 'message': f"Model '{requested_model}' is not allowed for this project.", 'preferred_models': list(_get_effective_canonical_models())}), 400)
    if default_mode and upstream_attempts:
        include_global_priority = bool(_effective_ai_model_priority_enabled())
        filtered_attempts, applied = _filter_upstream_attempts_by_catalog(upstream_attempts, requested_model=str(requested_model), explicit_model=bool(explicit_model), include_global_priority=include_global_priority)
        if applied:
            if not filtered_attempts:
                return (jsonify({'error': 'model_unavailable', 'message': f"Model '{requested_model}' is not available in upstream catalogs.", 'preferred_models': list(_get_effective_canonical_models())}), 400)
            upstream_attempts = filtered_attempts
    prefetched_model_candidates: Dict[str, List[str]] = {}
    if default_mode and upstream_attempts:
        excluded_no_models: List[Dict[str, Any]] = []
        filtered: List[Tuple[Optional[AIUpstream], str, str, str]] = []
        for upstream, base_url, api_key, mode in upstream_attempts:
            if not upstream or not getattr(upstream, 'name', None):
                filtered.append((upstream, base_url, api_key, mode))
                continue
            try:
                candidates = build_model_candidates_for_upstream(str(requested_model), explicit_model=bool(explicit_model), upstream=upstream, base_url=str(base_url or ''), api_key=str(api_key or ''), mode=str(mode or 'auto'), include_global_priority=bool(default_mode and upstream and (not explicit_model) and _effective_ai_model_priority_enabled()))
            except Exception:
                candidates = []
            if candidates:
                prefetched_model_candidates[upstream.name] = candidates
                filtered.append((upstream, base_url, api_key, mode))
            else:
                excluded_no_models.append({'upstream': upstream.name, 'reasons': ['no_model_candidates']})
        if excluded_no_models and has_request_context():
            try:
                prev = getattr(g, 'ai_upstream_excluded', None)
                setattr(g, 'ai_upstream_excluded', _merge_ai_upstream_exclusions(prev, excluded_no_models))
            except Exception:
                pass
        if filtered:
            upstream_attempts = filtered
    rr_advanced = False
    rr_advance_by = None
    if defer_rr_advance and default_mode and upstream_attempts and upstream_attempts[0][0]:
        chosen = upstream_attempts[0][0]
        try:
            with AI_UPSTREAM_LOCK:
                ordered_available = AI_UPSTREAM_POOL.candidates(strategy_override='round_robin', advance_cursor=False)
                if ordered_available and chosen and getattr(chosen, 'name', None):
                    chosen_name = str(chosen.name)
                    pos = next((i for i, u in enumerate(ordered_available) if u and getattr(u, 'name', None) == chosen_name), None)
                    if pos is not None:
                        base_cursor = int(getattr(AI_UPSTREAM_POOL, 'rr_cursor', 0) or 0)
                        AI_UPSTREAM_POOL.rr_cursor = (base_cursor + int(pos) + 1) % max(1, len(ordered_available))
                        rr_advanced = True
                        rr_advance_by = int(pos) + 1
        except Exception:
            rr_advanced = False
            rr_advance_by = None
    if rr_advanced:
        try:
            _persist_ai_upstream_pool_cursors()
        except Exception:
            pass
        if has_request_context():
            try:
                trace = getattr(g, 'ai_upstream_routing', None)
                if isinstance(trace, dict):
                    trace['rr_advanced'] = True
                    trace['rr_advance_by'] = int(rr_advance_by or 0)
            except Exception:
                pass
    if default_mode and upstream_attempts:
        try:
            upstream_trace = getattr(g, 'ai_upstream_routing', None) if has_request_context() else None
        except Exception:
            upstream_trace = None
        try:
            allow, deny = _normalize_upstream_allow_deny_lists()
        except Exception:
            allow, deny = ([], [])
        try:
            model_allow, model_deny = _normalize_model_allow_deny_lists()
        except Exception:
            model_allow, model_deny = ([], [])
        append_ai_log({'stage': 'routing_upstreams', 'request_id': request_id, 'strategy': _effective_ai_routing_strategy(), 'exploration_rate': float(_effective_ai_exploration_rate()), 'exploration_min_calls': int(_effective_ai_exploration_min_calls()), 'explicit_model': bool(explicit_model), 'requested_model': str(requested_model), 'upstream_order': [up.name if up else 'custom' for up, _, _, _ in upstream_attempts], 'chosen_upstream': upstream_attempts[0][0].name if upstream_attempts and upstream_attempts[0][0] else 'custom', 'excluded_upstreams': getattr(g, 'ai_upstream_excluded', None) if has_request_context() else None, 'upstream_allowlist': list(allow or []), 'upstream_denylist': list(deny or []), 'model_allowlist': list(model_allow or []), 'model_denylist': list(model_deny or []), 'trace': upstream_trace})
    pool_timeout_arg = _default_pool_requests_timeout_arg(multi_upstream=bool(default_mode and len(upstream_attempts) > 1))

    def _deprioritize_global_model_failures(options: List[str]) -> List[str]:
        if not options or not global_penalized_model_keys:
            return options
        preferred: List[str] = []
        deprioritized: List[str] = []
        for candidate in options:
            keys = _model_policy_keys(candidate)
            if keys and keys & global_penalized_model_keys:
                deprioritized.append(candidate)
            else:
                preferred.append(candidate)
        return preferred + deprioritized
    for upstream, base_url, api_key, mode in upstream_attempts:
        base_url = str(base_url or '').strip()
        if not base_url:
            continue
        if default_mode and upstream and has_request_context():
            try:
                g.ai_default_upstream_name = upstream.name
            except Exception:
                pass
        urls = candidate_urls(base_url, mode=str(mode or 'auto'), upstream_name=upstream.name if upstream else None)
        if not urls:
            append_ai_error_log('forward_to_llm_invalid_url', url=base_url, upstream=upstream.name if upstream else None)
            continue
        saw_urls = True
        stream = bool(want_stream)
        if upstream and upstream.stream is False:
            stream = False
        payload_for_upstream = dict(base_payload)
        if default_mode and upstream and (getattr(upstream, 'name', None) in prefetched_model_candidates):
            model_candidates = list(prefetched_model_candidates.get(upstream.name) or [])
        else:
            model_candidates = build_model_candidates_for_upstream(str(requested_model), explicit_model=explicit_model, upstream=upstream, base_url=base_url, api_key=str(api_key or ''), mode=str(mode or 'auto'), include_global_priority=bool(default_mode and upstream and (not explicit_model) and _effective_ai_model_priority_enabled()))
        if default_mode and upstream and (not explicit_model) and model_candidates:
            last_good = _get_upstream_last_success_model(upstream.name)
            if last_good:
                last_good_low = last_good.lower()
                idx = next((i for i, m in enumerate(model_candidates) if str(m).strip().lower() == last_good_low), None)
                if idx is not None and idx > 0:
                    picked = model_candidates[idx]
                    rest = [m for i, m in enumerate(model_candidates) if i != idx]
                    model_candidates = [picked, *rest]
                    preferred = str(getattr(upstream, 'preferred_model', '') or '').strip().lower()
                    if preferred and preferred != last_good_low and (len(model_candidates) > 2):
                        pref_idx = next((i for i, m in enumerate(model_candidates[1:], 1) if str(m).strip().lower() == preferred), None)
                        if pref_idx is not None and pref_idx > 1:
                            head = model_candidates[:2]
                            tail = [m for i, m in enumerate(model_candidates[2:], 2) if i != pref_idx]
                            model_candidates = [head[0], model_candidates[pref_idx], head[1], *tail]
        if default_mode and upstream and (not explicit_model) and model_candidates and global_penalized_model_keys:
            model_candidates = _deprioritize_global_model_failures(model_candidates)
        if not model_candidates:
            if default_mode and upstream:
                try:
                    soonest = _soonest_model_cooldown_secs(upstream_names=[upstream.name])
                except Exception:
                    soonest = None
                if soonest is not None and int(soonest) > 0:
                    try:
                        _apply_upstream_soft_cooldown(upstream, cooldown_secs=int(soonest), reason='models_cooldown')
                    except Exception:
                        pass
            continue
        saw_model_candidates = True
        if default_mode and upstream and AI_LOG_REQUESTS:
            try:
                model_trace = getattr(g, 'ai_model_routing', None) if has_request_context() else None
                trace_for_upstream = (model_trace or {}).get(upstream.name) if isinstance(model_trace, dict) else None
            except Exception:
                trace_for_upstream = None
            append_ai_log({'stage': 'routing_models', 'request_id': request_id, 'upstream': upstream.name, 'mode': str(mode or 'auto'), 'requested_model': str(requested_model), 'explicit_model': bool(explicit_model), 'model_candidates': list(model_candidates), 'chosen_model': model_candidates[0], 'trace': trace_for_upstream})
        model_index = 0
        payload_for_upstream['model'] = model_candidates[model_index]
        failover_upstream = False
        for attempt in range(1, AI_MAX_RETRY + 1):
            for url_index, url in enumerate(urls):
                has_more_urls = url_index < len(urls) - 1
                headers = build_upstream_headers(api_key, stream)
                resp = None
                try:
                    body = prepare_body_for_url(url, payload_for_upstream, stream)
                    maybe_dump_ai_payload(body, prefix='ai_payload_attempt', suffix=f'{int(time.time())}_{attempt}_{uuid.uuid4().hex[:6]}')
                    start = time.time()
                    attempted_request = True
                    timeout_arg = pool_timeout_arg if default_mode and upstream else int(AI_TIMEOUT_SECS)
                    resp = session.post(url, headers=headers, json=body, timeout=timeout_arg, stream=stream)
                    elapsed_ms = int((time.time() - start) * 1000)
                except requests.RequestException as exc:
                    last_error = str(exc)
                    append_ai_error_log('forward_to_llm_request_exception', url=url, attempt=attempt, stream=stream, error=last_error, request_id=request_id, upstream=upstream.name if upstream else None)
                    _record_upstream_call(upstream_name=upstream.name if upstream else 'custom', upstream_host=_safe_host_from_url(url) or _safe_host_from_url(base_url), model=payload_for_upstream.get('model'), mode=str(mode or 'auto'), ok=False, status=None, elapsed_ms=None, stage='request_exception', message=last_error, url=url, request_id=request_id)
                    if default_mode and upstream and has_more_urls:
                        continue
                    if default_mode and upstream:
                        _apply_upstream_failure(upstream, status=None, reason=last_error, kind='error')
                        failover_upstream = True
                        break
                    continue
                if not resp.ok:
                    try:
                        snippet = resp.text[:200]
                        last_error = f'{resp.status_code}: {snippet}'
                    except Exception:
                        snippet = ''
                        last_error = f'{resp.status_code}: upstream_error'
                    msg = _extract_upstream_error_message(resp, snippet, last_error)
                    low = msg.lower()
                    quota_like = resp.status_code == 429 or any((tok in low for tok in ('rate limit', 'quota', 'resource exhausted', 'insufficient')))
                    treat_as_client_error = _should_treat_as_client_error(resp.status_code, low, default_mode=default_mode, upstream=upstream)
                    append_ai_error_log('forward_to_llm_bad_status', url=url, status=resp.status_code, stream=stream, snippet=snippet, elapsed_ms=elapsed_ms, request_id=request_id, model=payload_for_upstream.get('model'), upstream=upstream.name if upstream else None)
                    _record_upstream_call(upstream_name=upstream.name if upstream else 'custom', upstream_host=_safe_host_from_url(url) or _safe_host_from_url(base_url), model=payload_for_upstream.get('model'), mode=str(mode or 'auto'), ok=False, status=int(resp.status_code) if resp is not None else None, elapsed_ms=elapsed_ms, stage='bad_status', message=msg or snippet, url=url, request_id=request_id)
                    if default_mode and upstream and url.endswith('/responses') and has_more_urls and (resp.status_code in (400, 404, 405, 409, 422, 500, 501)):
                        if resp.status_code in (404, 405, 501) or 'not implemented' in low:
                            try:
                                _mark_upstream_responses_unsupported(upstream.name)
                            except Exception:
                                pass
                        continue
                    if default_mode and upstream and url.endswith('/chat/completions') and has_more_urls and (resp.status_code in (400, 404, 405, 409, 422, 500, 501)):
                        if resp.status_code in (404, 405, 501) or 'not implemented' in low:
                            try:
                                _mark_upstream_chat_unsupported(upstream.name)
                            except Exception:
                                pass
                        continue
                    if model_index < len(model_candidates) - 1 and (should_attempt_model_fallback(resp.status_code, msg or snippet) or (resp.status_code in (500, 501) and 'openai_error' in low)):
                        current_model = str(model_candidates[model_index])
                        next_model = str(model_candidates[model_index + 1])
                        if upstream and resp.status_code in (400, 404, 422, 429, 500, 501, 503):
                            mark_model_temporarily_unavailable(upstream.name, current_model, cooldown_secs=UPSTREAM_MODEL_UNAVAILABLE_COOLDOWN_SECS)
                            try:
                                global_penalized_model_keys |= _model_policy_keys(current_model)
                            except Exception:
                                pass
                        append_ai_log({'stage': 'llm_model_fallback', 'request_id': request_id, 'url': url, 'attempt': attempt, 'from_model': current_model, 'to_model': next_model, 'http_status': resp.status_code, 'upstream': upstream.name if upstream else None})
                        model_index += 1
                        payload_for_upstream['model'] = next_model
                        continue
                    if default_mode and upstream and (not treat_as_client_error) and (resp.status_code in (400, 401, 403, 404, 409, 422, 429, 500, 501, 502, 503, 504) or quota_like):
                        retry_after_secs = _parse_retry_after_seconds(resp.headers)
                        try:
                            override = _hard_error_retry_after_override_seconds(resp.status_code, msg, snippet)
                            if override is not None and override > 0:
                                retry_after_secs = max(int(retry_after_secs or 0), int(override))
                        except Exception:
                            pass
                        if resp.status_code == 429 or quota_like:
                            _apply_upstream_failure(upstream, status=resp.status_code, reason=msg, kind='quota', retry_after_secs=retry_after_secs)
                        elif resp.status_code in (401, 403):
                            _apply_upstream_failure(upstream, status=resp.status_code, reason=msg, kind='error', retry_after_secs=max(int(retry_after_secs or 0), int(AI_UPSTREAM_HARD_ERROR_COOLDOWN_SECS)))
                        else:
                            current_model = str(payload_for_upstream.get('model') or '').strip()
                            model_unavailable_hint = bool(should_attempt_model_fallback(resp.status_code, msg or snippet) or _is_distributor_unavailable_message(msg, snippet))
                            if current_model and model_unavailable_hint:
                                try:
                                    mark_model_temporarily_unavailable(upstream.name, current_model, cooldown_secs=UPSTREAM_MODEL_UNAVAILABLE_COOLDOWN_SECS)
                                except Exception:
                                    pass
                                try:
                                    global_penalized_model_keys |= _model_policy_keys(current_model)
                                except Exception:
                                    pass
                                _record_upstream_soft_failure(upstream, status=int(resp.status_code) if resp is not None else None, reason=msg or snippet)
                            else:
                                _apply_upstream_failure(upstream, status=resp.status_code, reason=msg, kind='error', retry_after_secs=retry_after_secs)
                        failover_upstream = True
                        break
                    if treat_as_client_error:
                        if url.endswith('/responses') and resp.status_code in (400, 404, 409, 422) and has_more_urls:
                            continue
                        out_headers = {'Content-Type': resp.headers.get('Content-Type', 'application/json')}
                        return Response(resp.content, status=resp.status_code, headers=out_headers)
                    if not default_mode and quota_like:
                        out_headers = {'Content-Type': resp.headers.get('Content-Type', 'application/json')}
                        return Response(resp.content, status=resp.status_code, headers=out_headers)
                    if resp.status_code == 429:
                        msg = (str(msg).strip() if msg else '') or 'Upstream rate limited'
                        try:
                            host = extract_host(url)
                            if host:
                                m = re.search('最多请求\\\\s*(\\\\d+)\\\\s*次', msg)
                                if m:
                                    cap = int(m.group(1))
                                    if cap > 0:
                                        with HOST_RATE_LIMIT_LOCK:
                                            HOST_RATE_LIMIT_CAPS[host] = (cap, time.time() + RATE_LIMIT_WINDOW_SECS)
                        except Exception:
                            pass
                        quota_message = msg
                        return rate_limit_response(custom_message=msg)
                    continue
                append_ai_log({'stage': 'llm_call', 'request_id': request_id, 'url': url, 'attempt': attempt, 'status': resp.status_code, 'stream': stream, 'elapsed_ms': elapsed_ms, 'model': payload_for_upstream.get('model'), 'upstream': upstream.name if upstream else None})
                try:
                    content_type = (resp.headers.get('Content-Type') or '').lower()
                except Exception:
                    content_type = ''
                if (default_mode and upstream) and ('json' in content_type or (not stream and resp.content[:1] == b'{')):
                    parsed = None
                    try:
                        parsed = resp.json()
                    except Exception:
                        parsed = None
                    if parsed is None:
                        try:
                            raw_bytes = getattr(resp, 'content', b'') or b''
                            if isinstance(raw_bytes, bytes):
                                raw_text = raw_bytes.decode('utf-8', errors='ignore').strip()
                            else:
                                raw_text = str(raw_bytes or '').strip()
                            if raw_text:
                                parsed = json_loads_safe(raw_text, None)
                        except Exception:
                            parsed = None
                    if isinstance(parsed, dict) and parsed.get('error'):
                        err = parsed.get('error')
                        if isinstance(err, dict):
                            err_msg = err.get('message') or err.get('detail') or err.get('error')
                            if not err_msg:
                                try:
                                    err_msg = json.dumps(err, ensure_ascii=False)
                                except Exception:
                                    err_msg = str(err)
                        else:
                            err_msg = str(err)
                        err_msg = str(err_msg or '').strip() or 'upstream_error_payload'
                        low = err_msg.lower()
                        quota_like = any((tok in low for tok in ('rate limit', 'quota', 'resource exhausted', 'insufficient')))
                        retry_after_secs = None
                        try:
                            retry_after_secs = _parse_retry_after_seconds(getattr(resp, 'headers', None))
                        except Exception:
                            retry_after_secs = None
                        try:
                            resp.close()
                        except Exception:
                            pass
                        _record_upstream_call(upstream_name=upstream.name if upstream else 'custom', upstream_host=_safe_host_from_url(url) or _safe_host_from_url(base_url), model=payload_for_upstream.get('model'), mode=str(mode or 'auto'), ok=False, status=int(resp.status_code) if resp is not None else None, elapsed_ms=elapsed_ms, stage='error_payload', message=err_msg, url=url, request_id=request_id)
                        _apply_upstream_failure(upstream, status=int(resp.status_code) if resp is not None else None, reason=err_msg, kind='quota' if quota_like else 'error', retry_after_secs=retry_after_secs)
                        failover_upstream = True
                        break
                    assistant_text = extract_assistant_text(parsed) if parsed is not None else ''
                    if not str(assistant_text or '').strip():
                        try:
                            resp.close()
                        except Exception:
                            pass
                        _record_upstream_call(upstream_name=upstream.name if upstream else 'custom', upstream_host=_safe_host_from_url(url) or _safe_host_from_url(base_url), model=payload_for_upstream.get('model'), mode=str(mode or 'auto'), ok=False, status=int(resp.status_code) if resp is not None else None, elapsed_ms=elapsed_ms, stage='invalid_payload', message='empty_assistant_text', url=url, request_id=request_id)
                        _apply_upstream_failure(upstream, status=int(resp.status_code) if resp is not None else None, reason='invalid_payload_empty_assistant_text', kind='error', retry_after_secs=int(AI_INVALID_PAYLOAD_COOLDOWN_SECS))
                        failover_upstream = True
                        break
                _record_upstream_call(upstream_name=upstream.name if upstream else 'custom', upstream_host=_safe_host_from_url(url) or _safe_host_from_url(base_url), model=payload_for_upstream.get('model'), mode=str(mode or 'auto'), ok=True, status=int(resp.status_code) if resp is not None else None, elapsed_ms=elapsed_ms, stage='success', message=None, url=url, request_id=request_id)
                if default_mode and upstream:
                    used_model = str(payload_for_upstream.get('model') or '').strip()
                    with AI_UPSTREAM_LOCK:
                        AI_UPSTREAM_POOL.mark_success(upstream)
                    try:
                        if used_model:
                            _persist_ai_upstream_success(upstream.name, model=used_model)
                        else:
                            _clear_ai_upstream_runtime_health(upstream.name)
                    except Exception:
                        pass
                    try:
                        if used_model:
                            with UPSTREAM_MODEL_LOCK:
                                models = UPSTREAM_MODEL_UNAVAILABLE.get(upstream.name) or {}
                                models.pop(used_model.lower(), None)
                            _clear_ai_upstream_model_cooldown(upstream.name, used_model)
                    except Exception:
                        pass
                    if has_request_context():
                        try:
                            g.ai_default_upstream_name = upstream.name
                        except Exception:
                            pass
                if stream:
                    if return_raw_stream:
                        return resp
                    return stream_response(resp)
                out_headers = {'Content-Type': resp.headers.get('Content-Type', 'application/json')}
                return Response(resp.content, status=resp.status_code, headers=out_headers)
            if failover_upstream:
                break
            if attempt < AI_MAX_RETRY:
                time.sleep(0.25)
    append_ai_error_log('forward_to_llm_failed', stream=want_stream, error=last_error or 'Unable to reach upstream LLM')
    if default_mode and attempted_request:
        try:
            available = _count_available_default_ai_upstreams()
            soonest = _soonest_upstream_cooldown_secs()
            if available <= 0 and soonest is not None and (int(soonest) > 0):
                cooldown_resp = jsonify({'error': 'ai_pool_cooldown', 'message': 'AI pool is temporarily unavailable. Please retry shortly.', 'retry_after_secs': int(soonest)})
                cooldown_resp.status_code = 429
                cooldown_resp.headers['Retry-After'] = str(int(soonest))
                return cooldown_resp
            if available > 0 and soonest is not None and (int(soonest) > 0):
                now_epoch = time.time()
                good_cooldowns: List[int] = []
                saw_healthy_available = False
                with AI_UPSTREAM_LOCK:
                    ups = list(getattr(AI_UPSTREAM_POOL, 'upstreams', None) or [])
                    health = dict(getattr(AI_UPSTREAM_POOL, 'health', None) or {})
                for up in ups:
                    if not up or not getattr(up, 'name', None):
                        continue
                    h = health.get(up.name)
                    if not h or bool(getattr(h, 'disabled', False)):
                        continue
                    cd_until = float(getattr(h, 'cooldown_until_epoch', 0.0) or 0.0)
                    failures = int(getattr(h, 'consecutive_failures', 0) or 0)
                    last_success = float(getattr(h, 'last_success_epoch', 0.0) or 0.0)
                    if cd_until > now_epoch:
                        if last_success > 0 and now_epoch - last_success <= 30 * 60:
                            good_cooldowns.append(int(math.ceil(cd_until - now_epoch)))
                        continue
                    if last_success > 0 and now_epoch - last_success <= 30 * 60 or failures < 2:
                        saw_healthy_available = True
                        break
                retry_after = min((int(x) for x in good_cooldowns if int(x) > 0)) if good_cooldowns else None
                if retry_after and (retry_after <= 30 or not saw_healthy_available):
                    cooldown_resp = jsonify({'error': 'ai_pool_cooldown', 'message': 'AI pool is temporarily unavailable. Please retry shortly.', 'retry_after_secs': int(retry_after)})
                    cooldown_resp.status_code = 429
                    cooldown_resp.headers['Retry-After'] = str(int(retry_after))
                    return cooldown_resp
        except Exception:
            pass
    if quota_message:
        return rate_limit_response(custom_message=quota_message)
    if default_mode and (not attempted_request):
        try:
            model_allow, model_deny = _normalize_model_allow_deny_lists()
        except Exception:
            model_allow, model_deny = ([], [])
        if not saw_model_candidates:
            try:
                upstream_names = []
                for up, _u, _k, _m in upstream_attempts or []:
                    if up and getattr(up, 'name', None):
                        upstream_names.append(up.name)
                if not upstream_names:
                    with AI_UPSTREAM_LOCK:
                        upstream_names = [u.name for u in list(getattr(AI_UPSTREAM_POOL, 'upstreams', None) or []) if u and getattr(u, 'name', None)]
                soonest = _soonest_model_cooldown_secs(upstream_names=upstream_names)
            except Exception:
                soonest = None
            if soonest is not None and int(soonest) > 0:
                cooldown_resp = jsonify({'error': 'models_cooldown', 'message': 'All eligible AI models are cooling down. Please retry shortly.', 'retry_after_secs': int(soonest)})
                cooldown_resp.status_code = 429
                cooldown_resp.headers['Retry-After'] = str(int(soonest))
                return cooldown_resp
            return (jsonify({'error': 'no_models_allowed', 'message': 'No eligible AI models remain after applying routing model policies.', 'preferred_models': list(_get_effective_canonical_models()), 'model_allowlist': list(model_allow or []), 'model_denylist': list(model_deny or [])}), 503)
        if not saw_urls:
            return (jsonify({'error': 'no_upstream_endpoints', 'message': 'No usable upstream endpoints are configured.'}), 503)
    return (jsonify({'error': 'upstream_error', 'message': last_error or 'Unable to reach upstream LLM'}), 502)

def stream_response(upstream: requests.Response):

    def generate():
        try:
            for chunk in upstream.iter_content(chunk_size=1024):
                if chunk:
                    yield chunk
        finally:
            upstream.close()
    headers = {'Content-Type': upstream.headers.get('Content-Type', 'text/event-stream'), 'Cache-Control': 'no-cache', 'Connection': 'keep-alive'}
    return Response(stream_with_context(generate()), status=upstream.status_code, headers=headers)
SSE_HEADERS = {'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'Connection': 'keep-alive'}

def build_sse_event(event: str, data: Any) -> str:
    payload = json.dumps(data, ensure_ascii=False)
    return f'event: {event}\ndata: {payload}\n\n'

def iterate_sse_events(upstream: requests.Response):
    event_name: Optional[str] = None
    data_lines: List[str] = []
    for raw_line in upstream.iter_lines(decode_unicode=True):
        if raw_line is None:
            continue
        line = raw_line.rstrip('\r')
        if not line:
            if data_lines:
                yield (event_name or 'message', '\n'.join(data_lines))
                event_name = None
                data_lines = []
            continue
        if line.startswith(':'):
            continue
        if line.startswith('event:'):
            event_name = line[6:].strip() or None
        elif line.startswith('data:'):
            data_lines.append(line[5:].lstrip())
        else:
            data_lines.append(line)
    if data_lines:
        yield (event_name or 'message', '\n'.join(data_lines))

def single_result_stream(data: Dict[str, Any], completion_callback: Optional[Callable[[], None]]=None) -> Response:

    def generate():
        try:
            yield build_sse_event('result', data)
        finally:
            if completion_callback:
                try:
                    completion_callback()
                except Exception:
                    app.logger.warning('AI completion callback failed during single-result stream')
    return Response(stream_with_context(generate()), headers=SSE_HEADERS)

def relay_llm_stream(upstream: requests.Response, idx_entry: Dict[str, Any], support_token: str, control_payload: Optional[Dict[str, Any]]=None, persist_args: Optional[Dict[str, Any]]=None, completion_callback: Optional[Callable[[], None]]=None, meta_injection: Optional[Dict[str, Any]]=None, secondary_skipped: Optional[List[str]]=None, secondary_context: Optional[Dict[str, Any]]=None) -> Response:
    token_count = 0
    stream_error_reason: Optional[str] = None
    result_sent = False
    primary_persisted = False
    secondary_timeout_secs = int(_get_app_setting_int('SECONDARY_INTENT_TIMEOUT_SECS', 5 * 60))

    def generate():
        nonlocal token_count, stream_error_reason, result_sent, primary_persisted
        accumulated: List[str] = []
        final_text: Optional[str] = None
        primary_persisted = False
        try:
            for _, data_str in iterate_sse_events(upstream):
                if not data_str:
                    continue
                trimmed = data_str.strip()
                if trimmed == '[DONE]':
                    break
                try:
                    payload = json.loads(data_str)
                except json.JSONDecodeError:
                    continue
                delta_text, message_text, is_terminal, error_message = parse_stream_payload(payload)
                if error_message:
                    stream_error_reason = error_message
                    yield build_sse_event('error', {'message': error_message})
                    return
                if delta_text:
                    token_count += 1
                    accumulated.append(delta_text)
                    yield build_sse_event('token', {'text': delta_text})
                if message_text:
                    final_text = message_text
                if is_terminal:
                    break
        except Exception as exc:
            stream_error_reason = str(exc)
            yield build_sse_event('error', {'message': str(exc)})
            return
        finally:
            upstream.close()
        content = final_text or ''.join(accumulated)
        payload = build_unified_response(content, idx_entry, support_token)
        if not payload:
            stream_error_reason = 'unable_to_parse_upstream'
            yield build_sse_event('error', {'message': 'Unable to parse upstream response'})
            return
        request_id_value = None
        if secondary_context:
            rid = secondary_context.get('request_id')
            if isinstance(rid, str) and rid.strip():
                request_id_value = rid.strip()
                payload['request_id'] = request_id_value
        primary_core_intent = (secondary_context or {}).get('primary_core_intent')
        core_intents = (secondary_context or {}).get('core_intents') or []
        secondary_core_intents = (secondary_context or {}).get('secondary_core_intents') or []
        if secondary_context and secondary_context.get('secondary_intents') and (secondary_skipped is not None):
            requested = [str(x).strip() for x in secondary_context.get('secondary_intents') or []]
            for intent in [x for x in requested if x]:
                if intent not in secondary_skipped:
                    secondary_skipped.append(intent)
        if meta_injection or secondary_skipped:
            meta = payload.get('meta') or {}
            if meta_injection:
                meta.update(meta_injection)
            if secondary_skipped:
                meta['secondary_intents_skipped_due_to_stream'] = secondary_skipped
            if secondary_core_intents:
                meta.setdefault('secondary_intents_requested', secondary_core_intents)
            payload['meta'] = meta
        if primary_core_intent or core_intents:
            apply_intent_metadata(payload, primary_core_intent, core_intents, secondary_core_intents)
        apply_control_guidance(payload, control_payload)
        if persist_args:
            try:
                autopersist_ai_response(persist_args.get('user'), persist_args.get('conversation_id'), payload, persist_args.get('message_id'), persist_args.get('timestamp_ms'), persist_args.get('context_blocks', {}), persist_args.get('pending_id'))
                primary_persisted = True
            except Exception as exc:
                append_ai_error_log('persist_primary_stream_failed', error=str(exc))
        append_ai_log({'stage': 'ai_generate_stream_result', 'request_id': request_id_value, 'support_token': support_token, 'token_events': token_count, 'llm_raw_text': content, 'response': payload})
        result_sent = True
        yield build_sse_event('result', payload)
        return

    def wrapped():
        try:
            yield from generate()
        finally:
            if stream_error_reason or not result_sent:
                append_ai_error_log('relay_llm_stream_summary', support_token=support_token, token_events=token_count, result_sent=result_sent, error=stream_error_reason or ('missing_result_event' if not result_sent else None))
            else:
                append_ai_log({'stage': 'stream_summary', 'support_token': support_token, 'token_events': token_count, 'secondary_summary': {'requested': (secondary_context or {}).get('secondary_intents') or [], 'skipped': secondary_skipped or [], 'suppressed': [], 'primary_persisted': primary_persisted, 'timeout_secs': secondary_timeout_secs}})
            if completion_callback:
                try:
                    completion_callback()
                except Exception:
                    app.logger.warning('AI completion callback failed during stream cleanup')
    return Response(stream_with_context(wrapped()), headers=SSE_HEADERS)

def stream_ai_generate_response(payload: dict, overrides: Optional[dict], idx_entry: Dict[str, Any], support_token: str, control_payload: Optional[Dict[str, Any]]=None, persist_args: Optional[Dict[str, Any]]=None, completion_callback: Optional[Callable[[], None]]=None, meta_injection: Optional[Dict[str, Any]]=None, secondary_skipped: Optional[List[str]]=None, secondary_context: Optional[Dict[str, Any]]=None):
    stream_payload = dict(payload)
    stream_payload['stream'] = True
    llm_response = forward_to_llm(stream_payload, overrides, True, return_raw_stream=True)
    if isinstance(llm_response, tuple):
        if completion_callback:
            completion_callback()
        return llm_response
    if isinstance(llm_response, requests.Response):
        content_type = (llm_response.headers.get('Content-Type') or '').lower()
        if 'text/event-stream' in content_type:
            return relay_llm_stream(llm_response, idx_entry, support_token, control_payload, persist_args, completion_callback, meta_injection, secondary_skipped, secondary_context)
        try:
            upstream_payload = llm_response.json()
        except ValueError:
            snippet = llm_response.text[:200]
            llm_response.close()
            if completion_callback:
                completion_callback()
            return (jsonify({'error': 'invalid_upstream', 'message': snippet or 'Unable to parse upstream response'}), 502)
        else:
            llm_response.close()
        assistant_text = extract_assistant_text(upstream_payload)
        unified = build_unified_response(assistant_text, idx_entry, support_token)
        if not unified:
            if completion_callback:
                completion_callback()
            return (jsonify({'error': 'invalid_upstream'}), 502)
        apply_control_guidance(unified, control_payload)
        request_id_value = None
        if secondary_context:
            rid = secondary_context.get('request_id')
            if isinstance(rid, str) and rid.strip():
                request_id_value = rid.strip()
                unified['request_id'] = request_id_value
        append_ai_log({'stage': 'ai_generate_stream_result', 'request_id': request_id_value, 'support_token': support_token, 'token_events': None, 'llm_raw_text': assistant_text, 'response': unified})
        if persist_args:
            autopersist_ai_response(persist_args.get('user'), persist_args.get('conversation_id'), unified, persist_args.get('message_id'), persist_args.get('timestamp_ms'), persist_args.get('context_blocks', {}), persist_args.get('pending_id'))
        return single_result_stream(unified, completion_callback)
    if isinstance(llm_response, Response):
        if completion_callback:
            completion_callback()
        return llm_response
    if completion_callback:
        completion_callback()
    return (jsonify({'error': 'stream_unavailable', 'message': 'Unable to open upstream stream'}), 502)

def request_llm_json(payload: dict, overrides: Optional[dict]=None):
    """
    Non-stream JSON helper used by some internal workflows.

    Important: must honor routing in default mode (do not require settings.url).
    """
    resp = forward_to_llm(dict(payload or {}), overrides, stream_override=False, return_raw_stream=False)
    if isinstance(resp, tuple) and len(resp) == 2:
        flask_resp, status = resp
        message = ''
        try:
            body = flask_resp.get_json()
        except Exception:
            body = None
        if isinstance(body, dict):
            message = str(body.get('message') or body.get('error') or '').strip()
            if not message:
                message = json_dumps_safe(body) or ''
        raise RuntimeError(f'{int(status)}: {message}'.strip(': '))
    if not isinstance(resp, Response):
        raise RuntimeError('invalid_upstream_response')
    if int(resp.status_code or 0) >= 400:
        message = ''
        try:
            body = resp.get_json()
        except Exception:
            body = None
        if isinstance(body, dict):
            message = str(body.get('message') or body.get('error') or '').strip()
            if not message:
                message = json_dumps_safe(body) or ''
        raise RuntimeError(f'{int(resp.status_code)}: {message}'.strip(': '))
    try:
        parsed = resp.get_json()
        if isinstance(parsed, dict):
            return parsed
    except Exception:
        parsed = None
    try:
        text = resp.get_data(as_text=True)
    except Exception:
        text = ''
    parsed = json_loads_safe(text, None)
    if isinstance(parsed, dict):
        return parsed
    raise RuntimeError('invalid_json_response')

def extract_json_from_text(text: str):
    if not text:
        return None
    fenced = None
    if '```' in text:
        match = re.search('```json([\\s\\S]*?)```', text, re.IGNORECASE)
        if match:
            fenced = match.group(1).strip()
    if fenced:
        return fenced
    trimmed = text.strip()
    if trimmed.startswith('{') and trimmed.endswith('}'):
        return trimmed
    first = trimmed.find('{')
    last = trimmed.rfind('}')
    if first != -1 and last > first:
        return trimmed[first:last + 1]
    return None

def generate_llm_sequence(context_text: str, scenario='test_case', image_data_url: Optional[str]=None, idx_entry: Optional[Dict[str, Any]]=None, overrides: Optional[dict]=None, control_payload: Optional[Dict[str, Any]]=None, intent_payload: Optional[Dict[str, Any]]=None):
    if not context_text and (not image_data_url):
        return []
    if not idx_entry:
        _, idx_entry = issue_idx_token()
    public_map = idx_entry.get('public_map') or idx_entry.get('map', {})
    idx_list = idx_entry.get('list', [])
    if not idx_list:
        return []
    supported_block = '\n'.join(['[[SUPPORTED_MESSAGES]]', f'message_idx_list: {json.dumps(idx_list)}', f'message_idx_map: {json.dumps(public_map, ensure_ascii=False)}', '[[END_SUPPORTED_MESSAGES]]'])
    truncated_context = (context_text or '')[:MAX_CONTEXT_CHARS]
    user_text = f'scenario_hint: {scenario}\n{supported_block}\n\ncontext:\n{truncated_context}'
    if image_data_url:
        user_content = [{'type': 'text', 'text': user_text}, {'type': 'image_url', 'image_url': {'url': image_data_url}}]
    else:
        user_content = user_text
    payload = {'messages': [{'role': 'system', 'content': LLM_SEQUENCE_SYSTEM_PROMPT}, {'role': 'user', 'content': user_content}], 'temperature': 0.15, 'top_p': 1.0}
    if isinstance(control_payload, dict):
        payload['control'] = control_payload
    if isinstance(intent_payload, dict):
        payload['intent'] = intent_payload
    if not consume_default_ai_rate_limit(overrides, client_id=get_client_identifier(), bucket_suffix='sequence'):
        app.logger.warning('Rate limit reached for default AI routing while generating sequence.')
        return []
    try:
        data = request_llm_json(payload, overrides)
    except RuntimeError as exc:
        app.logger.error('LLM sequence request failed: %s', type(exc).__name__)
        return []
    try:
        content = data.get('choices', [])[0].get('message', {}).get('content', '')
    except (AttributeError, IndexError):
        content = ''
    steps = []
    if content:
        json_block = extract_json_from_text(content)
        if json_block:
            try:
                parsed = json.loads(json_block)
                if isinstance(parsed, dict):
                    if isinstance(parsed.get('test_case_steps'), list) and parsed['test_case_steps']:
                        steps = parsed['test_case_steps']
                    elif isinstance(parsed.get('message_idx'), list):
                        steps = [{'message_idx': str(i)} for i in parsed.get('message_idx') if i is not None]
                    elif isinstance(parsed.get('message_ids'), list):
                        steps = [str(i) for i in parsed.get('message_ids') if i is not None]
            except json.JSONDecodeError:
                steps = []
        if not steps:
            ids = extract_ids_from_text(content)
            if ids:
                steps = ids
    return steps

def encode_image_to_data_url(path: str) -> Optional[str]:
    try:
        with open(path, 'rb') as f:
            data = f.read()
        mime = mimetypes.guess_type(path)[0] or 'application/octet-stream'
        b64 = base64.b64encode(data).decode('ascii')
        return f'data:{mime};base64,{b64}'
    except (OSError, ValueError):
        return None

def allowed_file(filename: str) -> bool:
    return '.' in filename and filename.rsplit('.', 1)[1].lower() in ALLOWED_EXTENSIONS

def normalize_visibility(payload: Dict[str, Any]) -> bool:
    visibility = payload.get('visibility')
    if isinstance(visibility, str):
        visibility = visibility.strip().lower()
        if visibility == 'public':
            return True
        if visibility == 'private':
            return False
    if 'is_public' in payload:
        return bool(payload.get('is_public'))
    if 'public' in payload:
        return bool(payload.get('public'))
    return False

def normalize_conversation_id(value: Optional[str]) -> str:
    if not value:
        return 'default'
    normalized = str(value).strip()
    if not normalized:
        return 'default'
    return normalized[:64]

def json_dumps_safe(value: Any) -> Optional[str]:
    if value is None:
        return None
    try:
        return json.dumps(value, ensure_ascii=False)
    except (TypeError, ValueError):
        return None

def json_loads_safe(value: Optional[str], default: Any):
    if not value:
        return default
    try:
        return json.loads(value)
    except (TypeError, ValueError, json.JSONDecodeError):
        return default

def sanitize_pending_request_payload(raw_payload: Dict[str, Any]) -> Dict[str, Any]:
    if not isinstance(raw_payload, dict):
        return {}
    payload = dict(raw_payload)
    payload.pop('token', None)
    payload.pop('access_token', None)
    settings = payload.get('settings')
    if isinstance(settings, dict) and 'key' in settings:
        safe_settings = dict(settings)
        safe_settings.pop('key', None)
        payload['settings'] = safe_settings
    return payload

def register_pending_generation(user_id: int, conversation_id: str, response_message_id: str, response_timestamp: Optional[int], raw_payload: Dict[str, Any], auth_header: Optional[str]) -> Optional[int]:
    if not user_id or not response_message_id:
        return None
    try:
        payload_blob = json.dumps(sanitize_pending_request_payload(raw_payload), ensure_ascii=False)
    except (TypeError, ValueError):
        payload_blob = json.dumps({}, ensure_ascii=False)
    record = PendingGeneration(user_id=user_id, conversation_id=conversation_id, response_message_id=response_message_id, response_timestamp=response_timestamp, request_payload=payload_blob, auth_header=None, status='pending')
    db.session.add(record)
    db.session.commit()
    return record.id

def mark_pending_generation_completed(pending_id: Optional[int]):
    if not pending_id:
        return
    record = PendingGeneration.query.filter_by(id=pending_id).first()
    if not record:
        return
    record.status = 'completed'
    record.last_error = None
    record.request_payload = '{}'
    record.auth_header = None
    record.updated_at = utcnow()
    db.session.commit()

def mark_pending_generation_failed(pending_id: Optional[int], error: str):
    if not pending_id:
        return
    record = PendingGeneration.query.filter_by(id=pending_id).first()
    if not record:
        return
    record.status = 'failed'
    record.last_error = error[:500]
    record.updated_at = utcnow()
    db.session.commit()

def _process_pending_generation(record: PendingGeneration):
    now = utcnow()
    record.status = 'running'
    record.attempt_count = (record.attempt_count or 0) + 1
    record.last_attempt_at = now
    record.updated_at = now
    record.last_error = None
    db.session.commit()
    payload = json_loads_safe(record.request_payload, {})
    headers = {'Content-Type': 'application/json', 'X-Resume-Pending': str(record.id)}
    try:
        headers['Authorization'] = f'Bearer {issue_jwt_for_user_id(record.user_id, ttl_hours=2)}'
    except Exception:
        if record.auth_header:
            headers['Authorization'] = record.auth_header
    try:
        response = requests.post(PENDING_GENERATION_ENDPOINT, json=payload, headers=headers, timeout=AI_TIMEOUT_SECS * 2)
        if response.status_code >= 400:
            snippet = response.text[:200]
            raise RuntimeError(f'HTTP {response.status_code}: {snippet}')
    except Exception as exc:
        db.session.rollback()
        mark_pending_generation_failed(record.id, str(exc))

def pending_generation_worker():
    while True:
        time.sleep(PENDING_GENERATION_RETRY_SECS)
        try:
            with app.app_context():
                cutoff = utcnow() - datetime.timedelta(seconds=PENDING_GENERATION_COOLDOWN_SECS)
                candidates = PendingGeneration.query.filter(PendingGeneration.status.in_(('pending', 'failed')), PendingGeneration.attempt_count < PENDING_GENERATION_MAX_ATTEMPTS, or_(PendingGeneration.last_attempt_at.is_(None), PendingGeneration.last_attempt_at < cutoff)).order_by(PendingGeneration.created_at.asc()).limit(5).all()
                for record in candidates:
                    _process_pending_generation(record)
        except Exception as exc:
            app.logger.warning('Pending generation worker error: %s', exc)

def ensure_pending_generation_worker():
    """Start the pending-generation compensator thread exactly once."""
    global _pending_worker_thread
    with _pending_worker_lock:
        if _pending_worker_thread and _pending_worker_thread.is_alive():
            return
        _pending_worker_thread = threading.Thread(target=pending_generation_worker, daemon=True)
        _pending_worker_thread.start()
ensure_pending_generation_worker()

def preflight_worker():
    next_sleep = 5
    while True:
        time.sleep(int(next_sleep))
        interval = max(60, int(AI_UPSTREAM_PREFLIGHT_INTERVAL_SECS or 0))
        next_sleep = interval
        if not AI_UPSTREAM_PREFLIGHT_ENABLED:
            continue
        try:
            with app.app_context():
                models = _get_preflight_models_from_settings()
                run_ai_upstreams_preflight(models, source='scheduled')
        except Exception as exc:
            app.logger.warning('Preflight worker error: %s', exc)

def ensure_preflight_worker():
    """Start the preflight scheduler exactly once."""
    global _preflight_worker_thread
    with _preflight_worker_lock:
        if _preflight_worker_thread and _preflight_worker_thread.is_alive():
            return
        _preflight_worker_thread = threading.Thread(target=preflight_worker, daemon=True)
        _preflight_worker_thread.start()
ensure_truth_review_worker()

def persist_chat_message_record(user_id: int, conversation_id: str, message: Dict[str, Any]) -> ChatMessageLog:
    raw_uid = message.get('id')
    if raw_uid is None:
        raise ValueError('message_id_required')
    message_uid = str(raw_uid).strip()
    if not message_uid:
        raise ValueError('message_id_required')
    normalized_conv = normalize_conversation_id(conversation_id)
    record = ChatMessageLog.query.filter_by(user_id=user_id, message_uid=message_uid).first()
    is_new_record = record is None
    if not record:
        record = ChatMessageLog(user_id=user_id, message_uid=message_uid, conversation_id=normalized_conv)
    raw_role = message.get('role')
    role = raw_role if isinstance(raw_role, str) else ''
    record.role = (role or 'assistant')[:16]
    raw_content = message.get('content')
    if raw_content is None:
        record.content = ''
    elif isinstance(raw_content, str):
        record.content = raw_content
    else:
        try:
            record.content = json.dumps(raw_content, ensure_ascii=False)
        except (TypeError, ValueError):
            record.content = str(raw_content)
    record.context_snapshot = message.get('contextSnapshot')
    record.preview_snapshot = message.get('previewSnapshot')
    record.control_json = message.get('controlJson') or message.get('control_json')
    record.session_summary = message.get('sessionSummary') or message.get('session_summary')
    record.history_summary = message.get('historySummary') or message.get('history_summary')
    record.focus_summary = message.get('focusSummary') or message.get('focus_summary')
    record.focus_ie = message.get('focusIE') or message.get('focus_ie')
    record.attachments = json_dumps_safe(message.get('attachments') or [])
    record.attachment_summary = json_dumps_safe(message.get('attachmentSummary'))
    record.message_data = json_dumps_safe(message.get('data'))
    record.sequence_number = message.get('sequenceNumber')
    timestamp = message.get('timestamp')
    if isinstance(timestamp, (int, float)):
        record.client_timestamp = int(timestamp)
    else:
        record.client_timestamp = None
    record.conversation_id = normalized_conv
    db.session.add(record)
    if is_new_record:
        refresh_conversation_metadata(user_id, normalized_conv, message)
    return record

def build_assistant_message_payload(response_payload: Dict[str, Any], message_id: str, timestamp_ms: Optional[int], context_blocks: Dict[str, Optional[str]]) -> Dict[str, Any]:
    safe_payload = dict(response_payload or {})
    safe_payload.pop('supportToken', None)
    safe_payload.pop('idxEntry', None)
    safe_payload.pop('idx_entry', None)
    content_candidates = [safe_payload.get('natural_language'), safe_payload.get('notes'), safe_payload.get('content'), safe_payload.get('response')]
    primary_text = next((text.strip() for text in content_candidates if isinstance(text, str) and text.strip()), 'AI response ready.')
    ts = int(timestamp_ms) if isinstance(timestamp_ms, (int, float)) else int(time.time() * 1000)
    message_payload: Dict[str, Any] = {'id': message_id, 'role': 'assistant', 'content': primary_text, 'timestamp': ts, 'data': safe_payload, 'contextSnapshot': context_blocks.get('case_context'), 'previewSnapshot': context_blocks.get('preview_context'), 'controlJson': context_blocks.get('control_json'), 'sessionSummary': context_blocks.get('session_summary'), 'historySummary': context_blocks.get('history_summary'), 'focusSummary': context_blocks.get('focus_summary'), 'focusIE': context_blocks.get('focus_ie')}
    return message_payload

def autopersist_ai_response(user: Optional[User], conversation_id: str, response_payload: Dict[str, Any], message_id: Optional[str], timestamp_ms: Optional[int], context_blocks: Dict[str, Optional[str]], pending_id: Optional[int]=None):
    if not user or not message_id or (not response_payload):
        return
    try:
        message_payload = build_assistant_message_payload(response_payload, message_id, timestamp_ms, context_blocks)
        persist_chat_message_record(user.id, conversation_id, message_payload)
        db.session.commit()
        if pending_id:
            mark_pending_generation_completed(pending_id)
    except Exception as exc:
        db.session.rollback()
        app.logger.warning('Failed to persist AI response for user %s: %s', getattr(user, 'id', None), exc)
        if pending_id:
            mark_pending_generation_failed(pending_id, str(exc))

def generate_conversation_id() -> str:
    return uuid.uuid4().hex[:24]

def infer_conversation_title(existing: Optional[str], message: Optional[Dict[str, Any]]) -> Optional[str]:
    if existing and existing.strip():
        return existing
    if not message:
        return None
    content = message.get('content')
    if not isinstance(content, str):
        return None
    snippet = content.strip().splitlines()[0][:160].strip()
    if snippet:
        return snippet
    return None

def ensure_conversation(user_id: int, conversation_id: str, title: Optional[str]=None) -> AIConversation:
    record = AIConversation.query.filter_by(user_id=user_id, conversation_id=conversation_id).first()
    if record:
        if title and (not record.title):
            record.title = title[:160]
        return record
    record = AIConversation(user_id=user_id, conversation_id=conversation_id, title=(title[:160] if title else None) or 'New conversation')
    db.session.add(record)
    return record

def refresh_conversation_metadata(user_id: int, conversation_id: str, message: Optional[Dict[str, Any]]=None):
    record = ensure_conversation(user_id, conversation_id, infer_conversation_title(None, message))
    now = utcnow()
    record.last_message_at = now
    record.updated_at = now
    record.is_archived = False
    record.message_count = (record.message_count or 0) + 1
    if message:
        role = (message.get('role') or '').lower()
        if role == 'user':
            guess = infer_conversation_title(record.title, message)
            if guess:
                record.title = guess[:160]
        data_payload = message.get('data')
        if isinstance(data_payload, dict):
            intent_value = data_payload.get('primary_intent') or data_payload.get('primaryIntent') or data_payload.get('intent')
            if intent_value:
                record.last_intent = str(intent_value)[:32]
        summary_value = message.get('historySummary') or message.get('history_summary')
        if summary_value:
            record.summary = summary_value

def serialize_chat_message(record: ChatMessageLog) -> Dict[str, Any]:
    attachments = json_loads_safe(record.attachments, [])
    attachment_summary = json_loads_safe(record.attachment_summary, None)
    data_payload = json_loads_safe(record.message_data, None)
    timestamp = record.client_timestamp or int(record.created_at.timestamp() * 1000)
    return {'id': record.message_uid, 'role': record.role, 'content': record.content, 'timestamp': timestamp, 'contextSnapshot': record.context_snapshot, 'previewSnapshot': record.preview_snapshot, 'controlJson': record.control_json, 'sessionSummary': record.session_summary, 'historySummary': record.history_summary, 'focusSummary': record.focus_summary, 'focusIE': record.focus_ie, 'attachments': attachments, 'attachmentSummary': attachment_summary, 'data': data_payload, 'sequenceNumber': record.sequence_number}

def extract_intent_from_payload(payload: Any) -> Optional[str]:
    source = payload
    if isinstance(source, ChatMessageLog):
        source = source.message_data
    if isinstance(source, str):
        source = json_loads_safe(source, None)
    if isinstance(source, dict):
        intent_value = source.get('primary_intent') or source.get('primaryIntent') or source.get('intent')
        if intent_value:
            return str(intent_value)[:32]
    return None

def _fetch_latest_message_row(user_id: int, conversation_id: str, role: Optional[str]=None):
    base = ['SELECT content, message_data', 'FROM chat_messages', 'WHERE user_id = :user_id AND conversation_id = :conversation_id']
    params: Dict[str, Any] = {'user_id': user_id, 'conversation_id': conversation_id}
    if role:
        base.append('AND role = :role')
        params['role'] = role
    base.append('ORDER BY created_at DESC LIMIT 1')
    statement = text(' '.join(base))
    return db.session.execute(statement, params).first()

def _build_title_payload(row: Any) -> Optional[Dict[str, Any]]:
    if not row:
        return None
    mapping = getattr(row, '_mapping', None)
    content = ''
    message_data = None
    if mapping:
        content = mapping.get('content') or ''
        message_data = mapping.get('message_data')
    else:
        content = row[0] or ''
        message_data = row[1] if len(row) > 1 else None
    payload: Dict[str, Any] = {'content': content}
    if message_data:
        parsed = json_loads_safe(message_data, None)
        if parsed is not None:
            payload['data'] = parsed
    return payload

def sync_user_conversations_from_history(user_id: int):
    """
    Backfill AIConversation rows for any conversation IDs that already have chat history.
    This lets legacy temp-* conversations surface in the drawer without running a manual migration.
    """
    aggregates = db.session.query(ChatMessageLog.conversation_id.label('conversation_id'), func.count(ChatMessageLog.id).label('message_count'), func.max(ChatMessageLog.created_at).label('last_message_at')).filter(ChatMessageLog.user_id == user_id).group_by(ChatMessageLog.conversation_id).all()
    if not aggregates:
        return
    existing = {record.conversation_id: record for record in AIConversation.query.filter_by(user_id=user_id).all()}
    changed = False
    for aggregate in aggregates:
        source_conv_id = aggregate.conversation_id or 'default'
        conversation = existing.get(source_conv_id)
        if not conversation:
            latest_user = _fetch_latest_message_row(user_id, source_conv_id, role='user')
            latest_any = latest_user or _fetch_latest_message_row(user_id, source_conv_id)
            title_source = latest_user or latest_any
            inferred_title = None
            if title_source:
                inferred_title = infer_conversation_title(None, _build_title_payload(title_source))
            last_assistant = _fetch_latest_message_row(user_id, source_conv_id, role='assistant')
            timestamp = aggregate.last_message_at or utcnow()
            conversation = AIConversation(user_id=user_id, conversation_id=source_conv_id, title=inferred_title[:160] if inferred_title else 'New conversation', summary=None, last_message_at=timestamp, last_intent=extract_intent_from_payload(last_assistant._mapping['message_data'] if last_assistant is not None else None), message_count=aggregate.message_count or 0, is_archived=False)
            conversation.created_at = timestamp
            conversation.updated_at = timestamp
            db.session.add(conversation)
            existing[source_conv_id] = conversation
            changed = True
        else:
            updated = False
            if aggregate.message_count and aggregate.message_count > (conversation.message_count or 0):
                conversation.message_count = aggregate.message_count
                updated = True
            if aggregate.last_message_at and (not conversation.last_message_at or aggregate.last_message_at > conversation.last_message_at):
                conversation.last_message_at = aggregate.last_message_at
                conversation.updated_at = aggregate.last_message_at
                updated = True
            if not conversation.last_intent or conversation.last_intent.strip() == '':
                last_assistant = _fetch_latest_message_row(user_id, source_conv_id, role='assistant')
                inferred_intent = extract_intent_from_payload(last_assistant._mapping['message_data'] if last_assistant is not None else None)
                if inferred_intent:
                    conversation.last_intent = inferred_intent
                    updated = True
            if updated:
                changed = True
    if changed:
        db.session.commit()

def serialize_preview_entry(record: AIPreviewHistory) -> Dict[str, Any]:
    steps = json_loads_safe(record.steps, [])
    attachments_blob = json_loads_safe(record.attachments, None)
    attachment_summary = None
    diagnostics = None
    clarifications = None
    followups = None
    feature_tags = None
    display_steps = None
    ie_suggestions = json_loads_safe(record.ie_suggestions, None)
    clarifying_questions = json_loads_safe(record.clarifying_questions, None)
    meta_payload = json_loads_safe(record.meta_payload, None)
    if isinstance(attachments_blob, dict) and ('attachmentSummary' in attachments_blob or 'diagnostics' in attachments_blob or 'clarificationOptions' in attachments_blob or ('followups' in attachments_blob) or ('featureTags' in attachments_blob) or ('displaySteps' in attachments_blob)):
        attachment_summary = attachments_blob.get('attachmentSummary')
        diagnostics = attachments_blob.get('diagnostics')
        clarifications = attachments_blob.get('clarificationOptions')
        followups = attachments_blob.get('followups')
        feature_tags = attachments_blob.get('featureTags')
        display_steps = attachments_blob.get('displaySteps')
    else:
        attachment_summary = attachments_blob
    preview_action = None
    base_preview_id = None
    support_token = None
    idx_entry_payload = None
    if isinstance(meta_payload, dict):
        preview_action = meta_payload.get('preview_action') or meta_payload.get('previewAction')
        base_preview_id = meta_payload.get('base_preview_id') or meta_payload.get('basePreviewId')
        support_token = meta_payload.get('supportToken') or meta_payload.get('support_token')
        idx_entry_payload = meta_payload.get('idxEntry') or meta_payload.get('idx_entry')
    created_at = record.client_created_at or record.created_at.isoformat()
    return {'id': record.preview_uid, 'title': record.title, 'steps': steps, 'displaySteps': display_steps, 'notes': record.notes, 'naturalLanguage': record.natural_language, 'supportToken': support_token, 'idxEntry': idx_entry_payload, 'intent': record.intent, 'source': record.source, 'sourceMessageId': record.source_message_id, 'sourceMessageIndex': record.source_message_index, 'attachments': attachment_summary, 'diagnostics': diagnostics, 'clarificationOptions': clarifications, 'clarifyingQuestions': clarifying_questions, 'ieSuggestions': ie_suggestions, 'followups': followups, 'featureTags': feature_tags, 'meta': meta_payload, 'previewAction': preview_action, 'basePreviewId': base_preview_id, 'createdAt': created_at}

@app.errorhandler(413)
def file_too_large(_error):
    return (jsonify({'error': f'File exceeds limit of {MAX_FILE_MB} MB'}), 413)
from blueprints.ai_chat import ai_chat_bp, apply_intent_metadata
app.register_blueprint(ai_chat_bp)
from blueprints.auth import auth_bp
app.register_blueprint(auth_bp)
from blueprints.admin import admin_bp
app.register_blueprint(admin_bp)
from blueprints.cases import cases_bp
app.register_blueprint(cases_bp)
from blueprints.capture_imports import capture_imports_bp
app.register_blueprint(capture_imports_bp)
from blueprints.procedures import procedures_bp
app.register_blueprint(procedures_bp)
from blueprints.compiled_contexts import compiled_contexts_bp
app.register_blueprint(compiled_contexts_bp)

@app.route('/api/migrations/message_ids', methods=['POST'])
@token_required
def migrate_message_ids(current_user):
    log_audit_event('migrate_message_ids', current_user.email, current_user, status='error', message='aliases_disabled')
    return (jsonify({'ok': False, 'error': 'aliases_disabled', 'message': 'aliases are not supported'}), 410)
    "\n    Replace alias messageIds with their current canonical IDs across the authenticated user's\n    saved cases and AI preview history. This helps keep aliases from growing indefinitely.\n    "
    payload = request.get_json(silent=True) or {}
    dry_run = bool(payload.get('dryRun') or payload.get('dry_run'))
    include_previews = payload.get('includePreviews')
    if include_previews is None:
        include_previews = payload.get('include_previews')
    include_previews = True if include_previews is None else bool(include_previews)
    alias_to_canonical: Dict[str, str] = {}
    with AI_ENGINE_MUTEX:
        for msg in ai_engine.messages:
            if not isinstance(msg, dict):
                continue
            canonical = str(msg.get('id') or '').strip()
            if not canonical:
                continue
            aliases = msg.get('aliases')
            if not isinstance(aliases, list):
                continue
            for alias in aliases:
                alias_str = str(alias or '').strip()
                if not alias_str or alias_str == canonical:
                    continue
                alias_to_canonical[alias_str] = canonical
    if not alias_to_canonical:
        log_audit_event('migrate_message_ids', current_user.email, current_user, status='noop', message='no_aliases')
        return (jsonify({'ok': True, 'dryRun': dry_run, 'aliasCount': 0, 'casesUpdated': 0, 'previewsUpdated': 0}), 200)
    cases_examined = 0
    cases_updated = 0
    case_message_ids_updated = 0
    cases = TestCase.query.filter_by(user_id=current_user.id).all()
    for case in cases:
        cases_examined += 1
        content = json_loads_safe(case.content, None)
        if not isinstance(content, dict):
            continue
        seq = content.get('sequence')
        if not isinstance(seq, list):
            continue
        updated_this_case = 0
        for step in seq:
            if not isinstance(step, dict):
                continue
            if step.get('type') != 'message':
                continue
            raw_mid = step.get('messageId') or step.get('message_id')
            if not isinstance(raw_mid, str):
                continue
            mid = raw_mid.strip()
            canonical = alias_to_canonical.get(mid)
            if not canonical or canonical == mid:
                continue
            step['messageId'] = canonical
            if 'message_id' in step:
                step['message_id'] = canonical
            updated_this_case += 1
        if updated_this_case:
            cases_updated += 1
            case_message_ids_updated += updated_this_case
            if not dry_run:
                case.content = json.dumps(content, ensure_ascii=False)
                db.session.add(case)
    previews_examined = 0
    previews_updated = 0
    preview_message_ids_updated = 0

    def replace_message_ids_inplace(node: Any) -> int:
        changed = 0
        if isinstance(node, list):
            for item in node:
                changed += replace_message_ids_inplace(item)
            return changed
        if isinstance(node, dict):
            for key, value in list(node.items()):
                if key in ('messageId', 'message_id') and isinstance(value, str):
                    mid = value.strip()
                    canonical = alias_to_canonical.get(mid)
                    if canonical and canonical != mid:
                        node[key] = canonical
                        changed += 1
                        continue
                changed += replace_message_ids_inplace(value)
            return changed
        return 0
    if include_previews:
        previews = AIPreviewHistory.query.filter_by(user_id=current_user.id).all()
        for preview in previews:
            previews_examined += 1
            changed_any = False
            meta = json_loads_safe(preview.meta_payload, None)
            if isinstance(meta, dict):
                idx_entry = meta.get('idxEntry') or meta.get('idx_entry')
                if isinstance(idx_entry, dict) and isinstance(idx_entry.get('map'), dict):
                    idx_map = dict(idx_entry.get('map') or {})
                    changed_map = 0
                    for token_key, mid_value in list(idx_map.items()):
                        if not isinstance(mid_value, str):
                            continue
                        canonical = alias_to_canonical.get(mid_value.strip())
                        if canonical and canonical != mid_value.strip():
                            idx_map[token_key] = canonical
                            changed_map += 1
                    if changed_map:
                        idx_entry['map'] = idx_map
                        meta['idxEntry'] = idx_entry
                        changed_any = True
                        preview_message_ids_updated += changed_map
                other_changed = replace_message_ids_inplace(meta)
                if other_changed:
                    changed_any = True
                    preview_message_ids_updated += other_changed
            steps_blob = json_loads_safe(preview.steps, None)
            if isinstance(steps_blob, (list, dict)):
                changed_steps = replace_message_ids_inplace(steps_blob)
                if changed_steps:
                    changed_any = True
                    preview_message_ids_updated += changed_steps
            attachments_blob = json_loads_safe(preview.attachments, None)
            if isinstance(attachments_blob, (list, dict)):
                changed_attach = replace_message_ids_inplace(attachments_blob)
                if changed_attach:
                    changed_any = True
                    preview_message_ids_updated += changed_attach
            if changed_any:
                previews_updated += 1
                if not dry_run:
                    if isinstance(meta, dict):
                        preview.meta_payload = json_dumps_safe(meta)
                    if isinstance(steps_blob, (list, dict)):
                        preview.steps = json_dumps_safe(steps_blob)
                    if isinstance(attachments_blob, (list, dict)):
                        preview.attachments = json_dumps_safe(attachments_blob)
                    db.session.add(preview)
    if not dry_run and (cases_updated or previews_updated):
        try:
            db.session.commit()
        except Exception as exc:
            db.session.rollback()
            log_audit_event('migrate_message_ids', current_user.email, current_user, status='error', message=f'commit_failed: {exc}')
            return (jsonify({'ok': False, 'error': 'commit_failed', 'message': 'An internal error occurred'}), 500)
    status = 'success' if cases_updated or previews_updated else 'noop'
    summary = f'dryRun={int(dry_run)} aliases={len(alias_to_canonical)} casesUpdated={cases_updated} previewsUpdated={previews_updated}'
    log_audit_event('migrate_message_ids', current_user.email, current_user, status=status, message=summary[:255])
    return (jsonify({'ok': True, 'dryRun': dry_run, 'aliasCount': len(alias_to_canonical), 'casesExamined': cases_examined, 'casesUpdated': cases_updated, 'caseMessageIdsUpdated': case_message_ids_updated, 'previewsExamined': previews_examined, 'previewsUpdated': previews_updated, 'previewMessageIdsUpdated': preview_message_ids_updated}), 200)

def _case_content_has_non_truth_message_refs(content_obj: Any) -> List[Dict[str, Any]]:
    """
    Enforce persistence rule: saved cases/procedures must not reference pending/custom stubs.

    Users can still preview/apply flows that contain stubs, but must enrich/review them into
    truth before persisting as a saved case/procedure.
    """
    if not isinstance(content_obj, dict):
        return []
    seq = content_obj.get('sequence')
    if not isinstance(seq, list):
        return []
    issues: List[Dict[str, Any]] = []

    def _looks_like_stub_step(step: Dict[str, Any]) -> bool:
        status = str(step.get('docStatus') or step.get('doc_status') or '').strip().lower()
        src = str(step.get('librarySource') or step.get('library_source') or '').strip().lower()
        return status in {'stub', 'stub_invalid', 'preview_only'} or src in {'ai_stub', 'custom'}

    def _is_truth_msg(msg: Any) -> bool:
        if not isinstance(msg, dict):
            return False
        src = str(msg.get('source') or '').strip().lower()
        if src not in ('core', 'ai'):
            return False
        return _doc_status_lower(msg) != 'stub'
    for idx, step in enumerate(seq, start=1):
        if not isinstance(step, dict):
            continue
        if step.get('type') != 'message':
            continue
        raw_mid = step.get('messageId') or step.get('message_id')
        mid = str(raw_mid).strip() if isinstance(raw_mid, str) and str(raw_mid).strip() else ''
        if not mid:
            if _looks_like_stub_step(step):
                issues.append({'step': idx, 'reason': 'stub_step_missing_messageId'})
            continue
        if _looks_like_stub_step(step):
            issues.append({'step': idx, 'messageId': mid, 'reason': 'stub_step_marker'})
            continue
        with AI_ENGINE_MUTEX:
            existing = ai_engine.get_message(mid)
        if existing is None:
            issues.append({'step': idx, 'messageId': mid, 'reason': 'message_not_in_truth'})
            continue
        if not _is_truth_msg(existing):
            src = str((existing or {}).get('source') or '').strip().lower() if isinstance(existing, dict) else ''
            issues.append({'step': idx, 'messageId': mid, 'reason': 'message_in_pending', 'source': src})
    return issues

def normalize_preview_action_value(value: Optional[str]) -> Optional[str]:
    if not value:
        return None
    normalized = str(value).strip().lower()
    if normalized in ('keep', 'replace', 'append', 'clear'):
        return normalized
    return None

def infer_default_preview_action(entry_point: Optional[str], has_steps: bool, edit_target: Optional[str]=None) -> Optional[str]:
    if edit_target == 'ai_preview':
        return 'append' if has_steps else 'keep'
    if edit_target == 'workspace' and entry_point == 'workspace_toolbar' and has_steps:
        return 'append'
    if entry_point == 'ie_drawer':
        return 'keep'
    if entry_point == 'preview_selection':
        return 'replace' if has_steps else 'keep'
    if entry_point == 'workspace_toolbar':
        return 'append' if has_steps else 'keep'
    if has_steps:
        return 'replace'
    return None

def normalize_change_hint(value: Any) -> Optional[str]:
    if value is None:
        return None
    normalized = str(value).strip().lower()
    if normalized in ('expand', 'shrink', 'refactor', 'replace_all', 'auto'):
        return normalized
    if normalized == 'shrink_or_refactor':
        return 'shrink'
    return None

def apply_control_guidance(response_payload: Dict[str, Any], control_payload: Optional[Dict[str, Any]]):
    if not isinstance(control_payload, dict):
        return
    meta = response_payload.get('meta')
    if not isinstance(meta, dict):
        meta = {}
        response_payload['meta'] = meta
    has_full_flow = bool(response_payload.get('full_flow_steps'))
    has_steps = has_full_flow or bool(response_payload.get('test_case_steps'))
    has_action = normalize_preview_action_value(meta.get('preview_action')) is not None
    edit_target = control_payload.get('edit_target')
    focus_preview_id = control_payload.get('focus_preview_id')
    prior_step_count = control_payload.get('prior_step_count')
    user_change_hint = normalize_change_hint(control_payload.get('user_change_hint'))
    expected_change = control_payload.get('expected_change') or (user_change_hint if user_change_hint == 'expand' else None)
    if edit_target == 'ai_preview' and focus_preview_id and has_steps and (not has_full_flow):
        response_payload['test_case_steps'] = []
        response_payload['full_flow_steps'] = []
        meta['preview_action'] = 'keep'
        intents = meta.get('intents') if isinstance(meta.get('intents'), list) else []
        if 'clarify' not in intents:
            intents = list(intents) + ['clarify']
        meta['intents'] = intents
        meta['primary_intent'] = 'clarify'
        clarifying_questions = response_payload.get('clarifying_questions') or response_payload.get('clarifyingQuestions')
        if not clarifying_questions:
            response_payload['clarifying_questions'] = ['Please return the complete flow (full_flow_steps) for this draft instead of a partial patch.']
        if not response_payload.get('natural_language'):
            response_payload['natural_language'] = 'I need to update the draft with a complete flow. Please resend the full flow_steps including existing and new parts.'
        return
    if edit_target == 'ai_preview' and focus_preview_id and has_full_flow and isinstance(prior_step_count, int) and (prior_step_count > 0) and (expected_change == 'expand'):
        new_steps = response_payload.get('full_flow_steps') or []
        if isinstance(new_steps, list) and len(new_steps) < prior_step_count:
            response_payload['full_flow_steps'] = []
            meta['preview_action'] = 'keep'
            intents = meta.get('intents') if isinstance(meta.get('intents'), list) else []
            if 'clarify' not in intents:
                intents = list(intents) + ['clarify']
            meta['intents'] = intents
            meta['primary_intent'] = 'clarify'
            if not response_payload.get('clarifying_questions'):
                response_payload['clarifying_questions'] = ['Your last edit produced fewer steps than the current draft. Please return a full flow that preserves existing steps unless you explicitly intend to remove them.']
            if not response_payload.get('natural_language'):
                response_payload['natural_language'] = 'The returned flow is shorter than the current draft. Please resend the complete flow, keeping the existing steps and adding your changes.'
            return
    if edit_target == 'ai_preview' and focus_preview_id and has_steps and (not has_action):
        meta['preview_action'] = 'replace'
        has_action = True
    if edit_target == 'workspace' and (not focus_preview_id) and has_steps and (not has_action):
        meta['preview_action'] = 'append'
        has_action = True
    desired_preview_action = normalize_preview_action_value(meta.get('preview_action'))
    hint_preview_action = normalize_preview_action_value(control_payload.get('preview_action_hint'))
    if not desired_preview_action:
        inferred = hint_preview_action or infer_default_preview_action(control_payload.get('entry_point'), has_steps, edit_target)
        if inferred:
            meta['preview_action'] = inferred
    allowed_intents = control_payload.get('allowed_intents')
    if isinstance(allowed_intents, (list, tuple)) and allowed_intents:
        allowed_norm = [str(intent).strip() for intent in allowed_intents if isinstance(intent, str) and intent.strip()]
        allowed_set = {intent for intent in allowed_norm if intent}
        if allowed_set:
            if isinstance(meta.get('core_intents'), list):
                filtered = [intent for intent in meta['core_intents'] if intent in allowed_set]
                if filtered:
                    meta['core_intents'] = filtered
                else:
                    meta.pop('core_intents', None)
            primary_core = meta.get('primary_core_intent')
            if primary_core not in allowed_set:
                if meta.get('core_intents'):
                    meta['primary_core_intent'] = meta['core_intents'][0]
                elif allowed_norm:
                    meta['primary_core_intent'] = allowed_norm[0]
    if not meta.get('core_intents') and isinstance(meta.get('primary_core_intent'), str):
        meta['core_intents'] = [meta['primary_core_intent']]

def enforce_troubleshoot_guardrails(response_payload: Dict[str, Any]):
    """
    For troubleshoot intent, bias toward diagnostics + clarifications and avoid unintended edits.
    """
    if not isinstance(response_payload, dict):
        return
    meta = response_payload.get('meta') or {}
    primary = meta.get('primary_intent') or meta.get('primary_core_intent')
    if primary != 'troubleshoot':
        return
    if not meta.get('preview_action'):
        meta['preview_action'] = 'keep'
        response_payload['meta'] = meta
    diagnostics = response_payload.get('diagnostics') or []
    clar_qs = response_payload.get('clarifying_questions') or response_payload.get('clarifyingQuestions') or []
    if not diagnostics and (not clar_qs):
        response_payload['clarifying_questions'] = ['What symptoms/logs do you see, and which steps or IEs are failing?']

def enforce_explainer_guardrails(response_payload: Dict[str, Any]):
    """
    For explain/clarify/summarize intents, avoid unintended structural edits.
    """
    if not isinstance(response_payload, dict):
        return
    meta = response_payload.get('meta') or {}
    primary = meta.get('primary_intent') or meta.get('primary_core_intent')
    if primary not in ('explain_flow', 'clarify', 'summarize'):
        return
    if not meta.get('preview_action'):
        meta['preview_action'] = 'keep'
        response_payload['meta'] = meta
    allowed = meta.get('allowed_core_intents') or meta.get('core_intents') or []
    allow_steps = 'edit_case' in allowed or 'generate_case' in allowed
    if primary in ('explain_flow', 'summarize') and response_payload.get('test_case_steps') and (not allow_steps):
        response_payload['test_case_steps'] = []
    if primary == 'clarify' and (not response_payload.get('clarifying_questions')):
        response_payload['clarifying_questions'] = ['What specifically do you need clarified about the selected steps or IEs?']

def normalize_explainer_trace(response_payload: Dict[str, Any], focus_ie_context: Optional[Dict[str, Any]]=None):
    """
    Ensure trace honesty: when no FOCUS_IE occurrences, mark as speculative.
    """
    if not isinstance(response_payload, dict):
        return
    meta = response_payload.get('meta') or {}
    primary = meta.get('primary_intent') or meta.get('primary_core_intent')
    if primary not in ('explain_flow', 'summarize', 'clarify'):
        return
    focus_ie_block = focus_ie_context or response_payload.get('focus_ie') or None
    has_occurrences = False
    if isinstance(focus_ie_block, dict):
        occ = focus_ie_block.get('occurrences')
        has_occurrences = bool(occ)
    trace_mode = 'grounded' if has_occurrences else 'speculative'
    meta['trace_mode'] = trace_mode
    response_payload['meta'] = meta

def normalize_explanations(response_payload: Dict[str, Any]):
    """
    Ensure explanation items have expected fields and trace-related structure.
    """
    if not isinstance(response_payload, dict):
        return
    items = response_payload.get('explanations')
    if not isinstance(items, list):
        return
    normalized = []
    for item in items:
        if not isinstance(item, dict):
            continue
        entry = dict(item)
        entry.setdefault('summary', entry.get('title') or '')
        entry.setdefault('details', entry.get('natural_language') or '')
        entry.setdefault('spec_refs', entry.get('spec_refs') or [])
        entry.setdefault('what_if', entry.get('what_if') or '')
        normalized.append(entry)
    response_payload['explanations'] = normalized

def normalize_response_payload(response_payload: Dict[str, Any]):
    """
    Lightweight normalization to reduce malformed fields from LLM outputs.
    """
    if not isinstance(response_payload, dict):
        return
    meta = response_payload.get('meta')
    if not isinstance(meta, dict):
        meta = {}
        response_payload['meta'] = meta
    if 'clarifyingQuestions' in response_payload and 'clarifying_questions' not in response_payload:
        response_payload['clarifying_questions'] = response_payload.pop('clarifyingQuestions')
    if 'ieSuggestions' in response_payload and 'ie_suggestions' not in response_payload:
        response_payload['ie_suggestions'] = response_payload.pop('ieSuggestions')
    for key in ('test_case_steps', 'full_flow_steps', 'diagnostics', 'ie_suggestions', 'clarifying_questions'):
        val = response_payload.get(key)
        if val is None:
            continue
        if not isinstance(val, list):
            response_payload[key] = [val] if val else []
    preview_action = normalize_preview_action_value(meta.get('preview_action'))
    if preview_action:
        meta['preview_action'] = preview_action
    if meta.get('primary_intent') and (not meta.get('primary_core_intent')):
        meta['primary_core_intent'] = meta['primary_intent']
    if meta.get('primary_core_intent') and (not meta.get('primary_intent')):
        meta['primary_intent'] = meta['primary_core_intent']

def infer_message_key_type(mk: Dict[str, Any]) -> Optional[str]:
    """
    Best-effort fill for missing message_key.type.

    We keep this conservative and deterministic: prefer strong cues in protocol fields
    (HTTP status, SIP status) and common message name suffixes (Request/Response/etc.).
    """
    if not isinstance(mk, dict):
        return None
    if mk.get('type'):
        return str(mk.get('type')).strip() or None
    proto = str(mk.get('protocol') or '').strip().upper()
    msg = str(mk.get('message') or '').strip()
    msg_up = msg.upper()
    if proto == 'HTTP/SBI':
        http = mk.get('http') if isinstance(mk.get('http'), dict) else {}
        if http.get('status'):
            return 'Response'
        if http.get('method'):
            return 'Request'
        return None
    if proto == 'SIP':
        sip = mk.get('sip') if isinstance(mk.get('sip'), dict) else {}
        if mk.get('sip_status') or sip.get('status') or sip.get('code'):
            return 'Response'
        if mk.get('sip_method') or sip.get('method') or sip.get('request_method'):
            return 'Request'
        return None
    if any((token in msg_up for token in ('REJECT', 'FAIL', 'FAILURE', 'ERROR', 'DENY', 'ABORT'))):
        return 'Reject'
    if any((token in msg_up for token in ('RESPONSE', 'ACCEPT', 'COMPLETE', 'ACK', 'SETUP', 'ANSWER', 'CONFIRM'))):
        return 'Response'
    if any((token in msg_up for token in ('REQUEST', 'COMMAND', 'QUERY', 'INDICATION', 'NOTIFICATION', 'UPDATE', 'INIT'))):
        return 'Request'
    return 'Request'
HTTP_METHOD_TOKENS = {'GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'}
CONTEXT_PAIRING_PROTOCOLS = {'HTTP/SBI', 'SIP', 'DIAMETER', 'PFCP', 'GTPV2-C', 'GTPV1-C'}

def _coerce_token_str(value: Any) -> Optional[str]:
    if value is None:
        return None
    try:
        text = str(value).strip()
    except Exception:
        return None
    return text or None

def _normalize_protocol_for_context(value: Any) -> Optional[str]:
    """
    Lightweight protocol alias normalization for cross-step context checks.

    Keep this conservative (avoid ambiguous mappings like generic "GTP").
    Returns an uppercase protocol string (except HTTP/SBI keeps the slash).
    """
    token = _coerce_token_str(value)
    if not token:
        return None
    raw = token.strip()
    up = raw.upper()
    alias_map = {'SBI': 'HTTP/SBI', 'HTTP-SBI': 'HTTP/SBI', 'HTTP_SBI': 'HTTP/SBI', 'HTTPSBI': 'HTTP/SBI', 'HTTP/SBI': 'HTTP/SBI', 'GTPV2C': 'GTPV2-C', 'GTPV2': 'GTPV2-C', 'GTPV1': 'GTPV1-C', 'GTP1': 'GTPV1-C'}
    if up in alias_map:
        return alias_map[up]
    if up in ('GTP', 'GTP-C', 'GTPC'):
        return None
    return up

def _infer_kind_from_type_value(value: Any) -> Optional[str]:
    token = _coerce_token_str(value)
    if not token:
        return None
    low = token.strip().lower()
    if low.startswith('req') or low in ('request', 'command'):
        return 'request'
    if low.startswith('res') or low.startswith('ans') or low in ('answer',):
        return 'response'
    if low.startswith('rej') or low in ('reject',):
        return 'response'
    return None

def _infer_http_sbi_kind_from_message_id(mid: str) -> Optional[str]:
    """
    Best-effort request/response classifier for HTTP/SBI when only message_id is available.

    We keep it conservative and deterministic: prefer a trailing ".<VERB>" segment (POST/200/etc.)
    and fall back to common name markers ("_request"/"_response").
    """
    if not isinstance(mid, str) or not mid.strip():
        return None
    parts = parse_message_id(mid)
    if not parts:
        return None
    if str(parts.get('protocol') or '').strip().upper() != 'HTTP/SBI':
        return None
    msg = str(parts.get('message') or '').strip()
    if not msg:
        return None
    msg_up = msg.upper()
    last_seg = msg.split('.')[-1].strip().upper() if '.' in msg else ''
    if last_seg.isdigit():
        return 'response'
    if last_seg in HTTP_METHOD_TOKENS:
        return 'request'
    if any((token in msg_up for token in ('_RESPONSE', '-RESPONSE', 'RESPONSE_'))):
        return 'response'
    if any((token in msg_up for token in ('_REQUEST', '-REQUEST', 'REQUEST_'))):
        return 'request'
    return None

def _infer_kind_from_message_id(mid: str, parts: Optional[Dict[str, str]]=None) -> Optional[str]:
    """
    Best-effort request/response classifier when only message_id is available.

    Keep this conservative: only classify when we have strong cues (HTTP verb/status,
    SIP status code prefix, Diameter acronym Request/Answer suffix, or explicit markers).
    """
    if not isinstance(mid, str) or not mid.strip():
        return None
    parsed = parts if isinstance(parts, dict) else parse_message_id(mid)
    if not parsed:
        return None
    proto = _normalize_protocol_for_context(parsed.get('protocol'))
    msg = str(parsed.get('message') or '').strip()
    if not proto or not msg:
        return None
    if proto == 'HTTP/SBI':
        return _infer_http_sbi_kind_from_message_id(mid)
    msg_last = msg.split('.')[-1].strip()
    msg_up = msg_last.upper() if msg_last else msg.upper()
    if proto == 'SIP':
        if re.match('^[1-6]\\\\d{2}\\\\b', msg.strip()):
            return 'response'
        return 'request'
    if proto == 'DIAMETER':
        if 'ANSWER' in msg_up:
            return 'response'
        if 'REQUEST' in msg_up:
            return 'request'
        token = re.sub('[^A-Z0-9]', '', msg_up)
        if token.isalpha() and token.isupper() and (2 <= len(token) <= 4):
            if token.endswith('A'):
                return 'response'
            if token.endswith('R'):
                return 'request'
        return None
    if 'RESPONSE' in msg_up or 'ANSWER' in msg_up:
        return 'response'
    if 'REQUEST' in msg_up or 'COMMAND' in msg_up:
        return 'request'
    return None

def validate_flow_context(flow: List[Any], idx_entry: Dict[str, Any]) -> Tuple[List[str], Dict[int, List[str]]]:
    """
    Cross-step validator for strong contextual inconsistencies.

    This is intentionally conservative: it only flags high-confidence issues that should
    block applying a draft flow (while still allowing preview display).

    Strong rule (apply-blocking):
    - For request/response protocols (HTTP/SBI, SIP, DIAMETER, PFCP, GTPv2-C, GTPv1-C),
      a response/answer must have a prior request in the opposite direction.
      (Supports mixing message_idx and message_key by classifying idx steps via message_id/library type.)
    """
    issues: List[str] = []
    per_step_errors: Dict[int, List[str]] = {}
    mapping = idx_entry.get('map', {}) if isinstance(idx_entry, dict) else {}
    seen_requests: Dict[str, set] = defaultdict(set)

    def record_request(proto: str, src: str, dst: str) -> None:
        seen_requests[proto].add((src.lower(), dst.lower()))

    def has_prior_request(proto: str, src: str, dst: str) -> bool:
        return (src.lower(), dst.lower()) in seen_requests.get(proto, set())

    def mark_error(step_index: int, message: str) -> None:
        issues.append(f'step_{step_index + 1}: {message}')
        per_step_errors.setdefault(step_index, []).append(message)
    for idx, raw in enumerate(flow or []):
        proto_upper: Optional[str] = None
        src: Optional[str] = None
        dst: Optional[str] = None
        interface: Optional[str] = None
        kind: Optional[str] = None
        if isinstance(raw, dict):
            mk_raw = raw.get('message_key') or raw.get('messageKey')
            if isinstance(mk_raw, dict):
                mk = normalize_message_key_payload(mk_raw, src_node=raw.get('srcNode') or mk_raw.get('from') or mk_raw.get('srcNode') or raw.get('from'), dst_node=raw.get('dstNode') or mk_raw.get('to') or mk_raw.get('dstNode') or raw.get('to'), src_alias=raw.get('src') or mk_raw.get('src'), dst_alias=raw.get('dst') or mk_raw.get('dst'))
                proto_upper = _normalize_protocol_for_context(mk.get('protocol'))
                src = _coerce_token_str(mk.get('from') or mk.get('srcNode') or raw.get('srcNode') or raw.get('from'))
                dst = _coerce_token_str(mk.get('to') or mk.get('dstNode') or raw.get('dstNode') or raw.get('to'))
                if proto_upper == 'HTTP/SBI':
                    http = mk.get('http') if isinstance(mk.get('http'), dict) else {}
                    status = http.get('status') if isinstance(http, dict) else None
                    if status is None:
                        status = http.get('statusCode') if isinstance(http, dict) else None
                    if status is None:
                        status = http.get('status_code') if isinstance(http, dict) else None
                    if status is None:
                        status = mk.get('http_status') or mk.get('httpStatus')
                    method = http.get('method') if isinstance(http, dict) else None
                    if method is None:
                        method = mk.get('http_method') or mk.get('httpMethod') or mk.get('method')
                    interface = _coerce_token_str(mk.get('interface') or mk.get('service') or (http.get('interface') if isinstance(http, dict) else None))
                    if status is not None and str(status).strip() != '':
                        kind = 'response'
                    elif method:
                        kind = 'request'
                elif proto_upper == 'SIP':
                    sip = mk.get('sip') if isinstance(mk.get('sip'), dict) else {}
                    status = sip.get('status') or sip.get('code') or mk.get('sip_status') or mk.get('sipStatus')
                    method = sip.get('method') or sip.get('request_method') or mk.get('sip_method') or mk.get('sipMethod')
                    if status is not None and str(status).strip() != '':
                        kind = 'response'
                    elif method:
                        kind = 'request'
                if kind is None:
                    kind = _infer_kind_from_type_value(mk.get('type'))
            if proto_upper is None:
                idx_token = raw.get('message_idx') if raw.get('message_idx') is not None else raw.get('messageIdx')
                if isinstance(idx_token, list) and idx_token:
                    idx_token = idx_token[0]
                mid = None
                if idx_token is not None:
                    idx_str = str(idx_token).strip()
                    if idx_str:
                        mid = mapping.get(idx_str)
                if not mid:
                    mid = raw.get('message_id') or raw.get('messageId')
                if isinstance(mid, str) and mid.strip():
                    parts = parse_message_id(mid)
                    if parts:
                        proto_upper = _normalize_protocol_for_context(parts.get('protocol'))
                        src = _coerce_token_str(parts.get('src'))
                        dst = _coerce_token_str(parts.get('dst'))
                        kind = _infer_kind_from_message_id(mid, parts)
                        if kind is None:
                            msg = MESSAGE_LOOKUP.get(mid) if isinstance(MESSAGE_LOOKUP, dict) else None
                            if isinstance(msg, dict) and msg.get('type') is not None:
                                kind = _infer_kind_from_type_value(msg.get('type'))
        elif isinstance(raw, str):
            mid_candidate = resolve_message_id(raw, idx_entry) if isinstance(idx_entry, dict) else str(raw)
            if isinstance(mid_candidate, str) and mid_candidate.strip():
                parts = parse_message_id(mid_candidate)
                if parts:
                    proto_upper = _normalize_protocol_for_context(parts.get('protocol'))
                    src = _coerce_token_str(parts.get('src'))
                    dst = _coerce_token_str(parts.get('dst'))
                    kind = _infer_kind_from_message_id(mid_candidate, parts)
                    if kind is None:
                        msg = MESSAGE_LOOKUP.get(mid_candidate) if isinstance(MESSAGE_LOOKUP, dict) else None
                        if isinstance(msg, dict) and msg.get('type') is not None:
                            kind = _infer_kind_from_type_value(msg.get('type'))
        if proto_upper not in CONTEXT_PAIRING_PROTOCOLS or not kind or (not src) or (not dst):
            continue
        if kind == 'request':
            record_request(proto_upper, src, dst)
            continue
        if kind == 'response':
            if not has_prior_request(proto_upper, dst, src):
                mark_error(idx, f'{proto_upper} response has no prior request ({dst}->{src})')
            continue
    return (issues, per_step_errors)

def _validate_step(step: Dict[str, Any], issues: List[str], idx: int) -> bool:
    mk_field = 'message_key' if isinstance(step.get('message_key'), dict) else 'messageKey'
    mk_raw = step.get(mk_field)
    mk = mk_raw if isinstance(mk_raw, dict) else None
    if mk:
        mk_norm = normalize_message_key_payload(mk, src_node=step.get('srcNode') or mk.get('srcNode') or mk.get('from'), dst_node=step.get('dstNode') or mk.get('dstNode') or mk.get('to'), src_alias=step.get('src') or mk.get('src'), dst_alias=step.get('dst') or mk.get('dst'))
        if mk_norm != mk:
            step[mk_field] = mk_norm
            mk = mk_norm
    midx = step.get('message_idx') or step.get('messageIdx')
    valid = True
    if mk and midx:
        issues.append(f'step_{idx}: both message_idx and message_key present')
        valid = False
    if not mk and (not midx):
        issues.append(f'step_{idx}: missing message_idx and message_key')
        valid = False
    if mk:
        if not mk.get('message'):
            auto_name = build_http_message_name_from_key(mk)
            if auto_name:
                mk['message'] = auto_name
        if not mk.get('type'):
            inferred = infer_message_key_type(mk)
            if inferred:
                mk['type'] = inferred
        required = ['family', 'protocol', 'message', 'type', 'from', 'to']
        missing = [f for f in required if not mk.get(f)]
        if missing:
            issues.append(f"step_{idx}: message_key missing {', '.join(missing)}")
            return False
        try:
            built = build_message_id_from_key(mk)
            built_payload = (built or {}).get('payload') if isinstance(built, dict) else None
            if isinstance(built_payload, dict):
                for field in ('family', 'protocol', 'message', 'from', 'to', 'release'):
                    if built_payload.get(field):
                        mk[field] = built_payload[field]
            new_id = (built or {}).get('message_id')
            if new_id and (not step.get('message_id')):
                step['message_id'] = new_id
        except Exception as exc:
            issues.append(f'step_{idx}: failed to build message_id from message_key ({exc})')
            return False
        proto = mk.get('protocol')
        if proto == 'HTTP/SBI':
            http = mk.get('http') or {}
            status = None
            if isinstance(http, dict):
                status = http.get('status') or http.get('statusCode') or http.get('status_code')
            if status is None:
                status = mk.get('http_status') or mk.get('httpStatus') or mk.get('httpStatusCode')
            if not ((http.get('method') if isinstance(http, dict) else None) or status):
                issues.append(f'step_{idx}: HTTP/SBI missing http.method or http.status')
                valid = False
            if not mk.get('interface'):
                issues.append(f'step_{idx}: HTTP/SBI missing interface')
                valid = False
    return valid

def validate_and_harden_response(response_payload: Dict[str, Any]):
    """Attach diagnostics/clarifications for structurally invalid steps."""
    if not isinstance(response_payload, dict):
        return
    issues: List[str] = []
    for key in ('test_case_steps', 'full_flow_steps'):
        steps = response_payload.get(key)
        if not isinstance(steps, list):
            continue
        kept: List[Dict[str, Any]] = []
        for idx, step in enumerate(steps, start=1):
            if not isinstance(step, dict):
                continue
            valid = _validate_step(step, issues, idx)
            if valid:
                kept.append(step)
        response_payload[key] = kept
    if not issues:
        return
    diags = response_payload.get('diagnostics')
    if not isinstance(diags, list):
        diags = []
    for issue in issues:
        diags.append({'id': None, 'severity': 'error', 'title': 'Flow validation failed', 'description': issue, 'related_step_ids': [], 'related_ie_ids': []})
    response_payload['diagnostics'] = diags
    clar = response_payload.get('clarifying_questions')
    if not isinstance(clar, list) or not clar:
        response_payload['clarifying_questions'] = ['Please provide complete message_key fields (family/protocol/message/type/from/to) and required protocol fields (HTTP/SBI: interface + http.method/status).']
    meta = response_payload.get('meta') or {}
    meta['preview_action'] = meta.get('preview_action') or 'keep'
    meta.setdefault('primary_intent', meta.get('primary_core_intent'))
    response_payload['meta'] = meta

def normalize_steps_against_idx_entry(response_payload: Dict[str, Any], idx_entry: Dict[str, Any], *, force_message_key_only: bool=False) -> None:
    """
    Ensure step collections are in the same "generated step" shape across all AI paths.

    Important: the 3-stage pipeline can return raw step dicts (message_idx/message_key),
    but the UI expects resolved messageId + canonicalized message_key. We reuse the same
    build_steps_from_unified() normalization as the classic assistant path.
    """
    if not isinstance(response_payload, dict) or not isinstance(idx_entry, dict):
        return
    for key in ('test_case_steps', 'full_flow_steps'):
        raw_steps = response_payload.get(key)
        if isinstance(raw_steps, list) and raw_steps:
            response_payload[key] = build_steps_from_unified(raw_steps, idx_entry, force_message_key_only=force_message_key_only)
    for key in ('preview_test_case_steps', 'preview_full_flow_steps'):
        raw_steps = response_payload.get(key)
        if isinstance(raw_steps, list) and raw_steps:
            response_payload[key] = build_preview_steps_from_raw(raw_steps, idx_entry)
if __name__ == '__main__':
    debug_mode = _get_app_setting_bool('FLASK_DEBUG', False)
    port = int(_get_app_setting_int('PORT', 5000))
    review_dir = os.environ.get('CALLFLOW_VISIO_REVIEW_DIR', '').strip()
    review_sha = os.environ.get('CALLFLOW_VISIO_REVIEW_SHA256', '').strip()
    review_manifest = os.environ.get('CALLFLOW_VISIO_REVIEW_MANIFEST', '').strip()
    if bool(review_dir) != bool(review_sha):
        raise SystemExit('CALLFLOW_VISIO_REVIEW_DIR and CALLFLOW_VISIO_REVIEW_SHA256 must be set together')
    if review_manifest and review_dir:
        raise SystemExit('Configure either a Visio review manifest or one Visio review directory')
    if review_manifest:
        from utils.visio_source_cases import install_recording_review_manifest
        install_recording_review_manifest(app, review_manifest)
    elif review_dir:
        from utils.visio_source_cases import install_recording_review
        install_recording_review(app, review_dir, review_sha)
    app.run(host='127.0.0.1', debug=debug_mode, port=port)

"""Admin blueprint: AI routing, health, upstreams, model management, settings, users, audit."""
import glob
import json
import os
import time
import threading
from typing import Any, Dict, List, Optional, Tuple

from flask import Blueprint, request, jsonify, has_request_context, g
import requests
from sqlalchemy import func

from ai_upstreams import AIUpstreamHealth
from database import db, User, AuditLog, AppSetting, AIUpstreamModelCatalog
from utils.auth_helpers import token_required, ensure_admin, utcnow

admin_bp = Blueprint("admin", __name__)


@admin_bp.route('/api/admin/ai/routing', methods=['GET'])
@admin_bp.route('/api/admin/ai/defaults', methods=['GET'])  # Back-compat alias.
@token_required
def admin_get_ai_routing(current_user):
    import server
    resp = server.ensure_admin(current_user)
    if resp:
        return resp
    server.ensure_ai_upstream_dynamic_loaded()
    effective = server.get_effective_ai_defaults()
    window_global, cap_global = server._effective_ai_server_rate_limit()
    available = server._count_available_default_ai_upstreams()
    rate_cfg, rate_overrides = server._read_ai_server_rate_limit_config()
    pool_has_key = False
    try:
        if getattr(server.AI_UPSTREAM_POOL, "upstreams", None):
            with server.AI_UPSTREAM_LOCK:
                candidates = server.AI_UPSTREAM_POOL.candidates(advance_cursor=False)
            for up in candidates or []:
                if up and getattr(up, 'key', None):
                    pool_has_key = True
                    break
    except Exception:
        pool_has_key = False
    return jsonify({
        'stream': bool(effective.get('stream')),
        'has_key': bool(effective.get('has_key')) or pool_has_key,
        'strategy': str(effective.get('strategy') or ''),
        'upstream_name': str(effective.get('upstream_name') or ''),
        'model_priority': bool(effective.get('model_priority')),
        'exploration_rate': float(effective.get('exploration_rate') or 0.0),
        'exploration_min_calls': int(effective.get('exploration_min_calls') or 0),
        'connect_timeout_secs': int(effective.get('connect_timeout_secs') or 0),
        'upstream_timeout_secs': int(effective.get('upstream_timeout_secs') or 0),
        'upstream_allowlist': list(effective.get('upstream_allowlist') or []),
        'upstream_denylist': list(effective.get('upstream_denylist') or []),
        'model_allowlist': list(effective.get('model_allowlist') or []),
        'model_denylist': list(effective.get('model_denylist') or []),
        'server_rate_limit_window_secs': int(rate_cfg.get('window_secs') or 0),
        'server_rate_limit_max_requests': int(rate_cfg.get('max_requests') or 0),
        'server_rate_limit_scale_by_available_upstreams': bool(rate_cfg.get('scale_by_available_upstreams')),
        'server_rate_limit_scale_cap': int(rate_cfg.get('scale_cap') or 0),
        'server_rate_limit_effective_max_requests': int(cap_global),
        'server_rate_limit_available_upstreams': int(available),
        'overrides': {**(effective.get('overrides') or {}), **(rate_overrides or {})},
    }), 200


@admin_bp.route('/api/admin/ai/health', methods=['GET'])
@token_required
def admin_get_ai_health(current_user):
    import server
    resp = server.ensure_admin(current_user)
    if resp:
        return resp
    effective = server.get_effective_ai_health_settings()
    return jsonify({
        'enabled': bool(effective.get('enabled')),
        'penalty_weight': float(effective.get('penalty_weight') or 0.0),
        'window_mins': int(effective.get('window_mins') or 0),
        'min_calls': int(effective.get('min_calls') or 0),
        'overrides': effective.get('overrides') or {},
    }), 200


@admin_bp.route('/api/admin/ai/routing', methods=['PUT'])
@admin_bp.route('/api/admin/ai/defaults', methods=['PUT'])  # Back-compat alias.
@token_required
def admin_update_ai_routing(current_user):
    import server
    resp = server.ensure_admin(current_user)
    if resp:
        return resp
    data = request.get_json(silent=True) or {}
    patch: Dict[str, Any] = {}

    if 'stream' in data:
        raw_stream = data.get('stream')
        if raw_stream is None:
            patch['stream'] = None
        else:
            stream_value = raw_stream if isinstance(raw_stream, bool) else server._parse_bool_setting(str(raw_stream))
            if stream_value is None:
                return jsonify({'message': 'Invalid stream value'}), 400
            patch['stream'] = bool(stream_value)

    if 'strategy' in data:
        raw_strategy = data.get('strategy')
        if raw_strategy is None or str(raw_strategy).strip() == '':
            patch['strategy'] = None
        else:
            normalized = server._normalize_routing_strategy(raw_strategy)
            if not normalized:
                return jsonify({'message': 'Invalid strategy value'}), 400
            patch['strategy'] = normalized

    if 'upstream_name' in data:
        raw_name = data.get('upstream_name')
        if raw_name is None or str(raw_name).strip() == '':
            patch['upstream_name'] = None
        else:
            normalized = server._normalize_upstream_name(raw_name)
            if not normalized:
                return jsonify({'message': 'Invalid upstream_name value'}), 400
            patch['upstream_name'] = normalized

    # Legacy (schema v2) fields: accept but store as strategy.
    if 'strategy' not in patch and ('routing_policy' in data or 'upstream_strategy' in data):
        raw_policy = data.get('routing_policy')
        raw_upstream_strategy = data.get('upstream_strategy')
        normalized_policy = server._normalize_routing_policy(raw_policy) if raw_policy is not None else None
        normalized_upstream = server._normalize_upstream_strategy(raw_upstream_strategy) if raw_upstream_strategy is not None else None
        if normalized_policy == 'auto':
            patch['strategy'] = 'ucb'
        elif normalized_upstream:
            patch['strategy'] = normalized_upstream
        elif raw_policy is None or str(raw_policy).strip() == '':
            # Caller explicitly cleared the legacy policy/strategy.
            patch['strategy'] = None
        else:
            # heuristic/default
            patch['strategy'] = 'priority'

    if 'exploration_rate' in data:
        raw_rate = data.get('exploration_rate')
        if raw_rate is None or (isinstance(raw_rate, str) and not raw_rate.strip()):
            patch['exploration_rate'] = None
        else:
            parsed = server._parse_optional_float(raw_rate)
            if parsed is None or parsed < 0:
                return jsonify({'message': 'Invalid exploration_rate value'}), 400
            patch['exploration_rate'] = max(0.0, min(0.5, float(parsed)))

    if 'exploration_min_calls' in data:
        raw_min_calls = data.get('exploration_min_calls')
        if raw_min_calls is None or (isinstance(raw_min_calls, str) and not str(raw_min_calls).strip()):
            patch['exploration_min_calls'] = None
        else:
            parsed = server._parse_non_negative_int(raw_min_calls)
            if parsed is None:
                return jsonify({'message': 'Invalid exploration_min_calls value'}), 400
            patch['exploration_min_calls'] = max(0, int(parsed))

    if 'connect_timeout_secs' in data:
        raw_value = data.get('connect_timeout_secs')
        if raw_value is None or (isinstance(raw_value, str) and not str(raw_value).strip()):
            patch['connect_timeout_secs'] = None
        else:
            parsed = server._parse_optional_int(raw_value)
            if parsed is None:
                return jsonify({'message': 'Invalid connect_timeout_secs value'}), 400
            patch['connect_timeout_secs'] = int(parsed)

    if 'upstream_timeout_secs' in data:
        raw_value = data.get('upstream_timeout_secs')
        if raw_value is None or (isinstance(raw_value, str) and not str(raw_value).strip()):
            patch['upstream_timeout_secs'] = None
        else:
            parsed = server._parse_optional_int(raw_value)
            if parsed is None:
                return jsonify({'message': 'Invalid upstream_timeout_secs value'}), 400
            patch['upstream_timeout_secs'] = int(parsed)

    if 'upstream_allowlist' in data:
        raw_list = data.get('upstream_allowlist')
        empty = raw_list is None or (isinstance(raw_list, str) and not raw_list.strip()) or (isinstance(raw_list, (list, tuple)) and not raw_list)
        if empty:
            patch['upstream_allowlist'] = None
        else:
            normalized = [server._normalize_upstream_name(v) for v in server._normalize_string_list(raw_list)]
            cleaned = [v for v in normalized if v]
            if not cleaned:
                return jsonify({'message': 'Invalid upstream_allowlist value'}), 400
            patch['upstream_allowlist'] = cleaned

    if 'upstream_denylist' in data:
        raw_list = data.get('upstream_denylist')
        empty = raw_list is None or (isinstance(raw_list, str) and not raw_list.strip()) or (isinstance(raw_list, (list, tuple)) and not raw_list)
        if empty:
            patch['upstream_denylist'] = None
        else:
            normalized = [server._normalize_upstream_name(v) for v in server._normalize_string_list(raw_list)]
            cleaned = [v for v in normalized if v]
            if not cleaned:
                return jsonify({'message': 'Invalid upstream_denylist value'}), 400
            patch['upstream_denylist'] = cleaned

    if 'model_allowlist' in data:
        raw_list = data.get('model_allowlist')
        empty = raw_list is None or (isinstance(raw_list, str) and not raw_list.strip()) or (isinstance(raw_list, (list, tuple)) and not raw_list)
        if empty:
            patch['model_allowlist'] = None
        else:
            cleaned = server._normalize_string_list(raw_list)
            if not cleaned:
                return jsonify({'message': 'Invalid model_allowlist value'}), 400
            patch['model_allowlist'] = cleaned

    if 'model_denylist' in data:
        raw_list = data.get('model_denylist')
        empty = raw_list is None or (isinstance(raw_list, str) and not raw_list.strip()) or (isinstance(raw_list, (list, tuple)) and not raw_list)
        if empty:
            patch['model_denylist'] = None
        else:
            cleaned = server._normalize_string_list(raw_list)
            if not cleaned:
                return jsonify({'message': 'Invalid model_denylist value'}), 400
            patch['model_denylist'] = cleaned

    if 'model_priority' in data:
        raw_value = data.get('model_priority')
        if raw_value is None:
            patch['model_priority'] = None
        else:
            parsed = raw_value if isinstance(raw_value, bool) else server._parse_bool_setting(str(raw_value))
            if parsed is None:
                return jsonify({'message': 'Invalid model_priority value'}), 400
            patch['model_priority'] = bool(parsed)

    if 'server_rate_limit_window_secs' in data:
        raw_window = data.get('server_rate_limit_window_secs')
        if raw_window is None or (isinstance(raw_window, str) and not str(raw_window).strip()):
            patch['server_rate_limit_window_secs'] = None
        else:
            parsed = server._parse_non_negative_int(raw_window)
            if parsed is None:
                return jsonify({'message': 'Invalid server_rate_limit_window_secs value'}), 400
            patch['server_rate_limit_window_secs'] = int(parsed)

    if 'server_rate_limit_max_requests' in data:
        raw_cap = data.get('server_rate_limit_max_requests')
        if raw_cap is None or (isinstance(raw_cap, str) and not str(raw_cap).strip()):
            patch['server_rate_limit_max_requests'] = None
        else:
            parsed = server._parse_non_negative_int(raw_cap)
            if parsed is None:
                return jsonify({'message': 'Invalid server_rate_limit_max_requests value'}), 400
            patch['server_rate_limit_max_requests'] = int(parsed)

    if 'server_rate_limit_scale_by_available_upstreams' in data:
        raw_flag = data.get('server_rate_limit_scale_by_available_upstreams')
        if raw_flag is None or (isinstance(raw_flag, str) and not str(raw_flag).strip()):
            patch['server_rate_limit_scale_by_available_upstreams'] = None
        else:
            parsed = raw_flag if isinstance(raw_flag, bool) else server._parse_bool_setting(str(raw_flag))
            if parsed is None:
                return jsonify({'message': 'Invalid server_rate_limit_scale_by_available_upstreams value'}), 400
            patch['server_rate_limit_scale_by_available_upstreams'] = bool(parsed)

    if 'server_rate_limit_scale_cap' in data:
        raw_cap = data.get('server_rate_limit_scale_cap')
        if raw_cap is None or (isinstance(raw_cap, str) and not str(raw_cap).strip()):
            patch['server_rate_limit_scale_cap'] = None
        else:
            parsed = server._parse_non_negative_int(raw_cap)
            if parsed is None:
                return jsonify({'message': 'Invalid server_rate_limit_scale_cap value'}), 400
            patch['server_rate_limit_scale_cap'] = int(parsed)

    if not patch:
        return jsonify({'message': 'No updates provided'}), 400
    server._update_ai_routing_file(patch)
    server._rebuild_ai_upstream_pool(preserve_health=True)

    server.log_audit_event('admin_update_ai_routing', None, current_user, status='success')
    return admin_get_ai_routing.__wrapped__(current_user)


@admin_bp.route('/api/admin/ai/health', methods=['PUT'])
@token_required
def admin_update_ai_health(current_user):
    import server
    resp = server.ensure_admin(current_user)
    if resp:
        return resp
    data = request.get_json(silent=True) or {}
    patch: Dict[str, Any] = {}

    if 'enabled' in data:
        raw_enabled = data.get('enabled')
        if raw_enabled is None or (isinstance(raw_enabled, str) and not raw_enabled.strip()):
            patch['enabled'] = None
        else:
            parsed = raw_enabled if isinstance(raw_enabled, bool) else server._parse_bool_setting(str(raw_enabled))
            if parsed is None:
                return jsonify({'message': 'Invalid health.enabled value'}), 400
            patch['enabled'] = bool(parsed)

    if 'penalty_weight' in data or 'penaltyWeight' in data:
        raw_weight = data.get('penalty_weight') if 'penalty_weight' in data else data.get('penaltyWeight')
        if raw_weight is None or (isinstance(raw_weight, str) and not raw_weight.strip()):
            patch['penalty_weight'] = None
        else:
            parsed = server._parse_optional_float(raw_weight)
            if parsed is None or parsed < 0:
                return jsonify({'message': 'Invalid health.penalty_weight value'}), 400
            patch['penalty_weight'] = float(parsed)

    if 'window_mins' in data or 'windowMins' in data:
        raw_window = data.get('window_mins') if 'window_mins' in data else data.get('windowMins')
        if raw_window is None or (isinstance(raw_window, str) and not raw_window.strip()):
            patch['window_mins'] = None
        else:
            parsed = server._parse_optional_int(raw_window)
            if parsed is None:
                return jsonify({'message': 'Invalid health.window_mins value'}), 400
            patch['window_mins'] = max(1, int(parsed))

    if 'min_calls' in data or 'minCalls' in data:
        raw_min_calls = data.get('min_calls') if 'min_calls' in data else data.get('minCalls')
        if raw_min_calls is None or (isinstance(raw_min_calls, str) and not raw_min_calls.strip()):
            patch['min_calls'] = None
        else:
            parsed = server._parse_non_negative_int(raw_min_calls)
            if parsed is None:
                return jsonify({'message': 'Invalid health.min_calls value'}), 400
            patch['min_calls'] = max(0, int(parsed))

    if not patch:
        return jsonify({'message': 'No updates provided'}), 400
    server._update_ai_health_settings_file(patch)
    server._refresh_ai_health_settings_from_file()
    server.log_audit_event('admin_update_ai_health', None, current_user, status='success')
    return admin_get_ai_health.__wrapped__(current_user)


@admin_bp.route('/api/admin/ai/model-health', methods=['GET'])
@token_required
def admin_get_ai_model_health(current_user):
    import server
    resp = server.ensure_admin(current_user)
    if resp:
        return resp
    effective = server.get_effective_ai_model_health_settings()
    return jsonify(effective), 200


@admin_bp.route('/api/admin/ai/model-health', methods=['PUT'])
@token_required
def admin_update_ai_model_health(current_user):
    import server
    resp = server.ensure_admin(current_user)
    if resp:
        return resp
    data = request.get_json(silent=True) or {}
    patch: Dict[str, Any] = {}

    if 'enabled' in data:
        raw_enabled = data.get('enabled')
        if raw_enabled is None or (isinstance(raw_enabled, str) and not raw_enabled.strip()):
            patch['enabled'] = None
        else:
            parsed = raw_enabled if isinstance(raw_enabled, bool) else server._parse_bool_setting(str(raw_enabled))
            if parsed is None:
                return jsonify({'message': 'Invalid model_health.enabled value'}), 400
            patch['enabled'] = bool(parsed)

    if 'window_mins' in data or 'windowMins' in data:
        raw_window = data.get('window_mins') if 'window_mins' in data else data.get('windowMins')
        if raw_window is None or (isinstance(raw_window, str) and not raw_window.strip()):
            patch['window_mins'] = None
        else:
            parsed = server._parse_optional_int(raw_window)
            if parsed is None:
                return jsonify({'message': 'Invalid model_health.window_mins value'}), 400
            patch['window_mins'] = max(1, int(parsed))

    if 'min_calls' in data or 'minCalls' in data:
        raw_min_calls = data.get('min_calls') if 'min_calls' in data else data.get('minCalls')
        if raw_min_calls is None or (isinstance(raw_min_calls, str) and not raw_min_calls.strip()):
            patch['min_calls'] = None
        else:
            parsed = server._parse_non_negative_int(raw_min_calls)
            if parsed is None:
                return jsonify({'message': 'Invalid model_health.min_calls value'}), 400
            patch['min_calls'] = max(0, int(parsed))

    if 'latency_weight' in data or 'latencyWeight' in data:
        raw_weight = data.get('latency_weight') if 'latency_weight' in data else data.get('latencyWeight')
        if raw_weight is None or (isinstance(raw_weight, str) and not raw_weight.strip()):
            patch['latency_weight'] = None
        else:
            parsed = server._parse_optional_float(raw_weight)
            if parsed is None or parsed < 0:
                return jsonify({'message': 'Invalid model_health.latency_weight value'}), 400
            patch['latency_weight'] = float(parsed)

    if 'profile' in data:
        raw_profile = str(data.get('profile') or '').strip().lower()
        if not raw_profile:
            patch['profile'] = None
        elif raw_profile not in ('conservative', 'balanced', 'aggressive'):
            return jsonify({'message': 'Invalid model_health.profile value'}), 400
        else:
            patch['profile'] = raw_profile

    if not patch:
        return jsonify({'message': 'No updates provided'}), 400
    server._update_ai_model_health_settings_file(patch)
    server._refresh_ai_model_health_settings_from_file()
    server.log_audit_event('admin_update_ai_model_health', None, current_user, status='success')
    return admin_get_ai_model_health.__wrapped__(current_user)


@admin_bp.route('/api/admin/ai/preflight', methods=['GET'])
@token_required
def admin_get_ai_preflight(current_user):
    import server
    resp = server.ensure_admin(current_user)
    if resp:
        return resp
    settings = server.get_effective_ai_preflight_settings()
    status = server._snapshot_preflight_state()
    return jsonify({**settings, 'status': status}), 200


@admin_bp.route('/api/admin/ai/preflight', methods=['PUT'])
@token_required
def admin_update_ai_preflight(current_user):
    import server
    resp = server.ensure_admin(current_user)
    if resp:
        return resp
    data = request.get_json(silent=True) or {}
    patch: Dict[str, Any] = {}

    if 'enabled' in data:
        raw_enabled = data.get('enabled')
        if raw_enabled is None or (isinstance(raw_enabled, str) and not raw_enabled.strip()):
            patch['enabled'] = None
        else:
            parsed = raw_enabled if isinstance(raw_enabled, bool) else server._parse_bool_setting(str(raw_enabled))
            if parsed is None:
                return jsonify({'message': 'Invalid preflight.enabled value'}), 400
            patch['enabled'] = bool(parsed)

    if 'interval_secs' in data or 'intervalSecs' in data:
        raw_interval = data.get('interval_secs') if 'interval_secs' in data else data.get('intervalSecs')
        if raw_interval is None or (isinstance(raw_interval, str) and not raw_interval.strip()):
            patch['interval_secs'] = None
        else:
            parsed = server._parse_optional_int(raw_interval)
            if parsed is None:
                return jsonify({'message': 'Invalid preflight.interval_secs value'}), 400
            patch['interval_secs'] = max(60, int(parsed))

    if 'models' in data:
        raw_models = data.get('models')
        if raw_models is None or (isinstance(raw_models, str) and not raw_models.strip()):
            patch['models'] = None
        else:
            models = server._normalize_preflight_models(raw_models)
            patch['models'] = models or None

    if 'probe_enabled' in data or 'probeEnabled' in data:
        raw_probe = data.get('probe_enabled') if 'probe_enabled' in data else data.get('probeEnabled')
        if raw_probe is None or (isinstance(raw_probe, str) and not raw_probe.strip()):
            patch['probe_enabled'] = None
        else:
            parsed = raw_probe if isinstance(raw_probe, bool) else server._parse_bool_setting(str(raw_probe))
            if parsed is None:
                return jsonify({'message': 'Invalid preflight.probe_enabled value'}), 400
            patch['probe_enabled'] = bool(parsed)

    if 'probe_prompt' in data or 'probePrompt' in data:
        raw_prompt = data.get('probe_prompt') if 'probe_prompt' in data else data.get('probePrompt')
        if raw_prompt is None or (isinstance(raw_prompt, str) and not raw_prompt.strip()):
            patch['probe_prompt'] = None
        else:
            patch['probe_prompt'] = str(raw_prompt)

    if 'probe_timeout_secs' in data or 'probeTimeoutSecs' in data:
        raw_timeout = data.get('probe_timeout_secs') if 'probe_timeout_secs' in data else data.get('probeTimeoutSecs')
        if raw_timeout is None or (isinstance(raw_timeout, str) and not raw_timeout.strip()):
            patch['probe_timeout_secs'] = None
        else:
            parsed = server._parse_optional_int(raw_timeout)
            if parsed is None:
                return jsonify({'message': 'Invalid preflight.probe_timeout_secs value'}), 400
            patch['probe_timeout_secs'] = max(5, int(parsed))

    if 'probe_max_tokens' in data or 'probeMaxTokens' in data:
        raw_tokens = data.get('probe_max_tokens') if 'probe_max_tokens' in data else data.get('probeMaxTokens')
        if raw_tokens is None or (isinstance(raw_tokens, str) and not raw_tokens.strip()):
            patch['probe_max_tokens'] = None
        else:
            parsed = server._parse_optional_int(raw_tokens)
            if parsed is None:
                return jsonify({'message': 'Invalid preflight.probe_max_tokens value'}), 400
            patch['probe_max_tokens'] = max(1, int(parsed))

    if 'probe_max_models' in data or 'probeMaxModels' in data:
        raw_models = data.get('probe_max_models') if 'probe_max_models' in data else data.get('probeMaxModels')
        if raw_models is None or (isinstance(raw_models, str) and not raw_models.strip()):
            patch['probe_max_models'] = None
        else:
            parsed = server._parse_optional_int(raw_models)
            if parsed is None:
                return jsonify({'message': 'Invalid preflight.probe_max_models value'}), 400
            patch['probe_max_models'] = max(1, min(5, int(parsed)))

    if not patch:
        return jsonify({'message': 'No updates provided'}), 400
    server._update_ai_preflight_settings_file(patch)
    server._refresh_ai_preflight_settings_from_file()
    server.log_audit_event('admin_update_ai_preflight', None, current_user, status='success')
    return admin_get_ai_preflight.__wrapped__(current_user)


@admin_bp.route('/api/admin/ai/config/export', methods=['GET'])
@token_required
def admin_export_ai_config(current_user):
    import server
    resp = server.ensure_admin(current_user)
    if resp:
        return resp
    server._maybe_migrate_ai_upstreams_file_schema()
    payload = {
        'version': 4,
        'exported_at': server.utcnow().isoformat(),
        'upstreams_file': server._read_ai_upstreams_file_raw(),
        'model_map_file': server._read_ai_model_map_raw(),
    }
    return jsonify(payload), 200


@admin_bp.route('/api/admin/ai/config/import', methods=['POST'])
@token_required
def admin_import_ai_config(current_user):
    import server
    resp = server.ensure_admin(current_user)
    if resp:
        return resp
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify({'message': 'Invalid import payload'}), 400
    mode = str(data.get('mode') or data.get('import_mode') or data.get('importMode') or 'replace').strip().lower()
    if mode not in ('replace', 'merge'):
        return jsonify({'message': 'Invalid import mode'}), 400
    payload = data.get('payload') if isinstance(data.get('payload'), dict) else data
    if not isinstance(payload, dict):
        return jsonify({'message': 'Invalid import payload'}), 400
    upstreams_payload = server._extract_ai_upstreams_payload(payload)
    model_map_payload = server._extract_ai_model_map_payload(payload)
    if not upstreams_payload and not model_map_payload:
        return jsonify({'message': 'Nothing to import'}), 400

    imported: Dict[str, Any] = {}
    if upstreams_payload:
        if mode == 'merge':
            existing = server._read_ai_upstreams_file_raw()
            upstreams_raw = server._merge_ai_upstreams_file(existing, upstreams_payload)
        else:
            upstreams_raw = dict(upstreams_payload)
        try:
            # Validate at the HTTP boundary and again inside the shared writer.
            # The duplicate check is intentional: other in-process writers
            # reach the same sink without passing through this endpoint.
            server.validate_ai_upstreams_runtime_configuration(upstreams_raw)
            server._write_ai_upstreams_file_raw(upstreams_raw)
        except ValueError as exc:
            return jsonify({'message': str(exc)}), 400
        server._maybe_migrate_ai_upstreams_file_schema()
        imported['upstreams'] = len(upstreams_raw.get('upstreams') or [])
        if isinstance(upstreams_raw.get('runtime'), dict):
            imported['runtime'] = True
        if isinstance(upstreams_raw.get('disabled_upstreams'), list):
            imported['disabled_upstreams'] = len(upstreams_raw.get('disabled_upstreams') or [])

    if model_map_payload:
        if mode == 'merge':
            existing_map = server._read_ai_model_map_raw()
            incoming_raw = model_map_payload.get('canonical_models')
            incoming_models = [str(m).strip() for m in (incoming_raw if isinstance(incoming_raw, list) else []) if str(m).strip()]
            canonical_models: Optional[List[str]] = None
            if incoming_models:
                existing_models = [str(m).strip() for m in (existing_map.get('canonical_models') if isinstance(existing_map.get('canonical_models'), list) else []) if str(m).strip()]
                seen = {m.lower() for m in existing_models}
                merged_models = list(existing_models)
                for model in incoming_models:
                    if model.lower() in seen:
                        continue
                    seen.add(model.lower())
                    merged_models.append(model)
                canonical_models = merged_models
            mappings = model_map_payload.get('mappings') if isinstance(model_map_payload.get('mappings'), dict) else None
            if canonical_models is not None or mappings is not None:
                server._update_ai_model_map_file(
                    canonical_models=canonical_models,
                    mappings=mappings,
                    allow_overwrite=True,
                )
        else:
            model_map_raw = dict(model_map_payload)
            if not str(model_map_raw.get('updated_at') or '').strip():
                model_map_raw['updated_at'] = server.utcnow().isoformat()
            server._write_ai_model_map_raw(model_map_raw)
            server.AI_MODEL_MAP_STATE['mtime'] = None
        imported['model_map'] = True

    server._refresh_ai_health_settings_from_file()
    server._refresh_ai_model_health_settings_from_file()
    server._refresh_ai_preflight_settings_from_file()
    server._refresh_ai_runtime_settings_from_file()
    server._rebuild_ai_upstream_pool(preserve_health=True)
    server.log_audit_event('admin_import_ai_config', None, current_user, status='success')
    return jsonify({'message': 'Imported config', 'mode': mode, 'imported': imported}), 200


@admin_bp.route('/api/admin/ai/catalog-filter', methods=['GET'])
@token_required
def admin_get_ai_catalog_filter(current_user):
    import server
    resp = server.ensure_admin(current_user)
    if resp:
        return resp
    settings = server.get_effective_ai_catalog_filter_settings()
    return jsonify(settings), 200


@admin_bp.route('/api/admin/ai/catalog-filter', methods=['PUT'])
@token_required
def admin_update_ai_catalog_filter(current_user):
    import server
    resp = server.ensure_admin(current_user)
    if resp:
        return resp
    data = request.get_json(silent=True) or {}
    patch: Dict[str, Any] = {}

    if 'enabled' in data:
        raw_enabled = data.get('enabled')
        if raw_enabled is None or (isinstance(raw_enabled, str) and not raw_enabled.strip()):
            patch['enabled'] = None
        else:
            parsed = raw_enabled if isinstance(raw_enabled, bool) else server._parse_bool_setting(str(raw_enabled))
            if parsed is None:
                return jsonify({'message': 'Invalid catalog_filter.enabled value'}), 400
            patch['enabled'] = bool(parsed)

    if 'max_age_mins' in data or 'maxAgeMins' in data:
        raw_age = data.get('max_age_mins') if 'max_age_mins' in data else data.get('maxAgeMins')
        if raw_age is None or (isinstance(raw_age, str) and not raw_age.strip()):
            patch['max_age_mins'] = None
        else:
            parsed = server._parse_optional_int(raw_age)
            if parsed is None:
                return jsonify({'message': 'Invalid catalog_filter.max_age_mins value'}), 400
            patch['max_age_mins'] = max(1, int(parsed))

    if 'strict_on_explicit' in data or 'strictOnExplicit' in data:
        raw_value = data.get('strict_on_explicit') if 'strict_on_explicit' in data else data.get('strictOnExplicit')
        if raw_value is None or (isinstance(raw_value, str) and not str(raw_value).strip()):
            patch['strict_on_explicit'] = None
        else:
            parsed = raw_value if isinstance(raw_value, bool) else server._parse_bool_setting(str(raw_value))
            if parsed is None:
                return jsonify({'message': 'Invalid catalog_filter.strict_on_explicit value'}), 400
            patch['strict_on_explicit'] = bool(parsed)

    if 'strict_on_default' in data or 'strictOnDefault' in data:
        raw_value = data.get('strict_on_default') if 'strict_on_default' in data else data.get('strictOnDefault')
        if raw_value is None or (isinstance(raw_value, str) and not str(raw_value).strip()):
            patch['strict_on_default'] = None
        else:
            parsed = raw_value if isinstance(raw_value, bool) else server._parse_bool_setting(str(raw_value))
            if parsed is None:
                return jsonify({'message': 'Invalid catalog_filter.strict_on_default value'}), 400
            patch['strict_on_default'] = bool(parsed)

    if 'fail_open_on_missing' in data or 'failOpenOnMissing' in data:
        raw_value = data.get('fail_open_on_missing') if 'fail_open_on_missing' in data else data.get('failOpenOnMissing')
        if raw_value is None or (isinstance(raw_value, str) and not str(raw_value).strip()):
            patch['fail_open_on_missing'] = None
        else:
            parsed = raw_value if isinstance(raw_value, bool) else server._parse_bool_setting(str(raw_value))
            if parsed is None:
                return jsonify({'message': 'Invalid catalog_filter.fail_open_on_missing value'}), 400
            patch['fail_open_on_missing'] = bool(parsed)

    if not patch:
        return jsonify({'message': 'No updates provided'}), 400
    server._update_ai_catalog_filter_settings_file(patch)
    server.log_audit_event('admin_update_ai_catalog_filter', None, current_user, status='success')
    return admin_get_ai_catalog_filter.__wrapped__(current_user)


@admin_bp.route('/api/admin/ai/model-cooldowns', methods=['GET'])
@token_required
def admin_list_model_cooldowns(current_user):
    import server
    resp = server.ensure_admin(current_user)
    if resp:
        return resp
    return jsonify({'upstreams': server._list_model_cooldowns()}), 200


@admin_bp.route('/api/admin/ai/model-cooldowns', methods=['PUT'])
@token_required
def admin_update_model_cooldowns(current_user):
    import server
    resp = server.ensure_admin(current_user)
    if resp:
        return resp
    data = request.get_json(silent=True) or {}
    upstream_name = str(data.get('upstream') or data.get('upstream_name') or data.get('upstreamName') or '').strip()
    model = str(data.get('model') or '').strip()
    if not upstream_name or not model:
        return jsonify({'message': 'upstream and model are required'}), 400
    if data.get('clear') is True:
        with server.UPSTREAM_MODEL_LOCK:
            models = server.UPSTREAM_MODEL_UNAVAILABLE.get(upstream_name) or {}
            models.pop(model.lower(), None)
        try:
            server._clear_ai_upstream_model_cooldown(upstream_name, model)
        except Exception:
            pass
        server.log_audit_event('admin_clear_model_cooldown', upstream_name, current_user, status='success')
        return admin_list_model_cooldowns(current_user)
    cooldown_secs = server._parse_optional_int(data.get('cooldown_secs') or data.get('cooldownSecs'))
    if cooldown_secs is None:
        return jsonify({'message': 'cooldown_secs is required when not clearing'}), 400
    cooldown_secs_val = int(cooldown_secs)
    server.mark_model_temporarily_unavailable(upstream_name, model, cooldown_secs=cooldown_secs_val)
    # Admin actions should be durable across restarts even for shorter cooldowns.
    try:
        until_epoch = time.time() + max(1, int(cooldown_secs_val))
        server._persist_ai_upstream_model_cooldown(upstream_name, model, until_epoch=float(until_epoch))
    except Exception:
        pass
    server.log_audit_event('admin_set_model_cooldown', upstream_name, current_user, status='success')
    return admin_list_model_cooldowns(current_user)

@admin_bp.route('/api/admin/ai/model-map', methods=['GET'])
@token_required
def admin_get_ai_model_map(current_user):
    import server
    resp = server.ensure_admin(current_user)
    if resp:
        return resp
    state = server._load_ai_model_map_state()
    raw = server._read_ai_model_map_raw()
    updated_at = raw.get('updated_at') if isinstance(raw, dict) else None
    return jsonify({
        'canonical_models': list(state.get('canonical_models') or []),
        'mappings': state.get('mappings') or {},
        'updated_at': updated_at,
    }), 200


@admin_bp.route('/api/admin/ai/model-map', methods=['PUT'])
@token_required
def admin_update_ai_model_map(current_user):
    import server
    resp = server.ensure_admin(current_user)
    if resp:
        return resp
    data = request.get_json(silent=True) or {}
    raw_models = data.get('canonical_models') if 'canonical_models' in data else None
    raw_mappings = data.get('mappings') if 'mappings' in data else None
    if raw_models is not None and not isinstance(raw_models, list):
        return jsonify({'message': 'canonical_models must be a list'}), 400
    if raw_mappings is not None and not isinstance(raw_mappings, dict):
        return jsonify({'message': 'mappings must be an object'}), 400

    cleaned_models = None
    if raw_models is not None:
        cleaned_models = [str(m or '').strip() for m in raw_models if str(m or '').strip()]

    lookup = None
    if cleaned_models is not None:
        _, lookup = server._build_allowed_lookup_from_list(cleaned_models, fallback=server.ALLOWED_AI_MODELS)
    else:
        lookup = server._get_effective_canonical_lookup()

    cleaned_mappings: Optional[Dict[str, Dict[str, Optional[str]]]] = None
    if raw_mappings is not None:
        catalog_cache: Dict[str, Optional[set[str]]] = {}

        def _get_cached_catalog_for_upstream(name: str) -> Optional[set[str]]:
            name_str = str(name or '').strip()
            key = name_str.lower()
            if not name_str:
                return None
            if key in catalog_cache:
                return catalog_cache[key]
            models, _ = server._load_upstream_model_catalog_record(name_str)
            if not models:
                try:
                    rec = (
                        AIUpstreamModelCatalog.query
                        .filter(func.lower(AIUpstreamModelCatalog.upstream_name) == key)
                        .one_or_none()
                    )
                except Exception:
                    rec = None
                if rec and getattr(rec, 'models_json', None):
                    raw = server.json_loads_safe(rec.models_json, None)
                    if isinstance(raw, list):
                        parsed = {str(m).strip() for m in raw if str(m).strip()}
                        models = parsed or None
            catalog_cache[key] = models
            return models

        def _match_model_from_catalog(value: str, catalog: set[str]) -> Optional[str]:
            wanted = str(value or '').strip()
            if not wanted:
                return None
            wanted_low = wanted.lower()
            for mid in catalog:
                mid_str = str(mid or '').strip()
                if not mid_str:
                    continue
                if mid_str.lower() == wanted_low:
                    return mid_str
            return None

        cleaned_mappings = {}
        for upstream_name, mapping in raw_mappings.items():
            if not isinstance(mapping, dict):
                return jsonify({'message': f'Invalid mapping for upstream {upstream_name}'}), 400
            up_key = str(upstream_name or '').strip()
            if not up_key:
                continue
            patch: Dict[str, Optional[str]] = {}
            for canon_raw, actual_raw in mapping.items():
                if not isinstance(canon_raw, str):
                    return jsonify({'message': f'Invalid canonical model key for upstream {upstream_name}'}), 400
                canon = lookup.get(canon_raw.strip().lower()) if isinstance(lookup, dict) else None
                if not canon:
                    return jsonify({'message': f'Unknown canonical model {canon_raw} for upstream {upstream_name}'}), 400
                actual = str(actual_raw).strip() if actual_raw is not None else ''
                if actual:
                    catalog = _get_cached_catalog_for_upstream(up_key)
                    if not catalog:
                        return jsonify({'message': f'No cached /models catalog for upstream {up_key}. Refresh catalog (or run preflight) before setting model mapping.'}), 400
                    matched = _match_model_from_catalog(actual, catalog)
                    if not matched:
                        return jsonify({'message': f"Model '{actual}' is not present in cached /models for upstream {up_key}. Refresh catalog and select a valid model id."}), 400
                    actual = matched
                patch[canon] = actual or None
            cleaned_mappings[up_key] = patch

    server._update_ai_model_map_file(
        canonical_models=cleaned_models,
        mappings=cleaned_mappings,
        allow_overwrite=True,
    )
    server.log_audit_event('admin_update_ai_model_map', None, current_user, status='success')
    return admin_get_ai_model_map.__wrapped__(current_user)


@admin_bp.route('/api/admin/ai/state', methods=['GET'])
@token_required
def admin_get_ai_state(current_user):
    import server
    resp = server.ensure_admin(current_user)
    if resp:
        return resp
    server.ensure_ai_upstream_dynamic_loaded()
    return jsonify({'state': server._read_ai_upstreams_state_raw()}), 200


@admin_bp.route('/api/admin/ai/state/clear', methods=['POST'])
@token_required
def admin_clear_ai_state(current_user):
    import server
    resp = server.ensure_admin(current_user)
    if resp:
        return resp
    server.ensure_ai_upstream_dynamic_loaded()
    data = request.get_json(silent=True) or {}
    upstream_name = str(data.get('upstream') or data.get('upstream_name') or data.get('upstreamName') or '').strip()
    model = str(data.get('model') or '').strip()
    target = server._normalize_upstream_name(upstream_name) if upstream_name else None
    if upstream_name and not target:
        return jsonify({'message': 'Invalid upstream name'}), 400

    # Clear a single model cooldown.
    if target and model:
        with server.UPSTREAM_MODEL_LOCK:
            models = server.UPSTREAM_MODEL_UNAVAILABLE.get(target) or {}
            models.pop(model.lower(), None)
        server._clear_ai_upstream_model_cooldown(target, model)
        server.log_audit_event('admin_clear_ai_state_model', target, current_user, status='success')
        return admin_get_ai_state.__wrapped__(current_user)

    # Clear one upstream's runtime state (health + models).
    if target and not model:
        with server.AI_UPSTREAM_LOCK:
            h = (getattr(server.AI_UPSTREAM_POOL, 'health', None) or {}).get(target)
            if h:
                h.cooldown_until_epoch = 0.0
                h.consecutive_failures = 0
        with server.UPSTREAM_MODEL_LOCK:
            server.UPSTREAM_MODEL_UNAVAILABLE.pop(target, None)
        server._clear_ai_upstream_capabilities_for_upstream(target)
        server._clear_ai_upstream_runtime_health(target)
        server._clear_ai_upstream_model_cooldowns_for_upstream(target)
        server.log_audit_event('admin_clear_ai_state_upstream', target, current_user, status='success')
        return admin_get_ai_state.__wrapped__(current_user)

    # Clear everything (but do not flip disabled flags).
    with server.AI_UPSTREAM_LOCK:
        for h in (getattr(server.AI_UPSTREAM_POOL, 'health', None) or {}).values():
            try:
                h.cooldown_until_epoch = 0.0
                h.consecutive_failures = 0
                h.last_error = ''
                h.last_status = None
            except Exception:
                pass
    with server.UPSTREAM_MODEL_LOCK:
        server.UPSTREAM_MODEL_UNAVAILABLE.clear()
    with server.UPSTREAM_ENDPOINT_CAP_LOCK:
        server.UPSTREAM_NO_RESPONSES_UNTIL.clear()
    try:
        server.UPSTREAM_LAST_SUCCESS.clear()
    except Exception:
        pass
    with server.AI_UPSTREAM_STATE_LOCK:
        with server._best_effort_interprocess_lock(server._ai_upstreams_state_lock_file_path()):
            server._write_ai_upstreams_state_raw({})
    try:
        server.AI_UPSTREAM_STATE_FILE_STATE['mtime'] = None
    except Exception:
        pass
    server.log_audit_event('admin_clear_ai_state_all', None, current_user, status='success')
    return admin_get_ai_state.__wrapped__(current_user)


def _parse_bool_query_param(value: Optional[str]) -> bool:
    import server
    raw = str(value or '').strip().lower()
    if raw in ('1', 'true', 'yes', 'y', 'on'):
        return True
    if raw in ('0', 'false', 'no', 'n', 'off'):
        return False
    return False


def _iter_ai_log_files(kind: str) -> List[str]:
    import server
    """
    Best-effort file list for AI observability.

    - kind='requests': logs/ai/ai_requests.jsonl (+ rotated ai_requests_*.jsonl)
    - kind='errors':   logs/ai/ai_errors.log (+ rotated ai_errors_*.log)
    """
    kind_value = str(kind or 'requests').strip().lower()
    if kind_value not in ('requests', 'errors'):
        kind_value = 'requests'

    main = server.AI_LOG_FILE if kind_value == 'requests' else server.AI_ERROR_LOG_FILE
    pattern = 'ai_requests_*.jsonl' if kind_value == 'requests' else 'ai_errors_*.log'
    files: List[str] = []
    seen: set[str] = set()

    def add(path: str) -> None:
        p = str(path or '').strip()
        if not p:
            return
        low = p.lower()
        if low in seen:
            return
        seen.add(low)
        files.append(p)

    try:
        if main and os.path.exists(main):
            add(main)
    except Exception:
        pass
    try:
        for path in glob.glob(os.path.join(server.AI_LOG_DIR, pattern)):
            add(path)
    except Exception:
        pass

    def sort_key(path: str) -> float:
        try:
            return float(os.path.getmtime(path))
        except Exception:
            return 0.0

    files.sort(key=sort_key, reverse=True)
    return files


def _tail_jsonl_log_file(path: str, *, max_lines: int, max_bytes: int) -> List[str]:
    if not path or max_lines <= 0 or max_bytes <= 0:
        return []
    try:
        with open(path, 'rb') as handle:
            size = handle.seek(0, os.SEEK_END)
            start = max(0, size - max_bytes)
            handle.seek(max(0, start - 1))
            partial = False
            if start:
                partial = handle.read(1) not in (b'\n', b'\r')
            data = handle.read(size - start)
    except OSError:
        return []
    lines = data.decode('utf-8', errors='replace').splitlines()
    if partial:
        lines = lines[1:]
    return lines[-max_lines:]


def _read_recent_ai_logs(
    *,
    kind: str,
    limit: int,
    request_id: str,
    stages: Optional[List[str]],
    max_bytes_per_file: int,
) -> List[Dict[str, Any]]:
    import server
    out: List[Dict[str, Any]] = []
    stages_set = {str(s).strip() for s in (stages or []) if str(s).strip()}
    request_id_value = str(request_id or '').strip()

    for path in _iter_ai_log_files(kind):
        remaining = max(0, int(limit) - len(out))
        if remaining <= 0:
            break
        # Read a bit more than needed to allow filtering.
        lines = _tail_jsonl_log_file(path, max_lines=max(200, remaining * 4), max_bytes=max_bytes_per_file)
        for raw in reversed(lines):
            if len(out) >= int(limit):
                break
            if not raw or not raw.strip():
                continue
            try:
                rec = json.loads(raw)
            except Exception:
                continue
            if not isinstance(rec, dict):
                continue
            if request_id_value:
                rid = str(rec.get('request_id') or rec.get('requestId') or '').strip()
                if rid != request_id_value:
                    continue
            if stages_set:
                stage = str(rec.get('stage') or rec.get('label') or '').strip()
                if stage not in stages_set:
                    continue
            rec['_source_file'] = os.path.basename(path)
            out.append(rec)
        if len(out) >= int(limit):
            break

    # Newest-first.
    return out


@admin_bp.route('/api/admin/ai/logs', methods=['GET'])
@token_required
def admin_get_ai_logs(current_user):
    import server
    resp = server.ensure_admin(current_user)
    if resp:
        return resp
    kind = str(request.args.get('kind') or 'requests').strip().lower()
    request_id = str(request.args.get('request_id') or request.args.get('requestId') or '').strip()

    limit = server._parse_optional_int(request.args.get('limit'))
    limit_value = int(limit or 200)
    limit_value = max(1, min(2000, limit_value))

    max_bytes = server._parse_optional_int(request.args.get('max_bytes_per_file') or request.args.get('maxBytesPerFile'))
    max_bytes_value = int(max_bytes or 512 * 1024)
    max_bytes_value = max(16 * 1024, min(8 * 1024 * 1024, max_bytes_value))

    include_all = _parse_bool_query_param(request.args.get('include_all') or request.args.get('includeAll'))
    stages_raw = str(request.args.get('stages') or '').strip()
    stages: Optional[List[str]]
    if include_all:
        stages = None
    elif stages_raw:
        stages = [s.strip() for s in stages_raw.split(',') if s.strip()]
    else:
        # Keep default focused on routing explainability; avoids dumping prompts by default.
        stages = [
            'routing_upstreams',
            'routing_models',
            'llm_call',
            'forward_to_llm_bad_status',
            'forward_to_llm_request_exception',
            'forward_to_llm_failed',
        ]

    entries = _read_recent_ai_logs(
        kind=kind,
        limit=limit_value,
        request_id=request_id,
        stages=stages,
        max_bytes_per_file=max_bytes_value,
    )
    entries = [server._redact_sensitive_fields(entry) for entry in (entries or [])]
    return jsonify({
        'kind': kind,
        'request_id': request_id or None,
        'limit': int(limit_value),
        'max_bytes_per_file': int(max_bytes_value),
        'stages': stages,
        'files': [os.path.basename(p) for p in _iter_ai_log_files(kind)],
        'entries': entries,
    }), 200


@admin_bp.route('/api/admin/ai/routing/preview', methods=['POST'])
@token_required
def admin_ai_routing_preview(current_user):
    import server
    resp = server.ensure_admin(current_user)
    if resp:
        return resp
    server.ensure_ai_upstream_dynamic_loaded()

    data = request.get_json(silent=True) or {}
    requested_model = str(data.get('requested_model') or data.get('requestedModel') or data.get('model') or '').strip()
    explicit_model = data.get('explicit_model')
    if explicit_model is None:
        explicit_model = data.get('explicitModel')
    explicit_model = bool(explicit_model)

    mode = server._normalize_upstream_mode(data.get('mode'))

    model_priority_enabled = bool(server._effective_ai_model_priority_enabled())
    model_health_override = data.get('model_health')
    if model_health_override is None:
        model_health_override = data.get('modelHealth')
    model_health_override = str(model_health_override or '').strip().lower()
    model_health_profile_override = str(data.get('model_health_profile') or data.get('modelHealthProfile') or '').strip().lower()
    if model_health_override in ('true', '1', 'yes', 'on'):
        model_health_enabled = True
    elif model_health_override in ('false', '0', 'no', 'off'):
        model_health_enabled = False
    else:
        model_health_enabled = bool(server.get_effective_ai_model_health_settings().get('enabled'))

    if model_health_profile_override and model_health_profile_override in ('balanced', 'conservative', 'aggressive'):
        base_model_health = server.get_effective_ai_model_health_settings()
        override = {'profile': model_health_profile_override, 'overrides': {**(base_model_health.get('overrides') or {}), 'profile': True}}
        model_health_settings = {**base_model_health, **override}
    else:
        model_health_settings = server.get_effective_ai_model_health_settings()

    routing_strategy = server._effective_ai_routing_strategy()
    exploration_rate = server._effective_ai_exploration_rate()
    exploration_min_calls = server._effective_ai_exploration_min_calls()

    try:
        upstream_allowlist, upstream_denylist = server._normalize_upstream_allow_deny_lists()
    except Exception:
        upstream_allowlist, upstream_denylist = [], []
    try:
        model_allowlist, model_denylist = server._normalize_model_allow_deny_lists()
    except Exception:
        model_allowlist, model_denylist = [], []

    primary = None
    with server.AI_UPSTREAM_LOCK:
        all_candidates = list(getattr(server.AI_UPSTREAM_POOL, "upstreams", None) or [])
        available_candidates = server.AI_UPSTREAM_POOL.candidates(advance_cursor=False)
        health_snapshot = {
            name: {
                'consecutive_failures': int(getattr(h, 'consecutive_failures', 0) or 0),
                'last_success_epoch': getattr(h, 'last_success_epoch', None),
            }
            for name, h in (getattr(server.AI_UPSTREAM_POOL, "health", None) or {}).items()
        }
        health_by_name = dict(getattr(server.AI_UPSTREAM_POOL, "health", None) or {})

    forced_upstream_name = ''
    try:
        defaults, _ = server._read_ai_defaults_from_file()
        forced_upstream_name = server._normalize_upstream_name(defaults.get('upstream_name')) or ''
    except Exception:
        forced_upstream_name = ''

    filtered_candidates = server._filter_upstreams_by_policy(all_candidates, forced_upstream_name=forced_upstream_name or None)
    ordered = server._filter_upstreams_by_policy(list(available_candidates or []), forced_upstream_name=forced_upstream_name or None)

    strategy = routing_strategy
    if strategy == 'ucb':
        ordered = server._auto_ucb_order_upstreams(ordered, now=server.utcnow(), health_snapshot=health_snapshot)
    else:
        if strategy == 'adaptive':
            ordered = server._adaptive_order_upstreams(ordered, health_snapshot=health_snapshot)
        if strategy == 'adaptive_latency':
            ordered = server._adaptive_latency_order_upstreams(ordered, now=server.utcnow(), health_snapshot=health_snapshot)
        if strategy == 'priority' and server.AI_UPSTREAM_HEALTH_SCORE_ENABLED:
            ordered = server._health_score_order_upstreams(ordered, now=server.utcnow())

    if forced_upstream_name:
        forced_low = forced_upstream_name.lower()
        primary = next((u for u in ordered if str(u.name or '').strip().lower() == forced_low), None) or (ordered[0] if ordered else None)
    else:
        primary = ordered[0] if ordered else None

    auto_details: Dict[str, Dict[str, Any]] = {}
    if strategy == 'ucb' and ordered:
        auto_details = server._auto_ucb_upstream_score_details(ordered, now=server.utcnow(), health_snapshot=health_snapshot, model_health=model_health_settings)

    seen_names: set[str] = set()
    attempts: List[Any] = []
    if primary:
        attempts.append(primary)
        seen_names.add(str(primary.name))
    for up in ordered:
        if str(up.name) in seen_names:
            continue
        attempts.append(up)
        seen_names.add(str(up.name))

    excluded: List[Any] = []
    for up in all_candidates or []:
        if not up or not getattr(up, 'name', None):
            continue
        if str(up.name) in seen_names:
            continue
        excluded.append(up)
        seen_names.add(str(up.name))
    catalog_filter_settings = server.get_effective_ai_catalog_filter_settings()

    allowed_set = {str(u.name or '').strip().lower() for u in filtered_candidates if u and u.name}
    deny_set = {n.lower() for n in upstream_denylist if n}
    allow_set = {n.lower() for n in upstream_allowlist if n}
    forced_low = forced_upstream_name.lower() if forced_upstream_name else ''

    ordered_union = [*attempts, *excluded]

    preview_model_candidates: Dict[str, List[str]] = {}
    for up in ordered_union:
        if not up or not getattr(up, 'name', None):
            continue
        base_url = str(getattr(up, 'url', '') or '').strip()
        try:
            preview_model_candidates[str(up.name)] = server.build_model_candidates_for_upstream(
                str(requested_model),
                explicit_model=bool(explicit_model),
                upstream=up,
                base_url=base_url,
                api_key=str(getattr(up, 'key', '') or ''),
                mode=str(getattr(up, 'mode', '') or 'auto'),
                include_global_priority=bool(model_priority_enabled),
            )
        except Exception:
            preview_model_candidates[str(up.name)] = []

    eligible_attempts: List[Any] = []
    for up in attempts:
        if not up or not getattr(up, 'name', None):
            continue
        if preview_model_candidates.get(str(up.name)):
            eligible_attempts.append(up)
    use_eligible_filter = bool(eligible_attempts)
    runtime_attempts = eligible_attempts if use_eligible_filter else attempts
    runtime_primary = runtime_attempts[0] if runtime_attempts else None
    attempt_order = {str(u.name): idx for idx, u in enumerate(runtime_attempts, 1) if u and getattr(u, 'name', None)}

    rows: List[Dict[str, Any]] = []
    attempted_names_set = {str(u.name) for u in attempts if u and getattr(u, 'name', None)}
    for up in ordered_union:
        h = health_by_name.get(up.name)
        base_url = str(getattr(up, 'url', '') or '').strip()
        now_epoch = time.time()
        cooldown_until_epoch = float(getattr(h, 'cooldown_until_epoch', 0.0) or 0.0) if h else 0.0
        quarantine_until_epoch = float(getattr(h, 'quarantine_until_epoch', 0.0) or 0.0) if h else 0.0
        if cooldown_until_epoch <= now_epoch:
            cooldown_until_epoch = 0.0
        if quarantine_until_epoch <= now_epoch:
            quarantine_until_epoch = 0.0
        decision = server._evaluate_catalog_filter_for_upstream(
            up,
            base_url=base_url,
            requested_model=requested_model,
            explicit_model=bool(explicit_model),
            include_global_priority=bool(model_priority_enabled),
            settings=catalog_filter_settings,
            include_metadata=True,
        )
        model_scores: Dict[str, Dict[str, Any]] = {}
        model_health_window = None
        if up and up.name:
            model_health_window = int(model_health_settings.get('window_mins') or 30)
            model_health_min_calls = int(model_health_settings.get('min_calls') or 0)
            model_health_latency_weight = float(model_health_settings.get('latency_weight') or 0.0)
            stats_map = server._get_upstream_model_health_snapshot([up.name], window_mins=model_health_window).get(up.name, {})
            for model_key, rec in (stats_map or {}).items():
                total = int(rec.get('total') or 0)
                success = int(rec.get('success') or 0)
                success_rate = (float(success) / float(total)) if total > 0 else None
                elapsed_count = int(rec.get('elapsed_count') or 0)
                avg_latency = (
                    (float(rec.get('elapsed_sum_ms') or 0) / float(elapsed_count))
                    if elapsed_count > 0
                    else None
                )
                eligible = bool(total >= model_health_min_calls and success_rate is not None and (model_health_latency_weight <= 0 or avg_latency is not None))
                score = None
                if eligible and success_rate is not None:
                    if model_health_latency_weight > 0 and avg_latency is not None:
                        score = success_rate - ((avg_latency / 1000.0) * model_health_latency_weight)
                    else:
                        score = success_rate
                model_scores[model_key] = {
                    'successRate5m': success_rate,
                    'avgLatencyMs5m': avg_latency,
                    'calls5m': total,
                    'score': score,
                    'eligible': eligible,
                }
        policy_reasons: List[str] = []
        name_low = str(up.name or '').strip().lower()
        if deny_set and name_low in deny_set:
            policy_reasons.append('upstream_denylist')
        if allow_set and name_low not in allow_set and (
            not forced_low or name_low != forced_low
        ):
            policy_reasons.append('upstream_not_in_allowlist')
        policy_allowed = bool(name_low in allowed_set or (forced_low and name_low == forced_low))

        excluded_reasons: List[str] = []
        if not policy_allowed:
            excluded_reasons.extend(policy_reasons or ['policy'])
        if bool(getattr(h, 'disabled', False)) if h else False:
            excluded_reasons.append('disabled')
        if quarantine_until_epoch > 0:
            excluded_reasons.append('quarantine')
        if cooldown_until_epoch > 0:
            excluded_reasons.append('cooldown')
        if bool(decision.get('applied')) and (not bool(decision.get('allowed'))):
            excluded_reasons.append('catalog_blocked')
        model_candidates = preview_model_candidates.get(str(up.name)) or []
        if use_eligible_filter and (str(up.name) in attempted_names_set) and (not model_candidates):
            excluded_reasons.append('no_model_candidates')

        rows.append({
            'name': str(up.name or ''),
            'url': base_url,
            'mode': str(getattr(up, 'mode', '') or 'auto'),
            'stream': getattr(up, 'stream', None) if isinstance(getattr(up, 'stream', None), bool) else None,
            'preferred_model': str(getattr(up, 'preferred_model', '') or '') or None,
            'model_fallbacks_raw': str(getattr(up, 'model_fallbacks_raw', '') or '') or None,
            'model_scores': model_scores,
            'model_health_window_mins': model_health_window,
            'model_health_profile': model_health_settings.get('profile'),
            'model_health_min_calls': model_health_settings.get('min_calls'),
            'model_health_latency_weight': model_health_settings.get('latency_weight'),
            'model_health_enabled': bool(model_health_enabled),
            'rate_limit_window_secs': int(getattr(up, 'rate_limit_window_secs', 0) or 0) or None,
            'rate_limit_max_requests': int(getattr(up, 'rate_limit_max_requests', 0) or 0) or None,
            'primary': bool(runtime_primary and up.name == runtime_primary.name),
            'disabled': bool(getattr(h, 'disabled', False)) if h else False,
            'cooldown_until_epoch': float(cooldown_until_epoch),
            'quarantine_until_epoch': float(quarantine_until_epoch),
            'consecutive_failures': int(getattr(h, 'consecutive_failures', 0) or 0) if h else 0,
            'last_status': getattr(h, 'last_status', None) if h else None,
            'last_error': str(getattr(h, 'last_error', '') or '') if h else '',
            'model_candidates': model_candidates,
            'catalog_filter_applied': bool(decision.get('applied')),
            'catalog_filter_allowed': bool(decision.get('allowed')),
            'catalog_filter_reason': str(decision.get('reason') or ''),
            'catalog_updated_at': decision.get('catalog_updated_at'),
            'catalog_is_fresh': decision.get('catalog_is_fresh'),
            'catalog_models_count': decision.get('catalog_models_count'),
            'auto_upstream': auto_details.get(str(up.name or '')) if strategy == 'ucb' else None,
            'policy_allowed': bool(policy_allowed),
            'policy_reasons': list(policy_reasons),
            'excluded_reasons': list(excluded_reasons),
            'attempted': str(up.name) in attempt_order,
            'attempt_index': attempt_order.get(str(up.name)),
        })

    effective = server.get_effective_ai_defaults()
    return jsonify({
        'effective': {
            'upstream_name': str(effective.get('upstream_name') or ''),
            'model_priority': bool(effective.get('model_priority')),
            'strategy': str(effective.get('strategy') or ''),
            'exploration_rate': float(effective.get('exploration_rate') or 0.0),
            'exploration_min_calls': int(effective.get('exploration_min_calls') or exploration_min_calls),
            'upstream_allowlist': list(effective.get('upstream_allowlist') or []),
            'upstream_denylist': list(effective.get('upstream_denylist') or []),
            'model_allowlist': list(effective.get('model_allowlist') or []),
            'model_denylist': list(effective.get('model_denylist') or []),
            'stream': bool(effective.get('stream')),
            'default_model': str(effective.get('model') or ''),
        },
        'request': {
            'requested_model': requested_model,
            'explicit_model': bool(explicit_model),
            'mode': str(mode or 'auto'),
        },
        'result': {
            'strategy': strategy or '',
            'model_priority_enabled': bool(model_priority_enabled),
            'upstream_attempts': rows,
        },
    }), 200


@admin_bp.route('/api/admin/ai/upstreams', methods=['GET'])
@token_required
def admin_list_ai_upstreams(current_user):
    import server
    resp = server.ensure_admin(current_user)
    if resp:
        return resp
    server.ensure_ai_upstream_dynamic_loaded()
    stored_records = server._read_ai_upstream_records()
    stored_names = {str(r.get('name') or '').strip().lower() for r in stored_records if isinstance(r.get('name'), str)}
    state = server._read_ai_upstreams_state_raw()
    caps_raw = state.get('capabilities') if isinstance(state.get('capabilities'), dict) else {}
    no_responses_until_by_name: Dict[str, float] = {}
    no_chat_until_by_name: Dict[str, float] = {}
    now_epoch = time.time()
    for up_name, rec in (caps_raw or {}).items():
        if not isinstance(up_name, str) or not up_name.strip() or not isinstance(rec, dict):
            continue
        until = server._parse_optional_float(rec.get('no_responses_until_epoch'))
        if until is None or float(until) <= now_epoch:
            until = None
        if until is not None and float(until) > now_epoch:
            no_responses_until_by_name[up_name.strip().lower()] = float(until)
        until_chat = server._parse_optional_float(rec.get('no_chat_until_epoch'))
        if until_chat is not None and float(until_chat) > now_epoch:
            no_chat_until_by_name[up_name.strip().lower()] = float(until_chat)
    with server.AI_UPSTREAM_LOCK:
        upstreams_snapshot = list(getattr(server.AI_UPSTREAM_POOL, 'upstreams', None) or [])
        health_snapshot = dict(getattr(server.AI_UPSTREAM_POOL, 'health', None) or {})
    metrics_names = [up.name for up in upstreams_snapshot if up and up.name]
    window_mins = int(server.AI_UPSTREAM_HEALTH_WINDOW_MINS or 30)
    min_calls = int(server.AI_UPSTREAM_HEALTH_MIN_CALLS or 0)
    penalty_weight = float(server.AI_UPSTREAM_HEALTH_PENALTY_WEIGHT or 0.0)
    metrics = server._collect_upstream_health_metrics(metrics_names, window_mins=window_mins, now=server.utcnow())
    rows: List[Dict[str, Any]] = []
    for up in upstreams_snapshot:
        h = health_snapshot.get(up.name)
        metric = metrics.get(up.name, {})
        total = int(metric.get('total') or 0)
        success = int(metric.get('success') or 0)
        failure = int(metric.get('failure') or 0)
        elapsed_sum = int(metric.get('elapsed_sum_ms') or 0)
        elapsed_count = int(metric.get('elapsed_count') or 0)
        avg_latency_ms = (float(elapsed_sum) / float(elapsed_count)) if elapsed_count > 0 else None
        success_rate = (float(success) / float(total)) if total > 0 else None
        failure_rate = (float(failure) / float(total)) if total > 0 else None
        penalty_rate = failure_rate or 0.0
        if total < min_calls:
            penalty_rate = 0.0
        penalty = penalty_weight * max(0.0, min(1.0, penalty_rate))
        base_priority = float(getattr(up, 'priority', 0) or 0.0)
        effective_priority = base_priority - penalty
        updated_at = metric.get('updated_at')
        no_responses_until_epoch = no_responses_until_by_name.get(up.name.strip().lower()) if up and up.name else None
        no_chat_until_epoch = no_chat_until_by_name.get(up.name.strip().lower()) if up and up.name else None
        rows.append({
            **up.public_dict(),
            'has_key': bool(getattr(up, 'key', '') or ''),
            'source': 'file' if up.name.strip().lower() in stored_names else 'runtime',
            'model_fallbacks_raw': getattr(up, 'model_fallbacks_raw', None),
            'no_responses_until_epoch': float(no_responses_until_epoch) if no_responses_until_epoch is not None else None,
            'no_chat_until_epoch': float(no_chat_until_epoch) if no_chat_until_epoch is not None else None,
            'disabled': bool(getattr(h, 'disabled', False)) if h else False,
            'cooldown_until_epoch': float(getattr(h, 'cooldown_until_epoch', 0.0) or 0.0) if h else 0.0,
            'quarantine_until_epoch': float(getattr(h, 'quarantine_until_epoch', 0.0) or 0.0) if h else 0.0,
            'consecutive_failures': int(getattr(h, 'consecutive_failures', 0) or 0) if h else 0,
            'last_status': getattr(h, 'last_status', None) if h else None,
            'last_error': getattr(h, 'last_error', '') if h else '',
            'last_success_epoch': getattr(h, 'last_success_epoch', None) if h else None,
            'window_mins': window_mins,
            'window_total_calls': total,
            'window_success_calls': success,
            'window_failure_calls': failure,
            'window_success_rate': success_rate,
            'window_failure_rate': failure_rate,
            'window_avg_latency_ms': avg_latency_ms,
            'health_penalty': penalty,
            'health_score': effective_priority,
            'health_updated_at': updated_at.isoformat() if updated_at else None,
        })
    return jsonify({'upstreams': rows}), 200


@admin_bp.route('/api/admin/ai/upstreams', methods=['POST'])
@token_required
def admin_create_ai_upstream(current_user):
    import server
    resp = server.ensure_admin(current_user)
    if resp:
        return resp
    server.ensure_ai_upstream_dynamic_loaded()
    data = request.get_json(silent=True) or {}
    name = server._normalize_upstream_name(data.get('name') or data.get('upstreamName'))
    if not name:
        return jsonify({'message': 'Invalid upstream name'}), 400
    raw_url = str(data.get('url') or '').strip()
    if not raw_url:
        return jsonify({'message': 'Upstream url is required'}), 400
    try:
        url = server.validate_custom_ai_url(raw_url).rstrip('/')
    except ValueError as exc:
        return jsonify({'message': str(exc)}), 400
    key = str(data.get('key') or '').strip()
    if not key:
        return jsonify({'message': 'Upstream key is required'}), 400
    mode = server._normalize_upstream_mode(data.get('mode'))
    stream = data.get('stream')
    window = server._parse_optional_int(data.get('rate_limit_window_secs') or data.get('rateLimitWindowSecs'))
    max_requests = server._parse_optional_int(data.get('rate_limit_max_requests') or data.get('rateLimitMaxRequests'))
    preferred_model = str(data.get('preferred_model') or data.get('preferredModel') or '').strip() or None
    fallbacks_raw = str(data.get('model_fallbacks_raw') or data.get('modelFallbacksRaw') or '').strip() or None
    priority = server._parse_optional_int(data.get('priority') or data.get('upstreamPriority'))

    if preferred_model or fallbacks_raw:
        catalog, _ = server._load_upstream_model_catalog_record_case_insensitive(name)
        if not catalog:
            return jsonify({
                'message': (
                    f'No cached /models catalog for upstream {name}. '
                    'Create the upstream first, refresh its catalog (or run preflight), then set preferred/fallback models.'
                ),
            }), 400
        if preferred_model:
            matched = server.match_model_id_from_catalog(preferred_model, catalog)
            if not matched:
                return jsonify({'message': f"Preferred model '{preferred_model}' is not present in cached /models for upstream {name}."}), 400
            preferred_model = matched
        if fallbacks_raw:
            validated: List[str] = []
            for raw in server.parse_model_fallbacks(fallbacks_raw):
                matched = server.match_model_id_from_catalog(raw, catalog)
                if not matched:
                    return jsonify({'message': f"Fallback model '{raw}' is not present in cached /models for upstream {name}."}), 400
                validated.append(matched)
            fallbacks_raw = ','.join(validated) if validated else None

    with server.AI_UPSTREAM_LOCK:
        records = server._read_ai_upstream_records()
        low = name.lower()
        if any(str(r.get('name') or '').strip().lower() == low for r in records):
            return jsonify({'message': 'Upstream already exists'}), 409
        records.append({
            'name': name,
            'url': url,
            'key': key,
            'mode': mode,
            'priority': priority,
            'stream': bool(stream) if isinstance(stream, bool) else None,
            'rate_limit_window_secs': window,
            'rate_limit_max_requests': max_requests,
            'preferred_model': preferred_model,
            'model_fallbacks_raw': fallbacks_raw,
        })
        server._write_ai_upstream_records(records)
        server._rebuild_ai_upstream_pool(preserve_health=True)

    server.log_audit_event('admin_create_ai_upstream', name, current_user, status='success')
    return jsonify({'upstream': {'name': name, 'url': url, 'mode': mode, 'stream': bool(stream) if isinstance(stream, bool) else None, 'priority': priority or 0, 'has_key': True}}), 201


@admin_bp.route('/api/admin/ai/upstreams/<string:upstream_name>', methods=['PUT'])
@token_required
def admin_update_ai_upstream(current_user, upstream_name: str):
    import server
    resp = server.ensure_admin(current_user)
    if resp:
        return resp
    server.ensure_ai_upstream_dynamic_loaded()
    target = server._normalize_upstream_name(upstream_name)
    if not target:
        return jsonify({'message': 'Invalid upstream name'}), 400
    data = request.get_json(silent=True) or {}

    with server.AI_UPSTREAM_LOCK:
        records = server._read_ai_upstream_records()
        low = target.lower()
        idx = next((i for i, r in enumerate(records) if str(r.get('name') or '').strip().lower() == low), None)
        base: Dict[str, Any] = records[idx] if idx is not None else {}
        before_url = str(base.get('url') or '').strip() if isinstance(base, dict) else ''
        before_key = str(base.get('key') or '').strip() if isinstance(base, dict) else ''
        if idx is None:
            existing = next((u for u in list(getattr(server.AI_UPSTREAM_POOL, 'upstreams', None) or []) if u.name == target), None)
            if not existing:
                return jsonify({'message': 'Upstream not found'}), 404
            base = {
                'name': target,
                'url': str(existing.url or '').strip(),
                'key': str(existing.key or ''),
                'priority': int(getattr(existing, 'priority', 0) or 0),
                'stream': existing.stream,
                'rate_limit_window_secs': existing.rate_limit_window_secs,
                'rate_limit_max_requests': existing.rate_limit_max_requests,
                'preferred_model': existing.preferred_model,
                'model_fallbacks_raw': existing.model_fallbacks_raw,
                'mode': existing.mode,
            }
            before_url = str(base.get('url') or '').strip()
            before_key = str(base.get('key') or '').strip()

        if 'url' in data:
            raw_url = str(data.get('url') or '').strip()
            if not raw_url:
                return jsonify({'message': 'Upstream url is required'}), 400
            try:
                base['url'] = server.validate_custom_ai_url(raw_url).rstrip('/')
            except ValueError as exc:
                return jsonify({'message': str(exc)}), 400
        if 'key' in data:
            base['key'] = str(data.get('key') or '').strip()
        if 'mode' in data:
            base['mode'] = server._normalize_upstream_mode(data.get('mode'))
        if 'stream' in data:
            raw_stream = data.get('stream')
            base['stream'] = bool(raw_stream) if raw_stream is not None else None
        if 'priority' in data or 'upstreamPriority' in data:
            base['priority'] = server._parse_optional_int(data.get('priority') or data.get('upstreamPriority'))
        if 'rate_limit_window_secs' in data or 'rateLimitWindowSecs' in data:
            base['rate_limit_window_secs'] = server._parse_optional_int(data.get('rate_limit_window_secs') or data.get('rateLimitWindowSecs'))
        if 'rate_limit_max_requests' in data or 'rateLimitMaxRequests' in data:
            base['rate_limit_max_requests'] = server._parse_optional_int(data.get('rate_limit_max_requests') or data.get('rateLimitMaxRequests'))
        if 'preferred_model' in data or 'preferredModel' in data:
            base['preferred_model'] = str(data.get('preferred_model') or data.get('preferredModel') or '').strip() or None
        if 'model_fallbacks_raw' in data or 'modelFallbacksRaw' in data:
            base['model_fallbacks_raw'] = str(data.get('model_fallbacks_raw') or data.get('modelFallbacksRaw') or '').strip() or None

        # Validate preferred/fallback models strictly against the cached /models catalog to avoid typos.
        if ('preferred_model' in data or 'preferredModel' in data) or ('model_fallbacks_raw' in data or 'modelFallbacksRaw' in data):
            desired_preferred = str(base.get('preferred_model') or '').strip() or None
            desired_fallbacks_raw = str(base.get('model_fallbacks_raw') or '').strip() or None
            if desired_preferred or desired_fallbacks_raw:
                catalog, _ = server._load_upstream_model_catalog_record_case_insensitive(target)
                if not catalog:
                    return jsonify({'message': f'No cached /models catalog for upstream {target}. Refresh catalog (or run preflight) before setting preferred/fallback models.'}), 400
                if desired_preferred:
                    matched = server.match_model_id_from_catalog(desired_preferred, catalog)
                    if not matched:
                        return jsonify({'message': f"Preferred model '{desired_preferred}' is not present in cached /models for upstream {target}."}), 400
                    base['preferred_model'] = matched
                if desired_fallbacks_raw:
                    validated: List[str] = []
                    for raw in server.parse_model_fallbacks(desired_fallbacks_raw):
                        matched = server.match_model_id_from_catalog(raw, catalog)
                        if not matched:
                            return jsonify({'message': f"Fallback model '{raw}' is not present in cached /models for upstream {target}."}), 400
                        validated.append(matched)
                    base['model_fallbacks_raw'] = ','.join(validated) if validated else None

        # If an upstream was disabled (typically because of an auth failure) and the admin updates
        # its credentials/endpoint, automatically re-enable it to avoid requiring a second manual step.
        after_url = str(base.get('url') or '').strip()
        after_key = str(base.get('key') or '').strip()
        changed_url = ('url' in data) and (after_url != before_url)
        changed_key = ('key' in data) and (after_key != before_key)
        if changed_url or changed_key:
            try:
                disabled = server._disabled_upstream_names()
                disabled = [n for n in disabled if str(n).strip().lower() != low]
                server._set_disabled_upstream_names(disabled)
            except Exception:
                pass
            try:
                server._clear_ai_upstream_runtime_health(target)
                server._clear_ai_upstream_model_cooldowns_for_upstream(target)
            except Exception:
                pass
            try:
                h = (getattr(server.AI_UPSTREAM_POOL, 'health', None) or {}).get(target)
                if h:
                    h.disabled = False
                    h.consecutive_failures = 0
                    h.cooldown_until_epoch = 0.0
            except Exception:
                pass

        if idx is None:
            records.append(base)
        else:
            records[idx] = base
        server._write_ai_upstream_records(records)
        server._rebuild_ai_upstream_pool(preserve_health=True)

    server.log_audit_event('admin_update_ai_upstream', target, current_user, status='success')
    return jsonify({'upstream': {'name': target, 'url': str(base.get("url") or ""), 'mode': str(base.get("mode") or "auto"), 'priority': int(base.get("priority") or 0), 'has_key': bool(str(base.get("key") or ""))}}), 200


@admin_bp.route('/api/admin/ai/upstreams/<string:upstream_name>/disabled', methods=['PUT'])
@token_required
def admin_set_ai_upstream_disabled(current_user, upstream_name: str):
    import server
    resp = server.ensure_admin(current_user)
    if resp:
        return resp
    server.ensure_ai_upstream_dynamic_loaded()
    target = server._normalize_upstream_name(upstream_name)
    if not target:
        return jsonify({'message': 'Invalid upstream name'}), 400
    data = request.get_json(silent=True) or {}
    disabled = bool(data.get('disabled'))
    with server.AI_UPSTREAM_LOCK:
        names = server._disabled_upstream_names()
        low = target.lower()
        if disabled:
            if not any(str(n).strip().lower() == low for n in names):
                names.append(target)
        else:
            names = [n for n in names if str(n).strip().lower() != low]
        server._set_disabled_upstream_names(names)
        # Manual disable/enable should also clear runtime state so the operator action takes precedence
        # and avoids stale cooldowns/model-cooldowns when re-enabled.
        try:
            server._clear_ai_upstream_runtime_health(target)
            server._clear_ai_upstream_model_cooldowns_for_upstream(target)
        except Exception:
            pass
        server._rebuild_ai_upstream_pool(preserve_health=True)
    server.log_audit_event('admin_set_ai_upstream_disabled', target, current_user, status='success')
    return jsonify({'upstreamName': target, 'disabled': disabled}), 200


@admin_bp.route('/api/admin/ai/upstreams/<string:upstream_name>/cooldown', methods=['PUT'])
@token_required
def admin_set_ai_upstream_cooldown(current_user, upstream_name: str):
    import server
    resp = server.ensure_admin(current_user)
    if resp:
        return resp
    server.ensure_ai_upstream_dynamic_loaded()
    target = server._normalize_upstream_name(upstream_name)
    if not target:
        return jsonify({'message': 'Invalid upstream name'}), 400
    data = request.get_json(silent=True) or {}
    raw_secs = data.get('cooldown_secs') if 'cooldown_secs' in data else data.get('cooldownSecs')
    raw_until = data.get('cooldown_until_epoch') if 'cooldown_until_epoch' in data else data.get('cooldownUntilEpoch')
    clear = bool(data.get('clear'))
    cooldown_secs = server._parse_optional_int(raw_secs) if raw_secs is not None else None
    cooldown_until = server._parse_optional_float(raw_until) if raw_until is not None else None
    if cooldown_secs is None and cooldown_until is None and not clear:
        return jsonify({'message': 'cooldown_secs, cooldown_until_epoch, or clear is required'}), 400
    now_epoch = time.time()
    remaining = 0
    cooldown_until_value = 0.0
    with server.AI_UPSTREAM_LOCK:
        upstream = next((u for u in list(getattr(server.AI_UPSTREAM_POOL, 'upstreams', None) or []) if u.name == target), None)
        if not upstream:
            return jsonify({'message': 'Upstream not found'}), 404
        h = (getattr(server.AI_UPSTREAM_POOL, 'health', None) or {}).setdefault(upstream.name, AIUpstreamHealth())
        if clear or (cooldown_secs is not None and cooldown_secs <= 0) or (cooldown_until is not None and cooldown_until <= now_epoch):
            h.cooldown_until_epoch = 0.0
            h.quarantine_until_epoch = 0.0
            h.consecutive_failures = 0
            try:
                server._clear_ai_upstream_runtime_health(target)
            except Exception:
                pass
        elif cooldown_secs is not None:
            secs = max(0, int(cooldown_secs))
            h.cooldown_until_epoch = max(float(h.cooldown_until_epoch or 0.0), now_epoch + secs)
        elif cooldown_until is not None:
            until = float(cooldown_until)
            h.cooldown_until_epoch = max(float(h.cooldown_until_epoch or 0.0), until)
        cooldown_until_value = float(h.cooldown_until_epoch or 0.0)
        remaining = max(0, int(cooldown_until_value - now_epoch))
        if cooldown_until_value > now_epoch:
            try:
                server._persist_ai_upstream_runtime_health(
                    target,
                    cooldown_until_epoch=cooldown_until_value,
                    consecutive_failures=int(getattr(h, 'consecutive_failures', 0) or 0),
                    last_status=getattr(h, 'last_status', None),
                    last_error=str(getattr(h, 'last_error', '') or '')[:200],
                )
            except Exception:
                pass

    server.log_audit_event('admin_set_ai_upstream_cooldown', target, current_user, status='success')
    return jsonify({'upstreamName': target, 'cooldown_until_epoch': cooldown_until_value, 'cooldown_remaining_secs': remaining}), 200


@admin_bp.route('/api/admin/ai/upstreams/<string:upstream_name>/catalog/refresh', methods=['POST'])
@token_required
def admin_refresh_ai_upstream_catalog(current_user, upstream_name: str):
    import server
    resp = server.ensure_admin(current_user)
    if resp:
        return resp
    server.ensure_ai_upstream_dynamic_loaded()
    target = server._normalize_upstream_name(upstream_name)
    if not target:
        return jsonify({'message': 'Invalid upstream name'}), 400

    with server.AI_UPSTREAM_LOCK:
        upstream = next((u for u in list(getattr(server.AI_UPSTREAM_POOL, 'upstreams', None) or []) if u and u.name == target), None)
    if not upstream:
        return jsonify({'message': 'Upstream not found'}), 404

    base_url = str(getattr(upstream, 'url', '') or '').strip()
    api_key = str(getattr(upstream, 'key', '') or '').strip()
    mode = str(getattr(upstream, 'mode', '') or 'auto').strip() or 'auto'
    if not base_url:
        return jsonify({'message': 'Upstream URL is missing'}), 400
    if not api_key:
        return jsonify({'message': 'Upstream key is missing'}), 400

    root = server.build_root_v1(base_url)
    if not root:
        return jsonify({'message': 'Upstream URL is invalid'}), 400
    url = f"{root}/models"
    headers = server.build_upstream_headers(api_key, stream=False)

    try:
        upstream_resp = requests.get(url, headers=headers, timeout=server.UPSTREAM_MODEL_CATALOG_TIMEOUT_SECS)
    except requests.RequestException as exc:
        return jsonify({'message': f'Failed to fetch upstream catalog: {exc.__class__.__name__}'}), 502

    content_type = str(upstream_resp.headers.get('content-type') or '')
    if not upstream_resp.ok:
        snippet = (upstream_resp.text or '').replace('\r', ' ').replace('\n', ' ').strip()[:260]
        suffix = f" Body: {snippet}" if snippet else ''
        return jsonify({'message': f'Upstream /models returned HTTP {upstream_resp.status_code} ({content_type or "unknown"}).{suffix}'}), 502

    try:
        data = upstream_resp.json()
    except Exception:
        snippet = (upstream_resp.text or '').replace('\r', ' ').replace('\n', ' ').strip()[:260]
        suffix = f" Body: {snippet}" if snippet else ''
        return jsonify({'message': f'Upstream /models returned non-JSON response ({content_type or "unknown"}).{suffix}'}), 502

    models = server._extract_model_ids(data)
    if not models:
        return jsonify({'message': 'Upstream /models response contains no model ids (expected {"data":[{"id":...}]})'}), 502

    ids = {m.strip() for m in models if str(m).strip()}
    server._record_upstream_model_catalog(
        upstream_name=upstream.name,
        upstream_host=server._safe_host_from_url(base_url),
        mode=mode,
        models=ids,
    )
    server._auto_update_model_map_for_upstream(upstream.name, ids)
    server.log_audit_event('admin_refresh_ai_upstream_catalog', target, current_user, status='success')
    return jsonify({'ok': True, 'upstreamName': target, 'count': len(ids), 'url': url}), 200


@admin_bp.route('/api/admin/ai/upstreams/<string:upstream_name>/probe', methods=['POST'])
@token_required
def admin_probe_ai_upstream(current_user, upstream_name: str):
    import server
    resp = server.ensure_admin(current_user)
    if resp:
        return resp
    server.ensure_ai_upstream_dynamic_loaded()
    target = server._normalize_upstream_name(upstream_name)
    if not target:
        return jsonify({'message': 'Invalid upstream name'}), 400
    data = request.get_json(silent=True) or {}

    with server.AI_UPSTREAM_LOCK:
        upstream = next((u for u in list(getattr(server.AI_UPSTREAM_POOL, 'upstreams', None) or []) if u.name == target), None)
    if not upstream:
        return jsonify({'message': 'Upstream not found'}), 404

    base_url = str(getattr(upstream, 'url', '') or '').strip()
    api_key = str(getattr(upstream, 'key', '') or '')
    mode = str(getattr(upstream, 'mode', '') or 'auto')
    if not base_url:
        return jsonify({'message': 'Upstream URL is missing'}), 400
    if not api_key:
        return jsonify({'message': 'Upstream key is missing'}), 400

    raw_model = str(data.get('model') or data.get('requested_model') or data.get('requestedModel') or '').strip()
    requested_model = raw_model
    if not requested_model:
        preferred = str(getattr(upstream, 'preferred_model', '') or '').strip()
        effective = server.get_effective_ai_defaults()
        fallback = str(effective.get('model') or '').strip()
        canon = server._experience_first_canonical_models()
        requested_model = preferred or fallback or (canon[0] if canon else '')
    if not requested_model:
        return jsonify({'message': 'No model specified and no default model configured'}), 400

    prompt = str(data.get('prompt') or 'ping').strip() or 'ping'
    try:
        timeout_secs = int(data.get('timeout_secs') or data.get('timeoutSecs') or 20)
    except Exception:
        timeout_secs = 20
    timeout_secs = max(1, min(60, int(timeout_secs)))

    models_override: Optional[List[str]] = None
    if raw_model:
        try:
            models_override = server.build_model_candidates_for_upstream(
                raw_model,
                explicit_model=True,
                upstream=upstream,
                base_url=base_url,
                api_key=api_key,
                mode=mode,
                include_global_priority=False,
            )
        except Exception:
            models_override = [raw_model]

    try:
        probe = server._probe_upstream_for_preflight(
            upstream,
            timeout_secs=timeout_secs,
            prompt=prompt,
            max_tokens=2,
            max_models=1 if raw_model else 2,
            models_override=models_override,
        )
    except Exception as exc:
        return jsonify({'message': f'Probe failed: {exc.__class__.__name__}'}), 502

    if not probe or not probe.get('ok'):
        message = str(probe.get('message') if isinstance(probe, dict) else '') if probe else ''
        message = message.strip() or 'Unable to reach upstream'
        return jsonify({'message': f'Probe failed: {message}'}), 502

    url = str(probe.get('url') or '')
    elapsed_ms = int(probe.get('elapsedMs') or 0) if isinstance(probe.get('elapsedMs'), (int, float)) else None
    status = int(probe.get('status') or 200) if isinstance(probe.get('status'), (int, float)) else 200
    used_model = probe.get('used_model') if isinstance(probe, dict) else None

    server.log_audit_event('admin_probe_ai_upstream', target, current_user, status='success')
    return jsonify({
        'ok': True,
        'upstreamName': target,
        'url': url,
        'mode': mode,
        'requested_model': requested_model,
        'used_model': used_model,
        'elapsed_ms': elapsed_ms,
        'http_status': int(status),
        'probe': probe,
    }), 200


@admin_bp.route('/api/admin/ai/upstreams/<string:upstream_name>', methods=['DELETE'])
@token_required
def admin_delete_ai_upstream(current_user, upstream_name: str):
    import server
    resp = server.ensure_admin(current_user)
    if resp:
        return resp
    server.ensure_ai_upstream_dynamic_loaded()
    target = server._normalize_upstream_name(upstream_name)
    if not target:
        return jsonify({'message': 'Invalid upstream name'}), 400
    removed = False
    disabled = False
    with server.AI_UPSTREAM_LOCK:
        records = server._read_ai_upstream_records()
        low = target.lower()
        kept = [r for r in records if str(r.get('name') or '').strip().lower() != low]
        removed = len(kept) != len(records)
        if removed:
            server._write_ai_upstream_records(kept)
        else:
            names = server._disabled_upstream_names()
            if not any(str(n).strip().lower() == low for n in names):
                names.append(target)
                server._set_disabled_upstream_names(names)
                disabled = True
        server._rebuild_ai_upstream_pool(preserve_health=True)
    server.log_audit_event('admin_delete_ai_upstream', target, current_user, status='success')
    return jsonify({'upstreamName': target, 'removed': removed, 'disabled': disabled}), 200


@admin_bp.route('/api/admin/users', methods=['GET'])
@token_required
def admin_list_users(current_user):
    import server
    resp = server.ensure_admin(current_user)
    if resp:
        return resp
    status_filter = request.args.get('status')
    email_filter = request.args.get('email')
    query = User.query
    if status_filter == 'unverified':
        query = query.filter_by(is_verified=False)
    if email_filter:
        query = query.filter(User.email.ilike(f"%{email_filter.strip()}%"))
    users = [user.to_dict() for user in query.order_by(User.created_at.desc()).limit(100)]
    return jsonify({'users': users}), 200


@admin_bp.route('/api/admin/app-settings', methods=['GET'])
@token_required
def admin_get_app_settings(current_user):
    import server
    resp = server.ensure_admin(current_user)
    if resp:
        return resp
    payload = server._read_app_settings_file_payload()
    schema_version = int(payload.get('schema_version') or 1)
    raw_settings = payload.get('settings') if isinstance(payload.get('settings'), dict) else {}
    redacted, secrets_present = server._redact_app_settings(dict(raw_settings or {}))
    restart_needed, restart_reasons = server._restart_needed_against_baseline()
    return jsonify({
        'path': str(server._app_settings_file_path()),
        'schema_version': int(schema_version),
        'settings': redacted,
        'secrets_present': secrets_present,
        'sources': server._app_settings_sources_summary(),
        'effective': server._effective_app_settings_summary(),
        'restart_required': True,
        'restart_required_keys': list(server.APP_SETTINGS_RESTART_REQUIRED_KEYS),
        'restart_needed': bool(restart_needed),
        'restart_reasons': restart_reasons,
    }), 200


@admin_bp.route('/api/admin/app-settings', methods=['PUT'])
@token_required
def admin_put_app_settings(current_user):
    import server
    resp = server.ensure_admin(current_user)
    if resp:
        return resp
    incoming = request.get_json(silent=True) or {}
    if not isinstance(incoming, dict):
        return jsonify({'message': 'Invalid payload'}), 400
    incoming_settings = incoming.get('settings')
    if not isinstance(incoming_settings, dict):
        return jsonify({'message': 'Missing settings object'}), 400

    normalized_patch, errors, warnings = server._validate_app_settings_patch(incoming_settings)
    if errors:
        return jsonify({
            'message': 'Invalid settings values.',
            'errors': errors,
            'warnings': warnings,
        }), 400

    existing_payload = server._read_app_settings_file_payload()
    schema_version = int(existing_payload.get('schema_version') or 1)
    settings = existing_payload.get('settings') if isinstance(existing_payload.get('settings'), dict) else {}
    existing_settings: Dict[str, Any] = dict(settings or {})
    next_settings: Dict[str, Any] = dict(existing_settings or {})

    for key, value in normalized_patch.items():
        if key is None:
            continue
        key_str = str(key).strip()
        if not key_str:
            continue
        key_norm = key_str.lower()
        is_sensitive = key_norm in server.APP_SETTINGS_SENSITIVE_KEYS or any(
            token in key_norm for token in ('password', 'secret', 'token', 'api_key', 'access_key')
        )
        # Allow explicit deletion via null.
        if value is None:
            next_settings.pop(key_str, None)
            continue
        # If the client sends back a redaction marker, treat as "no change" for secrets.
        if is_sensitive and isinstance(value, str) and value.strip().lower() in ('***redacted***', '<redacted>', 'redacted'):
            continue
        next_settings[key_str] = value

    changed_keys: List[str] = []
    try:
        all_keys = set(existing_settings.keys()) | set(next_settings.keys())
        for key in sorted(all_keys):
            if existing_settings.get(key) != next_settings.get(key):
                changed_keys.append(key)
    except Exception:
        changed_keys = []

    restart_required = False
    try:
        for key in server.APP_SETTINGS_RESTART_REQUIRED_KEYS:
            if existing_settings.get(key) != next_settings.get(key):
                restart_required = True
                break
    except Exception:
        restart_required = True

    server._write_app_settings_file_payload({'schema_version': int(schema_version), 'settings': next_settings})
    runtime_apply = server.apply_app_settings_runtime()
    restart_needed, restart_reasons = server._restart_needed_against_baseline()
    server.log_audit_event('admin_put_app_settings', 'app_settings.json', current_user, status='success')

    redacted, secrets_present = server._redact_app_settings(next_settings)
    return jsonify({
        'path': str(server._app_settings_file_path()),
        'schema_version': int(schema_version),
        'settings': redacted,
        'secrets_present': secrets_present,
        'sources': server._app_settings_sources_summary(),
        'effective': server._effective_app_settings_summary(),
        'restart_required': bool(restart_required),
        'restart_required_keys': list(server.APP_SETTINGS_RESTART_REQUIRED_KEYS),
        'restart_needed': bool(restart_needed),
        'restart_reasons': restart_reasons,
        'changed_keys': changed_keys,
        'runtime_apply': runtime_apply,
        'validation_warnings': warnings,
    }), 200


@admin_bp.route('/api/admin/app-settings/reload', methods=['POST'])
@token_required
def admin_reload_app_settings(current_user):
    import server
    resp = server.ensure_admin(current_user)
    if resp:
        return resp
    runtime_apply = server.apply_app_settings_runtime()
    payload = server._read_app_settings_file_payload()
    schema_version = int(payload.get('schema_version') or 1)
    raw_settings = payload.get('settings') if isinstance(payload.get('settings'), dict) else {}
    redacted, secrets_present = server._redact_app_settings(dict(raw_settings or {}))
    restart_needed, restart_reasons = server._restart_needed_against_baseline()
    server.log_audit_event('admin_reload_app_settings', 'app_settings.json', current_user, status='success')
    return jsonify({
        'path': str(server._app_settings_file_path()),
        'schema_version': int(schema_version),
        'settings': redacted,
        'secrets_present': secrets_present,
        'sources': server._app_settings_sources_summary(),
        'effective': server._effective_app_settings_summary(),
        'restart_required': False,
        'restart_required_keys': list(server.APP_SETTINGS_RESTART_REQUIRED_KEYS),
        'restart_needed': bool(restart_needed),
        'restart_reasons': restart_reasons,
        'runtime_apply': runtime_apply,
    }), 200


@admin_bp.route('/api/admin/users/<int:user_id>', methods=['PATCH'])
@token_required
def admin_update_user(current_user, user_id):
    import server
    resp = server.ensure_admin(current_user)
    if resp:
        return resp
    target = User.query.filter_by(id=user_id).first()
    if not target:
        return jsonify({'message': 'User not found'}), 404
    data = request.get_json(silent=True) or {}
    updated = False
    new_role = data.get('role')
    if new_role in ('user', 'admin'):
        target.role = new_role
        updated = True
    if 'is_verified' in data:
        target.is_verified = bool(data['is_verified'])
        updated = True
    if not updated:
        return jsonify({'message': 'No valid updates provided.'}), 400
    db.session.commit()
    server.log_audit_event('admin_update_user', target.email, current_user, status='success')
    return jsonify({'user': target.to_dict()}), 200


@admin_bp.route('/api/admin/audit', methods=['GET'])
@token_required
def admin_list_audit_logs(current_user):
    import server
    resp = server.ensure_admin(current_user)
    if resp:
        return resp
    limit = request.args.get('limit', type=int) or 200
    action_filter = request.args.get('action')
    query = AuditLog.query
    if action_filter:
        query = query.filter(AuditLog.action == str(action_filter).strip())
    records = query.order_by(AuditLog.created_at.desc()).limit(min(limit, 500)).all()
    return jsonify({'logs': [rec.to_dict() for rec in records]}), 200


"""AI Chat, Messages, Config, Upload, and Optimize blueprint."""
import datetime
import hashlib
import functools
import json
import os
import re
import subprocess
import sys
import tempfile
import time
import uuid
from contextlib import contextmanager
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple
from flask import Blueprint, request, jsonify, Response, stream_with_context, has_request_context, g, current_app
import requests
from sqlalchemy import case, func
from werkzeug.utils import secure_filename
from ai_upstreams import AIUpstream
from database import db, ChatMessageLog, AIPreviewHistory, AIConversation, PendingGeneration, TestCase
from database import AIUpstreamErrorEvent, AIUpstreamMinuteStat, AIUpstreamModelCatalog, AIUpstreamModelStat
from message_id_rules import build_message_id_from_key, validate_message_id
from selection_utils import normalize_selection
from utils.auth_helpers import token_required, ensure_admin, resolve_optional_user, utcnow
from utils.sbi_descriptions import restore_sbi_descriptions, description_representation_digest
from utils.http_library_identity import http_library_identity
_ROOT = Path(__file__).resolve().parent.parent
_TRUTH_PIPELINE_DIR = _ROOT / 'specs' / 'truth_pipeline'
if str(_TRUTH_PIPELINE_DIR) not in sys.path:
    sys.path.insert(0, str(_TRUTH_PIPELINE_DIR))
from public_truth_projection import PublicTruthProjectionError, frozen_public_truth_projection_session, get_public_truth_projection_context, project_public_truth_record_in_session
ai_chat_bp = Blueprint('ai_chat', __name__)

def _ai_chat_provider() -> str:
    return 'upstream'

@ai_chat_bp.route('/api/config', methods=['GET'])
def get_config():
    import server
    server.ensure_ai_upstream_dynamic_loaded()
    chat_provider = _ai_chat_provider()
    defaults = server.get_effective_ai_defaults()
    default_mode = 'pool'
    pool_has_key = False
    upstream_count = 0
    try:
        upstreams = list(getattr(server.AI_UPSTREAM_POOL, 'upstreams', None) or [])
        upstream_count = len(upstreams)
        for up in upstreams:
            if up and getattr(up, 'key', None):
                pool_has_key = True
                break
    except Exception:
        pool_has_key = False
        upstream_count = 0
    rate_cfg, _ = server._read_ai_server_rate_limit_config()
    window_effective, cap_effective = server._effective_ai_server_rate_limit()
    available = server._count_available_default_ai_upstreams()
    pool_configured = bool(upstream_count > 0 and pool_has_key)
    return jsonify({'ai_api_url': '' if default_mode == 'pool' else defaults.get('url') or '', 'ai_model': defaults.get('model') or '', 'ai_stream': bool(defaults.get('stream')), 'ai_has_key': bool(defaults.get('has_key')) or pool_has_key, 'ai_default_mode': default_mode, 'ai_chat_provider': chat_provider, 'ai_case_agent': chat_provider == 'codex', 'ai_upstream_count': upstream_count, 'ai_pool_configured': pool_configured, 'ai_three_stage_enabled': server.AI_THREE_STAGE_ENABLED, 'ai_server_rate_limit_window_secs': int(rate_cfg.get('window_secs') or 0), 'ai_server_rate_limit_max_requests': int(rate_cfg.get('max_requests') or 0), 'ai_server_rate_limit_effective_max_requests': int(cap_effective), 'ai_server_rate_limit_available_upstreams': int(available), 'ai_rate_limit_window_secs': server.RATE_LIMIT_WINDOW_SECS, 'ai_rate_limit_max_requests': server.RATE_LIMIT_MAX_REQUESTS, 'ai_custom_max_in_flight': server.AI_CUSTOM_MAX_IN_FLIGHT})

def probe_ai_upstream_connection(settings: dict, timeout_secs: int, probe_stream: bool) -> Dict[str, Any]:
    import server
    base_url = settings.get('url') or ''
    model = settings.get('model')
    if not model:
        canon = server._experience_first_canonical_models()
        model = canon[0] if canon else ''
    api_key = settings.get('key') or ''
    urls = server.candidate_urls(base_url)
    result: Dict[str, Any] = {'ok': False, 'base_url': base_url, 'model': server.adjust_model_for_host(model, base_url), 'used_url': None, 'elapsed_ms': None, 'content_type': None, 'tried': [], 'error': None, 'stream': None}
    if not urls:
        result['error'] = 'invalid_api_url'
        return result
    if not result.get('model'):
        result['error'] = 'missing_model'
        return result
    payload = {'model': result['model'], 'messages': [{'role': 'user', 'content': 'ping'}], 'temperature': 0.0, 'top_p': 1.0, 'stream': False}
    session = requests.Session()
    last_error: Optional[str] = None
    used_url: Optional[str] = None
    for url in urls:
        attempt_entry: Dict[str, Any] = {'url': url}
        try:
            headers = server.build_upstream_headers(api_key, False)
            body = server.prepare_body_for_url(url, payload, False)
            start = time.time()
            resp = session.post(url, headers=headers, json=body, timeout=timeout_secs, stream=False)
            attempt_entry['status'] = resp.status_code
            attempt_entry['elapsed_ms'] = int((time.time() - start) * 1000)
            if resp.ok:
                used_url = url
                result['ok'] = True
                result['used_url'] = url
                result['elapsed_ms'] = attempt_entry['elapsed_ms']
                result['content_type'] = (resp.headers.get('Content-Type') or '').lower()
                resp.close()
                break
            try:
                snippet = resp.text[:200]
            except Exception:
                snippet = ''
            last_error = f'HTTP {resp.status_code}: {snippet}'.strip()
            attempt_entry['error'] = last_error
            resp.close()
        except Exception as exc:
            last_error = str(exc)
            attempt_entry['error'] = last_error
        result['tried'].append(attempt_entry)
    if not used_url:
        result['error'] = last_error or 'upstream_unreachable'
        return result
    if not probe_stream:
        return result
    stream_url = server.normalize_openai_url(base_url) or used_url
    stream_entry: Dict[str, Any] = {'url': stream_url, 'supports': False, 'status': None, 'content_type': None, 'error': None}
    try:
        headers = server.build_upstream_headers(api_key, True)
        stream_payload = dict(payload)
        stream_payload['stream'] = True
        body = server.prepare_body_for_url(stream_url, stream_payload, True)
        timeout_cap = max(3, min(10, timeout_secs))
        start = time.time()
        resp = session.post(stream_url, headers=headers, json=body, timeout=(timeout_cap, timeout_cap), stream=True)
        stream_entry['status'] = resp.status_code
        stream_entry['elapsed_ms'] = int((time.time() - start) * 1000)
        stream_entry['content_type'] = (resp.headers.get('Content-Type') or '').lower()
        stream_entry['supports'] = bool(resp.ok) and 'text/event-stream' in (stream_entry['content_type'] or '')
        resp.close()
    except Exception as exc:
        stream_entry['error'] = str(exc)
    result['stream'] = stream_entry
    return result

@ai_chat_bp.route('/api/ai/upstream/test', methods=['POST'])
@token_required
def test_ai_upstream(current_user):
    import server
    resp = server.ensure_admin(current_user)
    if resp:
        return resp
    data = request.get_json(silent=True) or {}
    overrides = data.get('settings')
    if overrides is not None and (not isinstance(overrides, dict)):
        return (jsonify({'ok': False, 'error': 'invalid_settings', 'message': 'settings must be an object'}), 400)
    probe_stream = data.get('probeStream')
    probe_stream_value = True if probe_stream is None else bool(probe_stream)
    timeout_raw = data.get('timeoutSecs') or data.get('timeout_secs')
    try:
        timeout_secs = int(timeout_raw) if timeout_raw is not None else 10
    except Exception:
        timeout_secs = 10
    timeout_secs = max(3, min(timeout_secs, 20))
    auth_user = current_user
    client_id = server.get_client_identifier()
    slot_acquired = False
    custom_slot_acquired = False
    default_mode = server.is_default_ai_mode(overrides)
    quota_mode = server.is_shared_default_ai_quota(overrides)
    try:
        if quota_mode:
            if not server.consume_default_ai_rate_limit(overrides, client_id=client_id, bucket_suffix='upstream_test'):
                return server.rate_limit_response()
        if quota_mode:
            slot_acquired, active_info = server.acquire_ai_generation_slot(auth_user)
            if not slot_acquired:
                return (jsonify({'ok': False, 'error': 'ai_busy', 'message': server._default_ai_busy_message(active_info)}), 429)
        else:
            custom_slot_acquired, active_info = server.acquire_custom_ai_generation_slot(auth_user)
            if not custom_slot_acquired:
                limit = int((active_info or {}).get('limit') or server.AI_CUSTOM_MAX_IN_FLIGHT or 0)
                in_flight = int((active_info or {}).get('in_flight') or limit or 0)
                return (jsonify({'ok': False, 'error': 'ai_busy', 'message': f'Too many concurrent custom AI requests ({in_flight}/{limit}). Please wait for an existing request to finish.'}), 429)
        try:
            settings = server.merge_settings(overrides)
        except ValueError as exc:
            return (jsonify({'ok': False, 'error': 'invalid_settings', 'message': str(exc)}), 400)
        selected_upstream = None
        if default_mode and getattr(server.AI_UPSTREAM_POOL, 'upstreams', None):
            server.ensure_ai_upstream_dynamic_loaded()
            selected_upstream = server.select_default_ai_upstream(overrides, advance_cursor=False)
            if not selected_upstream:
                try:
                    with server.AI_UPSTREAM_LOCK:
                        candidates = server.AI_UPSTREAM_POOL.candidates(advance_cursor=False)
                    selected_upstream = candidates[0] if candidates else None
                except Exception:
                    selected_upstream = None
            if selected_upstream:
                settings = dict(settings)
                settings['url'] = selected_upstream.url
                settings['key'] = selected_upstream.key or ''
        result = probe_ai_upstream_connection(settings, timeout_secs=timeout_secs, probe_stream=probe_stream_value)
        result['mode'] = 'default' if default_mode else 'custom'
        if selected_upstream:
            result['upstream'] = selected_upstream.name
        return jsonify(result)
    finally:
        if slot_acquired:
            server.release_ai_generation_slot()
        if custom_slot_acquired:
            server.release_custom_ai_generation_slot()

@ai_chat_bp.route('/api/ai/previews/fix', methods=['POST'])
@token_required
def fix_ai_preview_flow(current_user):
    import server
    '\n    Dedicated (non-chat) self-heal action for AI preview drafts.\n\n    The client supplies the current preview entry (prefer displaySteps) and optional AI settings overrides.\n    The backend runs the existing Intent->Editor->Critic pipeline with strict validations to attempt repairing\n    blocked steps (unsupported message_idx, invalid message_key, or cross-step context violations).\n    '
    data = request.get_json(silent=True) or {}
    overrides = data.get('settings')
    if overrides is not None and (not isinstance(overrides, dict)):
        return (jsonify({'ok': False, 'error': 'invalid_settings', 'message': 'settings must be an object'}), 400)
    auto_flag = data.get('auto')
    if auto_flag is None:
        auto_flag = data.get('autoFix')
    auto_fix = bool(auto_flag)
    entry = data.get('entry') if isinstance(data.get('entry'), dict) else {}
    preview_id = data.get('previewId') or data.get('preview_id') or entry.get('id') or entry.get('previewId') or entry.get('preview_id')
    if not preview_id:
        return (jsonify({'ok': False, 'error': 'preview_id_required', 'message': 'previewId is required'}), 400)
    preview_id = str(preview_id)

    def coerce_steps(value: Any) -> List[Dict[str, Any]]:
        if not isinstance(value, list):
            return []
        return [step for step in value if isinstance(step, dict)]
    display_steps = coerce_steps(entry.get('displaySteps')) or coerce_steps(entry.get('display_steps')) or coerce_steps(data.get('displaySteps')) or coerce_steps(data.get('display_steps'))
    if not display_steps:
        display_steps = coerce_steps(entry.get('steps')) or coerce_steps(data.get('steps'))
    if not display_steps:
        return (jsonify({'ok': False, 'error': 'display_steps_required', 'message': 'entry.displaySteps (or steps) is required'}), 400)

    def extract_errors(step: Dict[str, Any]) -> List[str]:
        raw = step.get('validation_errors')
        if raw is None:
            raw = step.get('validationErrors')
        if isinstance(raw, list):
            return [str(item) for item in raw if item is not None and str(item).strip()]
        if isinstance(raw, str) and raw.strip():
            return [raw.strip()]
        return []
    blocked: List[Tuple[int, Dict[str, Any], List[str]]] = []
    for idx, step in enumerate(display_steps):
        applyable = step.get('applyable')
        doc_status = step.get('doc_status') or step.get('docStatus')
        errors = extract_errors(step)
        should_block = applyable is False or doc_status in ('stub_invalid', 'preview_only')
        if should_block:
            fallback: List[str] = []
            if not errors and applyable is False:
                fallback.append('not_applyable')
            if doc_status == 'stub_invalid':
                fallback.append('stub_invalid')
            if doc_status == 'preview_only':
                fallback.append('preview_only')
            blocked.append((idx, step, errors or fallback))
    if not blocked:
        return (jsonify({'ok': True, 'skipped': True, 'reason': 'no_blocked_steps'}), 200)
    auth_user = current_user
    client_id = server.get_client_identifier()
    slot_acquired = False
    custom_slot_acquired = False
    try:
        if server.is_shared_default_ai_quota(overrides):
            if not server.consume_default_ai_rate_limit(overrides, client_id=client_id, bucket_suffix='preview_fix'):
                return server.rate_limit_response()
        if server.is_shared_default_ai_quota(overrides):
            slot_acquired, active_info = server.acquire_ai_generation_slot(auth_user)
            if not slot_acquired:
                return (jsonify({'ok': False, 'error': 'ai_busy', 'message': server._default_ai_busy_message(active_info)}), 429)
        else:
            custom_slot_acquired, active_info = server.acquire_custom_ai_generation_slot(auth_user)
            if not custom_slot_acquired:
                limit = int((active_info or {}).get('limit') or server.AI_CUSTOM_MAX_IN_FLIGHT or 0)
                in_flight = int((active_info or {}).get('in_flight') or limit or 0)
                return (jsonify({'ok': False, 'error': 'ai_busy', 'message': f'Too many concurrent custom AI requests ({in_flight}/{limit}). Please wait for an existing request to finish.'}), 429)
        try:
            server.merge_settings(overrides)
        except ValueError as exc:
            return (jsonify({'ok': False, 'error': 'invalid_settings', 'message': str(exc)}), 400)
        support_token = data.get('supportToken')
        idx_entry_override = data.get('idxEntry')
        if idx_entry_override is None:
            idx_entry_override = data.get('idx_entry')
        if idx_entry_override is not None:
            error = server._validate_idx_entry_override(idx_entry_override)
            if error:
                return (jsonify({'ok': False, 'error': 'invalid_idx_entry', 'message': error}), 400)
        if isinstance(idx_entry_override, dict) and isinstance(idx_entry_override.get('map'), dict):
            payload = server.build_idx_entry_payload(idx_entry_override)
            used_tokens = server._collect_message_idx_tokens(display_steps)
            payload = server._subset_idx_entry_payload(payload, used_tokens) if used_tokens else payload
            idx_map = payload.get('map') or {}
            public_map: Dict[str, Any] = {}
            for idx_key, mid in idx_map.items():
                msg = server.MESSAGE_LOOKUP.get(mid)
                public_map[idx_key] = server._build_public_idx_entry(msg) if isinstance(msg, dict) else {'label': mid}
            idx_list = payload.get('list') or list(idx_map.keys())
            try:
                idx_list = sorted(idx_list, key=lambda token: int(token))
            except Exception:
                idx_list = list(idx_list)
            idx_entry = {'map': idx_map, 'list': idx_list, 'public_map': public_map, 'created': time.time()}
            token_candidate = str(support_token).strip() if isinstance(support_token, str) else ''
            if token_candidate and token_candidate in server.AI_IDX_CACHE:
                support_token = token_candidate
            else:
                support_token = uuid.uuid4().hex
            with server.AI_IDX_CACHE_LOCK:
                server.AI_IDX_CACHE[support_token] = idx_entry
            server.prune_idx_cache()
        else:
            support_token, idx_entry = server.get_idx_entry(support_token)

        def to_prompt_step(step: Dict[str, Any]) -> Dict[str, Any]:
            raw_step: Dict[str, Any] = {}
            idx_value = step.get('message_idx')
            if idx_value is None:
                idx_value = step.get('messageIdx')
            if idx_value is not None:
                token = str(idx_value).strip()
                if token:
                    raw_step['message_idx'] = token
            mk = step.get('message_key') or step.get('messageKey')
            if not raw_step.get('message_idx') and isinstance(mk, dict):
                raw_step['message_key'] = mk
            for key in ('src', 'dst', 'srcNode', 'dstNode', 'source_node', 'target_node', 'sourceNode', 'targetNode'):
                if key in step and step.get(key) is not None:
                    raw_step[key] = step.get(key)
            return raw_step
        raw_flow = [to_prompt_step(step) for step in display_steps]
        try:
            preview_context = json.dumps(raw_flow, ensure_ascii=False)
        except Exception:
            preview_context = str(raw_flow)

        def safe_text(value: Any) -> Optional[str]:
            if not isinstance(value, str):
                return None
            text = value.strip()
            return text or None
        case_context = safe_text(data.get('caseContext')) or safe_text(data.get('case_context'))
        blocked_indices_1based = [idx + 1 for idx, _, _ in blocked]
        control_payload = {'entry_point': 'ai_preview_fix', 'edit_target': 'ai_preview', 'focus_preview_id': preview_id, 'preview_action_hint': 'replace', 'user_change_hint': 'fix_blocked_steps', 'prior_step_count': len(display_steps), 'blocked_step_count': len(blocked), 'blocked_step_indices': blocked_indices_1based, 'auto_fix': auto_fix}
        context_blocks = {'control_json': json.dumps(control_payload, ensure_ascii=False, indent=2), 'session_summary': None, 'history_summary': None, 'focus_summary': None, 'focus_ie': None, 'case_context': case_context, 'preview_context': preview_context, 'protocol_rules': server.PROTOCOL_RULES_BLOCK, 'step_schema_hint': server.STEP_SCHEMA_HINT_BLOCK, 'attachment_case_draft': None}
        prompt_lines: List[str] = []
        prompt_lines.append('Fix the blocked steps in the current AI preview flow draft.')
        prompt_lines.append('Return valid JSON only, and include a complete full_flow_steps list (not a partial patch).')
        prompt_lines.append('Keep the overall procedure; do not drop steps unless absolutely necessary.')
        prompt_lines.append('Use message_idx from [[SUPPORTED_MESSAGES]] when possible; otherwise use a complete message_key. Mixed usage across steps is allowed.')
        prompt_lines.append('Also fix cross-step context issues (responses must not appear before their requests).')
        prompt_lines.append('')
        prompt_lines.append('Blocked steps (1-based index):')
        for idx, step, errors in blocked[:20]:
            proto = step.get('protocol') or 'Unknown'
            src = step.get('src') or '?'
            dst = step.get('dst') or '?'
            label = step.get('label') or step.get('id') or f'step_{idx + 1}'
            idx_token = step.get('message_idx') or step.get('messageIdx')
            idx_label = f' | message_idx={str(idx_token).strip()}' if idx_token else ''
            reason = f" | {', '.join(errors[:3])}" if errors else ''
            prompt_lines.append(f'{idx + 1}. {proto} {src} -> {dst} | {label}{idx_label}{reason}')
        if len(blocked) > 20:
            prompt_lines.append(f'... and {len(blocked) - 20} more blocked steps (trimmed).')
        user_message = '\n'.join(prompt_lines)
        intent_payload = {'user_goal': 'Repair blocked steps in the current AI preview draft without changing the overall procedure.', 'change_kind': 'refactor', 'must_preserve': ['procedure', 'ordering', 'coverage'], 'may_remove_steps': False, 'may_reorder_steps': False, 'target_scope': 'current_draft', 'need_clarification': False, 'clarifying_questions': [], 'confidence': 0.9}
        pipeline_payload = server.run_three_stage_pipeline(history=[{'role': 'user', 'content': user_message}], idx_entry=idx_entry, selection=None, context_blocks=context_blocks, overrides=overrides, intent_payload=intent_payload)
        if not pipeline_payload:
            return (jsonify({'ok': False, 'error': 'pipeline_failed', 'message': 'Failed to generate a repaired flow.'}), 502)
        pipeline_payload['supportToken'] = support_token
        pipeline_payload['request_id'] = uuid.uuid4().hex
        server.apply_control_guidance(pipeline_payload, control_payload)
        server.normalize_response_payload(pipeline_payload)
        server.normalize_steps_against_idx_entry(pipeline_payload, idx_entry)
        server.validate_and_harden_response(pipeline_payload)
        meta = pipeline_payload.get('meta') if isinstance(pipeline_payload.get('meta'), dict) else {}
        meta['preview_action'] = 'replace'
        meta['preview_fix'] = {'blocked_step_count': len(blocked), 'auto_fix': auto_fix}
        pipeline_payload['meta'] = meta
        return jsonify(pipeline_payload)
    finally:
        if slot_acquired:
            server.release_ai_generation_slot()
        if custom_slot_acquired:
            server.release_custom_ai_generation_slot()

@ai_chat_bp.route('/api/chat', methods=['POST'])
@token_required
def chat(current_user):
    import server
    resp = server.ensure_admin(current_user)
    if resp:
        return resp
    data = request.get_json(silent=True) or {}
    messages = data.get('messages')
    if not isinstance(messages, list) or not messages:
        return (jsonify({'error': 'messages_required', 'message': 'messages array is required'}), 400)
    payload = {'messages': messages, 'temperature': data.get('temperature', 0.2), 'top_p': data.get('top_p', 1.0), 'model': data.get('model')}
    if 'response_format' in data:
        payload['response_format'] = data['response_format']
    for key in ('presence_penalty', 'frequency_penalty', 'max_tokens'):
        if key in data:
            payload[key] = data[key]
    overrides = data.get('settings')
    stream_override = data.get('stream')
    if not server.consume_default_ai_rate_limit(overrides, client_id=server.get_client_identifier(), bucket_suffix='chat'):
        return server.rate_limit_response()
    auth_user = server.resolve_optional_user()
    slot_acquired = False
    custom_slot_acquired = False
    release_managed_by_stream = False
    try:
        if server.is_shared_default_ai_quota(overrides):
            slot_acquired, active_info = server.acquire_ai_generation_slot(auth_user)
            if not slot_acquired:
                return (jsonify({'ok': False, 'error': 'ai_busy', 'message': server._default_ai_busy_message(active_info)}), 429)
        else:
            custom_slot_acquired, active_info = server.acquire_custom_ai_generation_slot(auth_user)
            if not custom_slot_acquired:
                limit = int((active_info or {}).get('limit') or server.AI_CUSTOM_MAX_IN_FLIGHT or 0)
                in_flight = int((active_info or {}).get('in_flight') or limit or 0)
                return (jsonify({'ok': False, 'error': 'ai_busy', 'message': f'Too many concurrent custom AI requests ({in_flight}/{limit}). Please wait for an existing request to finish.'}), 429)
        llm_response = server.forward_to_llm(payload, overrides, stream_override, return_raw_stream=True)
        if isinstance(llm_response, requests.Response):
            release_managed_by_stream = True
            upstream = llm_response

            def generate():
                try:
                    for chunk in upstream.iter_content(chunk_size=1024):
                        if chunk:
                            yield chunk
                finally:
                    upstream.close()
                    if slot_acquired:
                        server.release_ai_generation_slot()
                    if custom_slot_acquired:
                        server.release_custom_ai_generation_slot()
            headers = {'Content-Type': upstream.headers.get('Content-Type', 'text/event-stream'), 'Cache-Control': 'no-cache', 'Connection': 'keep-alive'}
            return Response(stream_with_context(generate()), status=upstream.status_code, headers=headers)
        return llm_response
    finally:
        if not release_managed_by_stream:
            if slot_acquired:
                server.release_ai_generation_slot()
            if custom_slot_acquired:
                server.release_custom_ai_generation_slot()

@ai_chat_bp.route('/api/ai/support', methods=['GET'])
@token_required
def ai_support(current_user):
    import server
    count_only = request.args.get('countOnly') or request.args.get('count_only')
    if count_only and str(count_only).lower() not in ('0', 'false', 'no', ''):
        idx_counter = 0
        for msg in server.ai_engine.messages:
            if server.AI_SUPPORTED_LIMIT > 0 and idx_counter >= server.AI_SUPPORTED_LIMIT:
                break
            mid = str(msg.get('id') or '').strip()
            if not mid:
                continue
            idx_counter += 1
        return jsonify({'count': idx_counter})
    token_param = request.args.get('token')
    token_value = str(token_param).strip() if token_param else None
    token, entry = server.get_idx_entry(token_value)
    idx_payload = server.build_idx_entry_payload(entry)
    return jsonify({'token': token, 'count': len(idx_payload.get('list', [])), 'idxEntry': idx_payload})

@ai_chat_bp.route('/api/ai/default/status', methods=['GET'])
def ai_default_status():
    import server
    '\n    Lightweight status endpoint for "server default AI" (upstream pool + shared quota).\n\n    This is used by the UI header as a quick availability/busy indicator.\n    Note: this reflects the server\'s shared default generation slot (global), not a specific upstream host.\n    '
    with server.AI_GENERATION_MUTEX:
        active = dict(server._AI_GENERATION_ACTIVE) if isinstance(server._AI_GENERATION_ACTIVE, dict) else None
    in_flight = int(active.get('in_flight') or 0) if isinstance(active, dict) else 0
    busy = in_flight > 0
    started_at = float(active.get('started_at')) if busy and active and active.get('started_at') else None
    elapsed_secs = 0
    if started_at:
        try:
            elapsed_secs = max(0, int(time.time() - started_at))
        except Exception:
            elapsed_secs = 0
    server.ensure_ai_upstream_dynamic_loaded()
    try:
        with server.AI_UPSTREAM_LOCK:
            upstreams = list(getattr(server.AI_UPSTREAM_POOL, 'upstreams', None) or [])
            health = dict(getattr(server.AI_UPSTREAM_POOL, 'health', None) or {})
    except Exception:
        upstreams = []
        health = {}
    now = time.time()
    total = 0
    available = 0
    disabled = 0
    cooldown = 0
    min_retry_after_secs: Optional[int] = None
    for up in upstreams:
        if not up or not getattr(up, 'name', None):
            continue
        total += 1
        h = health.get(up.name)
        if not h:
            available += 1
            continue
        if bool(getattr(h, 'disabled', False)):
            disabled += 1
            continue
        until = float(getattr(h, 'cooldown_until_epoch', 0.0) or 0.0)
        if until > now:
            cooldown += 1
            retry_after = max(0, int(until - now))
            min_retry_after_secs = retry_after if min_retry_after_secs is None else min(min_retry_after_secs, retry_after)
            continue
        available += 1
    limit = server._effective_default_ai_concurrency_limit()
    return jsonify({'busy': busy, 'limit': int(limit), 'in_flight': int(in_flight), 'elapsed_secs': int(elapsed_secs), 'upstreams_total': int(total), 'upstreams_available': int(available), 'upstreams_disabled': int(disabled), 'upstreams_cooldown': int(cooldown), 'retry_after_secs': int(min_retry_after_secs) if min_retry_after_secs is not None else None})

@ai_chat_bp.route('/api/ai/models', methods=['GET'])
def ai_allowed_models():
    import server
    '\n    Expose the server-side model allowlist so clients can present valid options.\n    This endpoint returns no secrets; it reflects file-driven AI config (data/ai_upstreams.json + data/ai_model_map.json).\n    '
    server.ensure_ai_upstream_dynamic_loaded()
    defaults = server.get_effective_ai_defaults()
    canonical_models = list(server._get_effective_canonical_models())
    recommended_models = list(server._experience_first_canonical_models())
    default_model = defaults.get('model') or ''
    routing, overrides = server._read_ai_routing_from_file()
    fallbacks_raw = str(routing.get('model_fallbacks_raw') or '').strip() if overrides.get('model_fallbacks_raw') else ''
    return jsonify({'allowed_models': canonical_models, 'recommended_models': recommended_models, 'default_model': default_model, 'fallback_models': server.parse_model_fallbacks(fallbacks_raw), 'default_url': defaults.get('url') or '', 'default_mode': 'pool', 'upstreams': server.AI_UPSTREAM_POOL.list_public() if getattr(server.AI_UPSTREAM_POOL, 'upstreams', None) else []})

@ai_chat_bp.route('/api/ai/perf', methods=['GET'])
@token_required
def ai_perf(current_user):
    import server
    resp = server.ensure_admin(current_user)
    if resp:
        return resp
    server.ensure_ai_upstream_dynamic_loaded()
    limit = request.args.get('limit') or '200'
    errors_limit = request.args.get('errorsLimit') or request.args.get('errors_limit') or '200'
    try:
        limit_n = max(1, min(1000, int(limit)))
    except ValueError:
        limit_n = 200
    try:
        errors_n = max(1, min(1000, int(errors_limit)))
    except ValueError:
        errors_n = 200
    stats = AIUpstreamModelStat.query.order_by(AIUpstreamModelStat.updated_at.desc()).limit(limit_n).all()
    errors = AIUpstreamErrorEvent.query.order_by(AIUpstreamErrorEvent.created_at.desc()).limit(errors_n).all()
    catalogs = AIUpstreamModelCatalog.query.order_by(AIUpstreamModelCatalog.updated_at.desc()).limit(200).all()
    minutes = request.args.get('minutes') or request.args.get('rateMinutes') or '120'
    rate_limit = request.args.get('rateLimit') or request.args.get('rate_limit') or '2000'
    include_minute_stats = request.args.get('includeMinuteStats') or request.args.get('include_minute_stats') or '1'
    try:
        minutes_n = max(1, min(1440, int(minutes)))
    except ValueError:
        minutes_n = 120
    try:
        rate_limit_n = max(1, min(5000, int(rate_limit)))
    except ValueError:
        rate_limit_n = 2000
    try:
        include_minute_stats_v = str(include_minute_stats).strip().lower() not in ('0', 'false', 'no', 'off')
    except Exception:
        include_minute_stats_v = True
    now = server.utcnow()
    current_bucket = now.replace(second=0, microsecond=0)
    window_start = current_bucket - datetime.timedelta(minutes=minutes_n - 1)
    minute_stats: List[AIUpstreamMinuteStat] = []
    if include_minute_stats_v:
        minute_stats = AIUpstreamMinuteStat.query.filter(AIUpstreamMinuteStat.bucket_start >= window_start).order_by(AIUpstreamMinuteStat.bucket_start.desc()).limit(rate_limit_n).all()
    start_5m = current_bucket - datetime.timedelta(minutes=4)
    start_15m = current_bucket - datetime.timedelta(minutes=14)
    rates_rows = db.session.query(AIUpstreamMinuteStat.upstream_name.label('upstream_name'), func.max(AIUpstreamMinuteStat.upstream_host).label('upstream_host'), AIUpstreamMinuteStat.model.label('model'), AIUpstreamMinuteStat.mode.label('mode'), func.sum(case((AIUpstreamMinuteStat.bucket_start == current_bucket, AIUpstreamMinuteStat.total_calls), else_=0)).label('calls_1m'), func.sum(case((AIUpstreamMinuteStat.bucket_start == current_bucket, AIUpstreamMinuteStat.success_calls), else_=0)).label('success_1m'), func.sum(case((AIUpstreamMinuteStat.bucket_start == current_bucket, AIUpstreamMinuteStat.failure_calls), else_=0)).label('failure_1m'), func.sum(case((AIUpstreamMinuteStat.bucket_start == current_bucket, AIUpstreamMinuteStat.elapsed_sum_ms), else_=0)).label('elapsed_sum_1m'), func.sum(case((AIUpstreamMinuteStat.bucket_start == current_bucket, AIUpstreamMinuteStat.elapsed_count), else_=0)).label('elapsed_count_1m'), func.sum(case((AIUpstreamMinuteStat.bucket_start >= start_5m, AIUpstreamMinuteStat.total_calls), else_=0)).label('calls_5m'), func.sum(case((AIUpstreamMinuteStat.bucket_start >= start_5m, AIUpstreamMinuteStat.success_calls), else_=0)).label('success_5m'), func.sum(case((AIUpstreamMinuteStat.bucket_start >= start_5m, AIUpstreamMinuteStat.failure_calls), else_=0)).label('failure_5m'), func.sum(case((AIUpstreamMinuteStat.bucket_start >= start_5m, AIUpstreamMinuteStat.elapsed_sum_ms), else_=0)).label('elapsed_sum_5m'), func.sum(case((AIUpstreamMinuteStat.bucket_start >= start_5m, AIUpstreamMinuteStat.elapsed_count), else_=0)).label('elapsed_count_5m'), func.sum(case((AIUpstreamMinuteStat.bucket_start >= start_15m, AIUpstreamMinuteStat.total_calls), else_=0)).label('calls_15m'), func.sum(case((AIUpstreamMinuteStat.bucket_start >= start_15m, AIUpstreamMinuteStat.success_calls), else_=0)).label('success_15m'), func.sum(case((AIUpstreamMinuteStat.bucket_start >= start_15m, AIUpstreamMinuteStat.failure_calls), else_=0)).label('failure_15m'), func.sum(case((AIUpstreamMinuteStat.bucket_start >= start_15m, AIUpstreamMinuteStat.elapsed_sum_ms), else_=0)).label('elapsed_sum_15m'), func.sum(case((AIUpstreamMinuteStat.bucket_start >= start_15m, AIUpstreamMinuteStat.elapsed_count), else_=0)).label('elapsed_count_15m'), func.max(AIUpstreamMinuteStat.bucket_start).label('latest_bucket'), func.max(AIUpstreamMinuteStat.updated_at).label('updated_at')).filter(AIUpstreamMinuteStat.bucket_start >= start_15m).group_by(AIUpstreamMinuteStat.upstream_name, AIUpstreamMinuteStat.model, AIUpstreamMinuteStat.mode).order_by(func.sum(case((AIUpstreamMinuteStat.bucket_start >= start_5m, AIUpstreamMinuteStat.total_calls), else_=0)).desc()).limit(2000).all()

    def _parse_models(raw: str) -> List[str]:
        try:
            data = json.loads(raw)
        except Exception:
            return []
        if isinstance(data, list):
            out = []
            for item in data:
                if isinstance(item, str) and item.strip():
                    out.append(item.strip())
            return out
        return []
    return jsonify({'stats': [s.to_dict() for s in stats], 'recent_errors': [e.to_dict() for e in errors], 'minute_stats': [{'upstreamName': r.upstream_name, 'upstreamHost': r.upstream_host, 'model': r.model, 'mode': r.mode, 'bucketStart': r.bucket_start.isoformat() if r.bucket_start else None, 'totalCalls': r.total_calls, 'successCalls': r.success_calls, 'failureCalls': r.failure_calls, 'updatedAt': r.updated_at.isoformat() if r.updated_at else None} for r in minute_stats], 'rates': [{'elapsedSum1m': int(r.elapsed_sum_1m or 0), 'elapsedCount1m': int(r.elapsed_count_1m or 0), 'avgLatencyMs1m': float(r.elapsed_sum_1m or 0) / float(r.elapsed_count_1m or 0) if int(r.elapsed_count_1m or 0) > 0 else None, 'upstreamName': r.upstream_name, 'upstreamHost': r.upstream_host, 'model': r.model, 'mode': r.mode, 'calls1m': int(r.calls_1m or 0), 'success1m': int(r.success_1m or 0), 'failure1m': int(r.failure_1m or 0), 'elapsedSum5m': int(r.elapsed_sum_5m or 0), 'elapsedCount5m': int(r.elapsed_count_5m or 0), 'avgLatencyMs5m': float(r.elapsed_sum_5m or 0) / float(r.elapsed_count_5m or 0) if int(r.elapsed_count_5m or 0) > 0 else None, 'calls5m': int(r.calls_5m or 0), 'success5m': int(r.success_5m or 0), 'failure5m': int(r.failure_5m or 0), 'avgPerMin5m': float(r.calls_5m or 0) / 5.0, 'elapsedSum15m': int(r.elapsed_sum_15m or 0), 'elapsedCount15m': int(r.elapsed_count_15m or 0), 'avgLatencyMs15m': float(r.elapsed_sum_15m or 0) / float(r.elapsed_count_15m or 0) if int(r.elapsed_count_15m or 0) > 0 else None, 'calls15m': int(r.calls_15m or 0), 'success15m': int(r.success_15m or 0), 'failure15m': int(r.failure_15m or 0), 'avgPerMin15m': float(r.calls_15m or 0) / 15.0, 'latestBucket': r.latest_bucket.isoformat() if r.latest_bucket else None, 'updatedAt': r.updated_at.isoformat() if r.updated_at else None} for r in rates_rows], 'catalogs': [{'upstreamName': c.upstream_name, 'upstreamHost': c.upstream_host, 'mode': c.mode, 'models': _parse_models(c.models_json or '[]'), 'updatedAt': c.updated_at.isoformat() if c.updated_at else None} for c in catalogs]})

@ai_chat_bp.route('/api/ai/upstreams/preflight', methods=['POST'])
@token_required
def ai_upstreams_preflight(current_user):
    import server
    resp = server.ensure_admin(current_user)
    if resp:
        return resp
    payload = request.get_json(silent=True) or {}
    raw_models = payload.get('models')
    models = []
    if isinstance(raw_models, list):
        for item in raw_models:
            if isinstance(item, str) and item.strip():
                models.append(item.strip())
    result = server.run_ai_upstreams_preflight(models or None, source='manual')
    if result is None:
        return (jsonify({'message': 'Preflight already running'}), 409)
    return jsonify(result)

@ai_chat_bp.route('/api/messages/resolve', methods=['POST'])
def resolve_message_from_key():
    import server
    '\n    Normalize a message_key into a canonical message_id and indicate whether it already exists in the library.\n    '
    payload = request.get_json(silent=True) or {}
    raw_key = payload.get('message_key') or payload.get('messageKey')
    if not isinstance(raw_key, dict):
        return (jsonify({'ok': False, 'errors': ['message_key must be an object']}), 400)
    key = server.normalize_message_key_payload(raw_key, src_node=payload.get('srcNode') or raw_key.get('srcNode') or raw_key.get('from'), dst_node=payload.get('dstNode') or raw_key.get('dstNode') or raw_key.get('to'), src_alias=payload.get('src') or raw_key.get('src'), dst_alias=payload.get('dst') or raw_key.get('dst'))
    try:
        built = build_message_id_from_key(key)
    except Exception as exc:
        return (jsonify({'ok': False, 'errors': [str(exc)]}), 400)
    validation = built.get('validation') or {}
    mid = built.get('message_id')
    if not mid:
        return (jsonify({'ok': False, 'errors': validation.get('errors') or ['message_id_not_resolved']}), 400)
    existing = server.ai_engine.get_message(mid)
    exists_truth = False
    exists_pending = False
    if isinstance(existing, dict):
        src = str(existing.get('source') or '').strip().lower()
        status = _doc_status_lower(existing)
        exists_pending = src == 'custom' or status == 'stub'
        exists_truth = src in ('ai', 'core') and status != 'stub'
    response_body = {'ok': bool(validation.get('ok')), 'messageId': mid, 'isNew': not exists_truth, 'inTruth': exists_truth, 'inPending': exists_pending, 'validation': validation, 'message_key': key, 'errors': validation.get('errors') or []}
    status = 200 if validation.get('ok') else 400
    return (jsonify(response_body), status)

@ai_chat_bp.route('/api/messages/library', methods=['GET'])
def get_message_library():
    import server
    '\n    Message library endpoint.\n    Default: truth-only (core + ai truth). Use ?scope=all to include pending stubs/custom entries.\n    - scope=truth: core + ai entries, excluding stub status\n    - scope=all: core + custom + ai (combined)\n    - scope=pending: pending queue only (custom jsonl), normalized to doc.status=stub\n    '
    scope = str(request.args.get('scope') or 'truth').strip().lower()

    def is_truth_entry(msg: Any) -> bool:
        if not isinstance(msg, dict):
            return False
        src = str(msg.get('source') or '').strip().lower()
        if src not in ('core', 'ai'):
            return False
        return _doc_status_lower(msg) != 'stub'
    if scope == 'all':
        records: List[Any] = list(server.ai_engine.messages)
    elif scope == 'pending':
        try:
            pending_rows = _load_jsonl_rows(_ai_custom_storage_path())
        except ValueError:
            return _custom_message_storage_unavailable_response()
        normalized: List[Dict[str, Any]] = []
        for row in pending_rows:
            if not isinstance(row, dict):
                continue
            mid = str(row.get('id') or '').strip()
            if not mid:
                continue
            obj = dict(row)
            obj['source'] = 'custom'
            doc = obj.get('doc') if isinstance(obj.get('doc'), dict) else {}
            doc = dict(doc)
            doc.setdefault('status', 'stub')
            obj['doc'] = doc
            obj['doc_status'] = doc.get('status')
            normalized.append(obj)
        records = normalized
    else:
        records = [m for m in server.ai_engine.messages if is_truth_entry(m)]
    try:
        projection_context = _message_library_projection_context()
        projection_fingerprint = projection_context.fingerprint
        revision = _message_library_revision(scope, projection_fingerprint=projection_fingerprint)
    except ValueError:
        return _custom_message_storage_unavailable_response()
    except PublicTruthProjectionError:
        return _public_truth_projection_unavailable_response()
    etag = f'msglib-library-{scope}-{revision}'
    if _request_matches_message_library_etag(etag):
        resp = Response(status=304)
        resp.set_etag(etag, weak=True)
        return _set_message_library_response_headers(resp, revision=revision, projection_fingerprint=projection_fingerprint, cache_control='no-store')
    try:
        projected = _project_message_library_records(records, projection_context=projection_context)
    except ValueError:
        return _custom_message_storage_unavailable_response()
    except PublicTruthProjectionError:
        return _public_truth_projection_unavailable_response()
    resp = jsonify(projected)
    resp.set_etag(etag, weak=True)
    return _set_message_library_response_headers(resp, revision=revision, projection_fingerprint=projection_fingerprint, cache_control='no-store')

def _message_library_file_fingerprint(path: str) -> str:
    import server
    try:
        p = Path(path)
        stat = p.stat()
        return f'{p.resolve().as_posix()}:{int(stat.st_mtime_ns)}:{int(stat.st_size)}'
    except Exception:
        return str(path or '')

def _message_library_projection_context() -> Any:
    """Bind public reads to the exact deployed truth mirror bytes."""
    import server
    return get_public_truth_projection_context(truth_path=Path(server.DATA_PATH))

def _project_message_library_records(records: List[Any], *, projection_context: Any) -> List[Any]:
    """Copy and redact complete message records before they leave this blueprint."""
    with frozen_public_truth_projection_session(projection_context) as session:
        return [project_public_truth_record_in_session(record, session) for record in records]

def _public_truth_projection_unavailable_response():
    return (jsonify({'message': 'public_truth_projection_unavailable'}), 503)

def _custom_message_storage_unavailable_response():
    return (jsonify({'message': 'custom_message_storage_unavailable'}), 503)

def _set_message_library_response_headers(response: Response, *, revision: str, projection_fingerprint: str, cache_control: str) -> Response:
    response.headers['Cache-Control'] = cache_control
    response.headers['X-Message-Library-Revision'] = revision
    response.headers['X-Public-Truth-Projection-Fingerprint'] = projection_fingerprint
    return response

def _request_matches_message_library_etag(etag: str) -> bool:
    """Use HTTP's weak comparison semantics for weak library validators."""
    if_none_match = request.if_none_match
    return if_none_match is not None and if_none_match.contains_weak(etag)

def _message_library_revision(scope: str, *, projection_fingerprint: Optional[str]=None) -> str:
    import server
    '\n    Revision for caching message library payloads.\n\n    The public projection fingerprint is carried literally in the revision so\n    a quarantine/source change cannot reuse a response cached under an older\n    presentation policy.\n    '
    if projection_fingerprint is None:
        projection_fingerprint = _message_library_projection_context().fingerprint
    scope_value = str(scope or 'truth').strip().lower()
    parts: List[str] = []
    if scope_value == 'pending':
        parts.append(_message_library_file_fingerprint(str(_ai_custom_storage_path())))
    elif scope_value == 'all':
        parts.append(_message_library_file_fingerprint(server.DATA_PATH))
        parts.append(_message_library_file_fingerprint(str(_ai_custom_storage_path())))
        parts.append(_message_library_file_fingerprint(server.AI_DATA_PATH))
    else:
        parts.append(_message_library_file_fingerprint(server.DATA_PATH))
        parts.append(_message_library_file_fingerprint(server.AI_DATA_PATH))
    parts.append(f'public_truth_projection={projection_fingerprint}')
    seed = '|'.join(parts).encode('utf-8', errors='ignore')
    return f'{hashlib.sha256(seed).hexdigest()[:16]}--{projection_fingerprint}'

def _message_matches_query(msg: Dict[str, Any], q: str) -> bool:
    import server
    if not q:
        return True
    ql = str(q).strip().lower()
    if not ql:
        return True
    for key in ('id', 'protocol', 'message', 'name', 'from', 'to', 'family', 'release', 'interface', 'operation'):
        try:
            value = msg.get(key)
        except Exception:
            value = None
        if value is None:
            continue
        if ql in str(value).lower():
            return True
    return False

def _build_message_index_entry(msg: Dict[str, Any]) -> Dict[str, Any]:
    doc = msg.get('doc') if isinstance(msg.get('doc'), dict) else {}
    http = http_library_identity(msg, _ROOT) if msg.get('protocol') in ('HTTP/SBI', 'HTTP-SBI') else {}
    return {'id': msg.get('id'), 'family': msg.get('family'), 'protocol': msg.get('protocol'), 'message': msg.get('message') or msg.get('name'), 'type': msg.get('type'), 'from': msg.get('from') or msg.get('src'), 'to': msg.get('to') or msg.get('dst'), 'release': msg.get('release'), 'schema_version': msg.get('schema_version'), 'proto_tags': msg.get('proto_tags'), 'primary_ref': msg.get('primary_ref'), 'source': msg.get('source'), 'roleset': msg.get('roleset') or [], 'from_role': msg.get('from_role'), 'to_role': msg.get('to_role'), **({'http': http} if http else {}), 'doc': {'status': doc.get('status'), 'summary_en': doc.get('summary_en')}}

@ai_chat_bp.route('/api/messages/library/index', methods=['GET'])
def get_message_library_index():
    import server
    '\n    Lightweight message library index for UI browsing/searching.\n    Unlike /api/messages/library, this endpoint never returns ie_tree/ie_dict.\n    '
    scope = str(request.args.get('scope') or 'truth').strip().lower()
    q = str(request.args.get('q') or '').strip()
    try:
        projection_context = _message_library_projection_context()
        projection_fingerprint = projection_context.fingerprint
        revision = _message_library_revision(scope, projection_fingerprint=projection_fingerprint)
    except ValueError:
        return _custom_message_storage_unavailable_response()
    except PublicTruthProjectionError:
        return _public_truth_projection_unavailable_response()
    if scope == 'all':
        candidates: List[Dict[str, Any]] = [m for m in server.ai_engine.messages if isinstance(m, dict)]
    elif scope == 'pending':
        candidates = []
        try:
            rows = _load_jsonl_rows(_ai_custom_storage_path())
        except ValueError:
            return _custom_message_storage_unavailable_response()
        for row in rows:
            if not isinstance(row, dict):
                continue
            mid = str(row.get('id') or '').strip()
            if not mid:
                continue
            obj = dict(row)
            obj['source'] = 'custom'
            doc = obj.get('doc') if isinstance(obj.get('doc'), dict) else {}
            doc = dict(doc)
            doc.setdefault('status', 'stub')
            obj['doc'] = doc
            obj['doc_status'] = doc.get('status')
            candidates.append(obj)
    else:

        def is_truth_entry(msg: Any) -> bool:
            if not isinstance(msg, dict):
                return False
            src = str(msg.get('source') or '').strip().lower()
            if src not in ('core', 'ai'):
                return False
            return _doc_status_lower(msg) != 'stub'
        candidates = [m for m in server.ai_engine.messages if is_truth_entry(m)]
    if q:
        candidates = [m for m in candidates if _message_matches_query(m, q)]
    items = [_build_message_index_entry(m) for m in candidates]
    etag = f'msglib-index-v2-{scope}-{revision}-{description_representation_digest(items)}'
    if _request_matches_message_library_etag(etag):
        resp = Response(status=304)
        resp.set_etag(etag, weak=True)
        return _set_message_library_response_headers(resp, revision=revision, projection_fingerprint=projection_fingerprint, cache_control='private, max-age=0')
    resp = jsonify(items)
    resp.set_etag(etag, weak=True)
    return _set_message_library_response_headers(resp, revision=revision, projection_fingerprint=projection_fingerprint, cache_control='private, max-age=0')

@ai_chat_bp.route('/api/messages/library/detail', methods=['GET', 'POST'])
def get_message_library_detail():
    import server
    '\n    Full message detail payload (includes ie_tree/ie_dict). Use index endpoint for browsing.\n    '
    scope = str(request.args.get('scope') or 'truth').strip().lower()

    def allow_by_scope(msg: Dict[str, Any]) -> bool:
        if scope == 'all':
            return True
        if scope == 'pending':
            src = str(msg.get('source') or '').strip().lower()
            return src == 'custom' or _doc_status_lower(msg) == 'stub'
        src = str(msg.get('source') or '').strip().lower()
        if src not in ('core', 'ai'):
            return False
        return _doc_status_lower(msg) != 'stub'
    if request.method == 'GET':
        mid = str(request.args.get('id') or '').strip()
        if not mid:
            return (jsonify({'message': 'id is required'}), 400)
        msg = server.MESSAGE_LOOKUP.get(mid)
        if not isinstance(msg, dict) or not allow_by_scope(msg):
            return (jsonify({'message': 'not_found'}), 404)
        try:
            projection_context = _message_library_projection_context()
            projection_fingerprint = projection_context.fingerprint
            revision = _message_library_revision(scope, projection_fingerprint=projection_fingerprint)
        except ValueError:
            return _custom_message_storage_unavailable_response()
        except PublicTruthProjectionError:
            return _public_truth_projection_unavailable_response()
        try:
            projected = _project_message_library_records([msg], projection_context=projection_context)[0]
        except PublicTruthProjectionError:
            return _public_truth_projection_unavailable_response()
        projected = restore_sbi_descriptions(projected)
        etag = f'msglib-detail-{scope}-{revision}-{mid}-{description_representation_digest(projected)}'
        if _request_matches_message_library_etag(etag):
            resp = Response(status=304)
            resp.set_etag(etag, weak=True)
            return _set_message_library_response_headers(resp, revision=revision, projection_fingerprint=projection_fingerprint, cache_control='no-store')
        resp = jsonify(projected)
        resp.set_etag(etag, weak=True)
        return _set_message_library_response_headers(resp, revision=revision, projection_fingerprint=projection_fingerprint, cache_control='no-store')
    payload = request.get_json(silent=True) or {}
    raw_ids = payload.get('ids')
    if not isinstance(raw_ids, list):
        return (jsonify({'message': 'ids must be an array'}), 400)
    ids: List[str] = []
    for item in raw_ids:
        s = str(item or '').strip()
        if s and s not in ids:
            ids.append(s)
    items: List[Dict[str, Any]] = []
    missing: List[str] = []
    for mid in ids:
        msg = server.MESSAGE_LOOKUP.get(mid)
        if isinstance(msg, dict) and allow_by_scope(msg):
            items.append(msg)
        else:
            missing.append(mid)
    try:
        projection_context = _message_library_projection_context()
        projection_fingerprint = projection_context.fingerprint
        revision = _message_library_revision(scope, projection_fingerprint=projection_fingerprint)
        projected_items = _project_message_library_records(items, projection_context=projection_context)
    except ValueError:
        return _custom_message_storage_unavailable_response()
    except PublicTruthProjectionError:
        return _public_truth_projection_unavailable_response()
    projected_items = [restore_sbi_descriptions(item) for item in projected_items]
    batch_identity = hashlib.sha256('\x1f'.join(ids).encode('utf-8', errors='surrogatepass')).hexdigest()[:16]
    etag = f'msglib-detail-batch-{scope}-{revision}-{batch_identity}-{description_representation_digest(projected_items)}'
    resp = jsonify({'items': projected_items, 'missing': missing})
    resp.set_etag(etag, weak=True)
    return _set_message_library_response_headers(resp, revision=revision, projection_fingerprint=projection_fingerprint, cache_control='no-store')

@ai_chat_bp.route('/api/messages/pending', methods=['GET'])
@token_required
def get_pending_message_queue(current_user):
    import server
    '\n    Pending message queue (stub layer). Returned as array of dicts.\n    This is the only persisted stub layer; preview-only stubs are not stored.\n    '
    try:
        rows = _load_jsonl_rows(_ai_custom_storage_path())
    except ValueError:
        return _custom_message_storage_unavailable_response()
    normalized: List[Dict[str, Any]] = []
    for row in rows:
        if not isinstance(row, dict):
            continue
        mid = str(row.get('id') or '').strip()
        if not mid:
            continue
        obj = dict(row)
        obj['source'] = 'custom'
        doc = obj.get('doc') if isinstance(obj.get('doc'), dict) else {}
        doc = dict(doc)
        doc.setdefault('status', 'stub')
        obj['doc'] = doc
        obj['doc_status'] = doc.get('status')
        normalized.append(obj)
    try:
        projection_context = _message_library_projection_context()
        projection_fingerprint = projection_context.fingerprint
        revision = _message_library_revision('pending', projection_fingerprint=projection_fingerprint)
    except ValueError:
        return _custom_message_storage_unavailable_response()
    except PublicTruthProjectionError:
        return _public_truth_projection_unavailable_response()
    etag = f'msglib-pending-{revision}'
    if _request_matches_message_library_etag(etag):
        resp = Response(status=304)
        resp.set_etag(etag, weak=True)
        return _set_message_library_response_headers(resp, revision=revision, projection_fingerprint=projection_fingerprint, cache_control='no-store')
    try:
        projected = _project_message_library_records(normalized, projection_context=projection_context)
    except PublicTruthProjectionError:
        return _public_truth_projection_unavailable_response()
    resp = jsonify(projected)
    resp.set_etag(etag, weak=True)
    return _set_message_library_response_headers(resp, revision=revision, projection_fingerprint=projection_fingerprint, cache_control='no-store')

@ai_chat_bp.route('/api/messages/ai/register', methods=['POST'])
@token_required
def register_ai_messages(current_user):
    import server
    payload = request.get_json(silent=True) or {}
    msgs = payload.get('messages')
    if not isinstance(msgs, list):
        server.log_audit_event('messages_ai_register', current_user.email, current_user, status='error', message='invalid_messages')
        return (jsonify({'error': 'invalid_messages', 'message': 'messages must be an array'}), 400)
    created: List[str] = []
    skipped: List[str] = []
    errors: List[Dict[str, Any]] = []
    warnings: List[Dict[str, Any]] = []
    req_id = getattr(g, 'request_id', None) if has_request_context() else None
    source_label = payload.get('source') or 'ai'
    with server.AI_ENGINE_MUTEX:
        existing_ids = set(server.ai_engine._by_id.keys())
        try:
            storage_path = _ai_custom_storage_path()
            storage_path.parent.mkdir(parents=True, exist_ok=True)
            f = storage_path.open('a', encoding='utf-8')
        except Exception as exc:
            server.log_audit_event('messages_ai_register', current_user.email, current_user, status='error', message=f'storage_unavailable: {exc}')
            return (jsonify({'error': 'storage_unavailable', 'message': 'An internal error occurred'}), 500)
        with f:
            for entry in msgs:
                if not isinstance(entry, dict):
                    errors.append({'id': None, 'errors': ['entry must be object']})
                    continue
                raw_message_key = entry.get('message_key') or entry.get('messageKey')
                mid = str(entry.get('id') or '').strip()
                validation = None
                parts: Dict[str, Any] = {}
                built_payload: Dict[str, Any] = {}
                normalized_message_key: Optional[Dict[str, Any]] = None
                if isinstance(raw_message_key, dict):
                    try:
                        normalized_message_key = server.normalize_message_key_payload(raw_message_key, src_node=entry.get('srcNode') or raw_message_key.get('srcNode') or raw_message_key.get('from') or entry.get('from'), dst_node=entry.get('dstNode') or raw_message_key.get('dstNode') or raw_message_key.get('to') or entry.get('to'), src_alias=entry.get('src') or raw_message_key.get('src'), dst_alias=entry.get('dst') or raw_message_key.get('dst'))
                        built = build_message_id_from_key(normalized_message_key)
                        mid = built.get('message_id') or mid
                        validation = built.get('validation')
                        built_payload = built.get('payload') or {}
                        parts = validation.get('parts') or built.get('parts') or {}
                    except Exception as exc:
                        errors.append({'id': mid or None, 'errors': [f'message_key_invalid: {exc}']})
                        continue
                if not mid:
                    errors.append({'id': None, 'errors': ['id or message_key is required']})
                    continue
                validation = validation or validate_message_id(mid, entry)
                normalized_id = validation.get('normalized_id') or mid
                warn_list = validation.get('warnings') or []
                if warn_list:
                    warnings.append({'id': normalized_id, 'warnings': warn_list})
                parts = validation.get('parts') or parts or {}
                if not validation.get('ok'):
                    errors.append({'id': normalized_id, 'errors': validation.get('errors', [])})
                    continue
                if source_label not in ('ai', 'auto'):
                    strict_errors = []
                    proto = parts.get('protocol')
                    if proto == 'HTTP/SBI':
                        msg_seg = parts.get('message') or ''
                        if 'BAD' in msg_seg.upper():
                            strict_errors.append('HTTP/SBI message segment appears invalid')
                    if strict_errors:
                        errors.append({'id': normalized_id, 'errors': strict_errors})
                        continue
                if normalized_id in created:
                    errors.append({'id': normalized_id, 'errors': validation.get('errors', [])})
                    continue
                doc_status = 'stub'
                if normalized_id in existing_ids:
                    skipped.append(normalized_id)
                    continue
                summary = entry.get('summary') or entry.get('doc', {}).get('summary_en') or ''
                obj = {'schema_version': '2.0', 'id': normalized_id, 'family': (built_payload.get('family') if built_payload else None) or entry.get('family') or parts.get('family'), 'protocol': (built_payload.get('protocol') if built_payload else None) or entry.get('protocol') or parts.get('protocol'), 'message': (built_payload.get('message') if built_payload else None) or entry.get('message') or parts.get('message'), 'type': (built_payload.get('type') if built_payload else None) or entry.get('type') or 'Request', 'from': (built_payload.get('from') if built_payload else None) or entry.get('from') or entry.get('src') or parts.get('src') or 'Unknown', 'to': (built_payload.get('to') if built_payload else None) or entry.get('to') or entry.get('dst') or parts.get('dst') or 'Unknown', 'release': (built_payload.get('release') if built_payload else None) or entry.get('release') or parts.get('release') or 'Rel-AI', 'source': 'custom', 'message_key': normalized_message_key or raw_message_key, 'doc': {'summary_en': summary, 'status': doc_status, 'validation_errors': validation.get('errors') if not validation.get('ok') else []}, 'roleset': entry.get('roleset') or [], 'from_role': entry.get('from_role'), 'to_role': entry.get('to_role'), 'ie_tree': entry.get('ie_tree') or [], 'ie_dict': entry.get('ie_dict') or {}}
                try:
                    f.write(json.dumps(obj, ensure_ascii=False) + '\n')
                except Exception as exc:
                    errors.append({'id': normalized_id, 'errors': [f'write_failed: {exc}']})
                    continue
                created.append(normalized_id)
                existing_ids.add(normalized_id)
                server.ai_engine.messages.append(obj)
                server.ai_engine._by_id[normalized_id] = obj
                server.MESSAGE_LOOKUP[normalized_id] = obj
    server.append_ai_log({'stage': 'ai_register', 'request_id': req_id, 'source': source_label, 'count': len(msgs), 'created': created, 'errors': errors, 'warnings': warnings, 'skipped': skipped})
    status = 'success' if not errors else 'partial'
    summary = f'source={source_label} count={len(msgs)} created={len(created)} skipped={len(skipped)} errors={len(errors)}'
    server.log_audit_event('messages_ai_register', current_user.email, current_user, status=status, message=summary[:255])
    return jsonify({'created': created, 'skipped': skipped, 'errors': errors, 'warnings': warnings})

@ai_chat_bp.route('/api/messages/ai/update_key', methods=['POST'])
@token_required
def update_ai_message_key(current_user):
    import server
    if server.AI_LIBRARY_WRITE_REQUIRES_ADMIN:
        resp = server.ensure_admin(current_user)
        if resp:
            server.log_audit_event('messages_ai_update_key', current_user.email, current_user, status='error', message='forbidden')
            return resp

    def audit(status: str, message: str):
        server.log_audit_event('messages_ai_update_key', current_user.email, current_user, status=status, message=(message or '')[:255])
    payload = request.get_json(silent=True) or {}
    raw_id = str(payload.get('id') or payload.get('messageId') or payload.get('message_id') or '').strip()
    if not raw_id:
        audit('error', 'id_required')
        return (jsonify({'ok': False, 'error': 'id_required', 'message': 'id is required'}), 400)
    raw_key = payload.get('message_key') or payload.get('messageKey')
    if not isinstance(raw_key, dict):
        audit('error', f'message_key_required id={raw_id}')
        return (jsonify({'ok': False, 'error': 'message_key_required', 'message': 'message_key must be an object'}), 400)
    global ai_engine, MESSAGE_LOOKUP
    with server.AI_ENGINE_MUTEX:
        entry = server.ai_engine.get_message(raw_id)
        if entry is None:
            audit('error', f'not_found id={raw_id}')
            return (jsonify({'ok': False, 'error': 'not_found', 'message': 'message_id not found'}), 404)
        if (entry.get('source') or '').lower() == 'core':
            audit('error', f'forbidden_core id={raw_id}')
            return (jsonify({'ok': False, 'error': 'forbidden', 'message': 'core library messages are read-only'}), 403)
        canonical_old_id = str(entry.get('id') or raw_id).strip() or raw_id
        src_node = payload.get('srcNode') or payload.get('src_node') or raw_key.get('srcNode') or raw_key.get('from') or entry.get('from')
        dst_node = payload.get('dstNode') or payload.get('dst_node') or raw_key.get('dstNode') or raw_key.get('to') or entry.get('to')
        src_alias = payload.get('src') or raw_key.get('src')
        dst_alias = payload.get('dst') or raw_key.get('dst')
        try:
            normalized_key = server.normalize_message_key_payload(raw_key, src_node=src_node, dst_node=dst_node, src_alias=src_alias, dst_alias=dst_alias)
            built = build_message_id_from_key(normalized_key)
        except Exception as exc:
            audit('error', f'message_key_invalid id={canonical_old_id}: {exc}')
            return (jsonify({'ok': False, 'error': 'message_key_invalid', 'message': str(exc)}), 400)
        validation = built.get('validation') if isinstance(built.get('validation'), dict) else {}
        if not validation.get('ok'):
            audit('error', f'message_key_invalid id={canonical_old_id}')
            return (jsonify({'ok': False, 'error': 'message_key_invalid', 'message': 'message_key did not validate', 'validation': validation, 'errors': validation.get('errors') or [], 'messageId': built.get('message_id') or canonical_old_id, 'message_key': normalized_key}), 400)
        new_id = str(built.get('message_id') or '').strip() or canonical_old_id
        if new_id != canonical_old_id:
            collision = server.ai_engine._by_id.get(new_id)
            if collision is not None and collision is not entry:
                audit('error', f'id_conflict old={canonical_old_id} new={new_id}')
                return (jsonify({'ok': False, 'error': 'id_conflict', 'message': f'Another message already exists with id {new_id}', 'oldId': canonical_old_id, 'newId': new_id}), 409)
        updated: Dict[str, Any] = json.loads(json.dumps(entry))
        built_payload = built.get('payload') if isinstance(built.get('payload'), dict) else {}
        for key, value in built_payload.items():
            if value is None:
                continue
            updated[key] = value
        updated['message_key'] = normalized_key
        doc = updated.get('doc')
        if isinstance(doc, dict):
            doc['validation_errors'] = []
            updated['doc'] = doc
        if new_id != canonical_old_id:
            updated['id'] = new_id
        src_label = str(entry.get('source') or '').strip().lower()
        try:
            if src_label == 'custom':
                ok, msg = _rewrite_ai_custom_jsonl_record_atomic(record_id=canonical_old_id, updated=updated)
            else:
                ok, msg = _rewrite_jsonl_record_atomic(server.AI_DATA_PATH, record_id=canonical_old_id, updated=updated)
        except ValueError as exc:
            audit('error', f'custom_storage_unavailable id={canonical_old_id}: {exc}')
            return (jsonify({'ok': False, 'error': 'storage_unavailable', 'message': 'An internal error occurred'}), 500)
        if not ok:
            audit('error', f'write_failed id={canonical_old_id}: {msg}')
            return (jsonify({'ok': False, 'error': 'write_failed', 'message': msg}), 500)
        server.reload_ai_engine_locked()
    audit('success', f'old={canonical_old_id} new={new_id}')
    return jsonify({'ok': True, 'oldId': canonical_old_id, 'newId': new_id, 'messageId': new_id, 'message_key': normalized_key, 'validation': validation})

@ai_chat_bp.route('/api/messages/ai/aliases/remove', methods=['POST'])
@token_required
def remove_ai_message_alias(current_user):
    import server
    server.log_audit_event('messages_ai_alias_remove', current_user.email, current_user, status='error', message='aliases_disabled')
    return (jsonify({'ok': False, 'error': 'aliases_disabled', 'message': 'aliases are not supported'}), 410)
    if server.AI_LIBRARY_WRITE_REQUIRES_ADMIN:
        resp = server.ensure_admin(current_user)
        if resp:
            server.log_audit_event('messages_ai_alias_remove', current_user.email, current_user, status='error', message='forbidden')
            return resp
    payload = request.get_json(silent=True) or {}
    raw_id = str(payload.get('id') or payload.get('messageId') or payload.get('message_id') or '').strip()
    alias = str(payload.get('alias') or '').strip()
    if not raw_id or not alias:
        server.log_audit_event('messages_ai_alias_remove', current_user.email, current_user, status='error', message='id_and_alias_required')
        return (jsonify({'ok': False, 'error': 'invalid_request', 'message': 'id and alias are required'}), 400)
    global ai_engine, MESSAGE_LOOKUP
    canonical_id = raw_id
    removed = 0
    with server.AI_ENGINE_MUTEX:
        entry = server.ai_engine.get_message(raw_id)
        if entry is None:
            server.log_audit_event('messages_ai_alias_remove', current_user.email, current_user, status='error', message=f'not_found id={raw_id}')
            return (jsonify({'ok': False, 'error': 'not_found', 'message': 'message_id not found'}), 404)
        if (entry.get('source') or '').lower() == 'core':
            server.log_audit_event('messages_ai_alias_remove', current_user.email, current_user, status='error', message=f'forbidden_core id={raw_id}')
            return (jsonify({'ok': False, 'error': 'forbidden', 'message': 'core library messages are read-only'}), 403)
        canonical_id = str(entry.get('id') or raw_id).strip() or raw_id
        updated: Dict[str, Any] = json.loads(json.dumps(entry))
        aliases = updated.get('aliases')
        if not isinstance(aliases, list):
            aliases = []
        normalized = [str(item).strip() for item in aliases if str(item or '').strip()]
        next_aliases = [item for item in normalized if item != alias]
        removed = len(normalized) - len(next_aliases)
        updated['aliases'] = next_aliases
        os.makedirs(os.path.dirname(server.AI_DATA_PATH), exist_ok=True)
        try:
            with open(server.AI_DATA_PATH, 'r', encoding='utf-8-sig') as f:
                lines = f.readlines()
        except FileNotFoundError:
            lines = []
        except Exception as exc:
            server.log_audit_event('messages_ai_alias_remove', current_user.email, current_user, status='error', message=f'storage_unavailable id={canonical_id}')
            return (jsonify({'ok': False, 'error': 'storage_unavailable', 'message': 'An internal error occurred'}), 500)
        replaced = False
        rewritten: List[str] = []
        for line in lines:
            if not line.strip():
                rewritten.append(line)
                continue
            try:
                obj = json.loads(line)
            except Exception:
                rewritten.append(line)
                continue
            if isinstance(obj, dict) and str(obj.get('id') or '').strip() == canonical_id:
                rewritten.append(json.dumps(updated, ensure_ascii=False) + '\n')
                replaced = True
            else:
                rewritten.append(line if line.endswith('\n') else line + '\n')
        if not replaced:
            rewritten.append(json.dumps(updated, ensure_ascii=False) + '\n')
        tmp_path = server.AI_DATA_PATH + '.tmp'
        try:
            with open(tmp_path, 'w', encoding='utf-8') as f:
                f.writelines(rewritten)
            os.replace(tmp_path, server.AI_DATA_PATH)
        except Exception as exc:
            try:
                if os.path.exists(tmp_path):
                    os.remove(tmp_path)
            except Exception:
                pass
            server.log_audit_event('messages_ai_alias_remove', current_user.email, current_user, status='error', message=f'write_failed id={canonical_id}')
            return (jsonify({'ok': False, 'error': 'write_failed', 'message': 'An internal error occurred'}), 500)
        server.reload_ai_engine_locked()
    status = 'success' if removed else 'noop'
    server.log_audit_event('messages_ai_alias_remove', current_user.email, current_user, status=status, message=f'id={canonical_id} alias={alias} removed={removed}')
    return jsonify({'ok': True, 'messageId': canonical_id, 'alias': alias, 'removed': removed})
TRUTH_PROMOTION_GATE_SYSTEM_PROMPT = 'You are a strict telecom message library curator.\nTask: decide whether a stub message should be promoted to the authoritative truth library.\nYou will be given:\n- a candidate stub (message_id + message_key + short summary)\n- a list of nearest existing truth candidates from the library\n\nReturn ONLY a JSON object with:\n{\n  "decision": "new_message_ok" | "reuse_existing" | "uncertain_need_human",\n  "existing_id": "<message_id>",  // required iff decision==reuse_existing\n  "reason": "...",\n  "confidence": "high"|"medium"|"low"\n}\n\nRules:\n- reuse_existing ONLY when the stub is semantically the SAME message as an existing truth item.\n- If you are not sure, choose uncertain_need_human.\n- If decision==reuse_existing, existing_id MUST be one of the provided candidates.\n'

def _doc_status_lower(entry: Any) -> str:
    import server
    if not isinstance(entry, dict):
        return ''
    doc = entry.get('doc') if isinstance(entry.get('doc'), dict) else {}
    return str((doc or {}).get('status') or entry.get('doc_status') or '').strip().lower()

def _load_jsonl_rows(path: Path) -> List[Dict[str, Any]]:
    import server
    rows: List[Dict[str, Any]] = []
    try:
        if not path.exists():
            return rows
    except Exception:
        return rows
    try:
        for line in path.read_text(encoding='utf-8', errors='ignore').splitlines():
            if not line.strip():
                continue
            try:
                obj = json.loads(line)
            except Exception:
                continue
            if isinstance(obj, dict):
                rows.append(obj)
    except Exception:
        return rows
    return rows

def _find_jsonl_record_by_id(path: Path, record_id: str) -> Optional[Dict[str, Any]]:
    import server
    rid = str(record_id or '').strip()
    if not rid:
        return None
    try:
        if not path.exists():
            return None
    except Exception:
        return None
    try:
        for line in path.read_text(encoding='utf-8', errors='ignore').splitlines():
            if not line.strip():
                continue
            try:
                obj = json.loads(line)
            except Exception:
                continue
            if isinstance(obj, dict) and str(obj.get('id') or '').strip() == rid:
                return obj
    except Exception:
        return None
    return None

def _ai_custom_storage_path() -> Path:
    """Resolve the pending queue immediately before a sensitive operation."""
    import server
    return server.resolve_ai_custom_data_path(server.AI_CUSTOM_DATA_PATH)

def _rewrite_jsonl_record_atomic(path: Path | str, *, record_id: str, updated: Dict[str, Any]) -> Tuple[bool, str]:
    """Atomically replace one JSONL record while preserving unrelated rows."""
    target = Path(path)
    try:
        target.parent.mkdir(parents=True, exist_ok=True)
        try:
            lines = target.read_text(encoding='utf-8-sig').splitlines(keepends=True)
        except FileNotFoundError:
            lines = []
    except Exception as exc:
        return (False, f'storage_unavailable: {exc}')
    replaced = False
    rewritten: List[str] = []
    for line in lines:
        if not line.strip():
            rewritten.append(line)
            continue
        try:
            row = json.loads(line)
        except Exception:
            rewritten.append(line if line.endswith('\n') else f'{line}\n')
            continue
        if isinstance(row, dict) and str(row.get('id') or '').strip() == record_id:
            rewritten.append(json.dumps(updated, ensure_ascii=False) + '\n')
            replaced = True
        else:
            rewritten.append(line if line.endswith('\n') else f'{line}\n')
    if not replaced:
        rewritten.append(json.dumps(updated, ensure_ascii=False) + '\n')
    temporary = target.with_name(f'.{target.name}.{uuid.uuid4().hex}.tmp')
    try:
        temporary.write_text(''.join(rewritten), encoding='utf-8')
        os.replace(temporary, target)
    except Exception as exc:
        try:
            temporary.unlink(missing_ok=True)
        except OSError:
            pass
        return (False, f'write_failed: {exc}')
    return (True, 'ok')

def _append_jsonl_atomic(path: Path | str, record: Dict[str, Any]) -> Tuple[bool, str]:
    """Append a JSONL record for non-queue audit storage."""
    target = Path(path)
    try:
        target.parent.mkdir(parents=True, exist_ok=True)
        with target.open('a', encoding='utf-8') as handle:
            handle.write(json.dumps(record, ensure_ascii=False) + '\n')
    except Exception as exc:
        return (False, f'write_failed: {exc}')
    return (True, 'ok')

def _remove_jsonl_records_atomic(path: Path | str, *, record_id: str, doc_status: Optional[str]=None) -> Tuple[int, str]:
    """Atomically remove matching JSONL records by id and optional status."""
    target = Path(path)
    normalized_id = str(record_id or '').strip()
    if not normalized_id:
        return (0, 'id_required')
    try:
        lines = target.read_text(encoding='utf-8-sig').splitlines(keepends=True)
    except FileNotFoundError:
        return (0, 'not_found')
    except Exception as exc:
        return (0, f'storage_unavailable: {exc}')
    desired_status = str(doc_status).strip().lower() if doc_status is not None else None
    kept: List[str] = []
    removed = 0
    for line in lines:
        if not line.strip():
            kept.append(line)
            continue
        try:
            row = json.loads(line)
        except Exception:
            kept.append(line if line.endswith('\n') else f'{line}\n')
            continue
        if not isinstance(row, dict) or str(row.get('id') or '').strip() != normalized_id:
            kept.append(line if line.endswith('\n') else f'{line}\n')
            continue
        if desired_status is not None:
            doc = row.get('doc') if isinstance(row.get('doc'), dict) else {}
            actual_status = str(doc.get('status') or row.get('doc_status') or '').strip().lower()
            if actual_status != desired_status:
                kept.append(line if line.endswith('\n') else f'{line}\n')
                continue
        removed += 1
    if not removed:
        return (0, 'noop')
    temporary = target.with_name(f'.{target.name}.{uuid.uuid4().hex}.tmp')
    try:
        temporary.write_text(''.join(kept), encoding='utf-8')
        os.replace(temporary, target)
    except Exception as exc:
        try:
            temporary.unlink(missing_ok=True)
        except OSError:
            pass
        return (0, f'write_failed: {exc}')
    return (removed, 'ok')

def _rewrite_ai_custom_jsonl_record_atomic(*, record_id: str, updated: Dict[str, Any]) -> Tuple[bool, str]:
    """Rewrite a pending row only after revalidating the custom queue path."""
    return _rewrite_jsonl_record_atomic(_ai_custom_storage_path(), record_id=record_id, updated=updated)

def _append_ai_custom_jsonl_atomic(record: Dict[str, Any]) -> Tuple[bool, str]:
    """Append to the pending queue only through the server path policy."""
    return _append_jsonl_atomic(_ai_custom_storage_path(), record)

def _remove_ai_custom_jsonl_records_atomic(*, record_id: str, doc_status: Optional[str]=None) -> Tuple[int, str]:
    """Delete from the pending queue only through the server path policy."""
    return _remove_jsonl_records_atomic(_ai_custom_storage_path(), record_id=record_id, doc_status=doc_status)

def _truth_promotion_candidates_for_stub(stub: Dict[str, Any], *, top_k: int) -> List[Dict[str, Any]]:
    import server
    mk = stub.get('message_key') or stub.get('messageKey')
    mk = mk if isinstance(mk, dict) else {}
    proto = str(stub.get('protocol') or mk.get('protocol') or '').strip()
    src = str(stub.get('from') or mk.get('from') or mk.get('srcNode') or '').strip()
    dst = str(stub.get('to') or mk.get('to') or mk.get('dstNode') or '').strip()

    def _score(candidate: Dict[str, Any]) -> int:
        score = 0
        if str(candidate.get('protocol') or '').strip() == proto and proto:
            score += 6
        cand_src = str(candidate.get('from') or candidate.get('src') or '').strip()
        cand_dst = str(candidate.get('to') or candidate.get('dst') or '').strip()
        if src and dst and cand_src and cand_dst:
            if cand_src == src and cand_dst == dst:
                score += 4
            elif cand_src == dst and cand_dst == src:
                score += 2
        cand_mk = candidate.get('message_key') or candidate.get('messageKey')
        cand_mk = cand_mk if isinstance(cand_mk, dict) else {}
        if proto == 'HTTP/SBI':
            iface = str(mk.get('interface') or '').strip()
            op = str(mk.get('operation') or '').strip()
            if iface and str(cand_mk.get('interface') or candidate.get('interface') or '').strip() == iface:
                score += 4
            if op and str(cand_mk.get('operation') or candidate.get('operation') or '').strip() == op:
                score += 4
            http = mk.get('http') if isinstance(mk.get('http'), dict) else {}
            cand_http = cand_mk.get('http') if isinstance(cand_mk.get('http'), dict) else {}
            method = str(http.get('method') or '').strip().upper()
            status = str(http.get('status') or '').strip()
            if method and str(cand_http.get('method') or '').strip().upper() == method:
                score += 2
            if status and str(cand_http.get('status') or '').strip() == status:
                score += 2
        if proto == 'SIP':
            sip = mk.get('sip') if isinstance(mk.get('sip'), dict) else {}
            status = str(sip.get('status') or '').strip()
            cseq_method = str(sip.get('cseq_method') or sip.get('cseqMethod') or '').strip().upper()
            if status and cseq_method:
                msg = str(candidate.get('message') or '').strip().upper()
                if msg == f'{status}_{cseq_method}'.upper():
                    score += 10
                cand_sip = cand_mk.get('sip') if isinstance(cand_mk.get('sip'), dict) else {}
                if str(cand_sip.get('status') or '').strip() == status:
                    score += 3
                if str(cand_sip.get('cseq_method') or cand_sip.get('cseqMethod') or '').strip().upper() == cseq_method:
                    score += 3
        if proto == 'PFCP':
            pfcp_type = str(mk.get('pfcp_msg_type') or '').strip()
            cand_pfcp = str(cand_mk.get('pfcp_msg_type') or candidate.get('pfcp_msg_type') or '').strip()
            if pfcp_type and cand_pfcp and (pfcp_type == cand_pfcp):
                score += 8
        if proto in ('GTPV2-C', 'GTPV1-C', 'GTP'):
            gtp = mk.get('gtp') if isinstance(mk.get('gtp'), dict) else {}
            gtp_type = str(gtp.get('message_type') or mk.get('gtp_message_type') or '').strip()
            cand_gtp = cand_mk.get('gtp') if isinstance(cand_mk.get('gtp'), dict) else {}
            cand_gtp_type = str(cand_gtp.get('message_type') or '').strip()
            if gtp_type and cand_gtp_type and (gtp_type == cand_gtp_type):
                score += 8
        return score
    candidates: List[Tuple[int, Dict[str, Any]]] = []
    for msg in server.ai_engine.messages:
        if not isinstance(msg, dict):
            continue
        if _doc_status_lower(msg) == 'stub':
            continue
        src_label = str(msg.get('source') or '').lower()
        if src_label not in ('ai', 'core'):
            continue
        candidates.append((_score(msg), msg))
    candidates.sort(key=lambda pair: pair[0], reverse=True)
    return [msg for _, msg in candidates[:max(0, int(top_k or 0))]] if top_k else [msg for _, msg in candidates]

def _run_truth_promotion_pre_enrich_gate(stub: Dict[str, Any], *, top_k: int, overrides: Optional[dict]) -> Dict[str, Any]:
    import server
    candidates = _truth_promotion_candidates_for_stub(stub, top_k=top_k)
    candidate_ids = [str((c or {}).get('id') or '').strip() for c in candidates if isinstance(c, dict)]
    payload_stub = {'id': stub.get('id'), 'family': stub.get('family'), 'protocol': stub.get('protocol'), 'message': stub.get('message') or stub.get('name'), 'type': stub.get('type'), 'from': stub.get('from'), 'to': stub.get('to'), 'release': stub.get('release'), 'message_key': stub.get('message_key') or stub.get('messageKey'), 'summary': (stub.get('doc') or {}).get('summary_en') if isinstance(stub.get('doc'), dict) else None}
    payload_candidates = []
    for c in candidates:
        if not isinstance(c, dict):
            continue
        payload_candidates.append({'id': c.get('id'), 'protocol': c.get('protocol'), 'message': c.get('message') or c.get('name'), 'type': c.get('type'), 'from': c.get('from'), 'to': c.get('to'), 'release': c.get('release'), 'message_key': c.get('message_key') or c.get('messageKey'), 'summary': (c.get('doc') or {}).get('summary_en') if isinstance(c.get('doc'), dict) else None})
    user_prompt = f'Stub candidate:\n{json.dumps(payload_stub, ensure_ascii=False, indent=2)}\n\nNearest truth candidates:\n{json.dumps(payload_candidates, ensure_ascii=False, indent=2)}\n'
    messages = [{'role': 'system', 'content': server.TRUTH_PROMOTION_GATE_SYSTEM_PROMPT}, {'role': 'user', 'content': user_prompt}]
    gate_json = server.call_llm_json(messages, overrides)
    server.append_ai_log({'stage': 'truth_promotion_gate', 'messages': messages, 'response': gate_json, 'candidate_ids': candidate_ids})
    if not isinstance(gate_json, dict):
        return {'status': 'blocked_upstream', 'error': 'gate_no_response', 'decision': None, 'existing_id': '', 'confidence': 'low', 'reason': '', 'candidate_ids': candidate_ids}
    if 'error' in gate_json and 'decision' not in gate_json:
        return {'status': 'blocked_upstream', 'error': str(gate_json.get('error') or 'gate_error').strip(), 'message': str(gate_json.get('message') or '').strip(), 'decision': None, 'existing_id': '', 'confidence': 'low', 'reason': '', 'candidate_ids': candidate_ids}
    decision = str((gate_json or {}).get('decision') or '').strip()
    existing_id = str((gate_json or {}).get('existing_id') or '').strip()
    confidence = str((gate_json or {}).get('confidence') or '').strip().lower()
    reason = (gate_json or {}).get('reason')
    if confidence not in ('high', 'medium', 'low'):
        confidence = 'low'
    if decision not in ('new_message_ok', 'reuse_existing', 'uncertain_need_human'):
        return {'status': 'blocked_upstream', 'error': 'gate_invalid_decision', 'decision_raw': decision, 'existing_id': '', 'confidence': confidence, 'reason': str(reason or '').strip(), 'candidate_ids': candidate_ids}
    if decision == 'reuse_existing' and existing_id not in set(candidate_ids):
        return {'status': 'blocked_upstream', 'error': 'gate_invalid_existing_id', 'decision': decision, 'existing_id': existing_id, 'confidence': confidence, 'reason': str(reason or '').strip(), 'candidate_ids': candidate_ids}
    return {'status': 'ok', 'decision': decision, 'existing_id': existing_id, 'confidence': confidence, 'reason': str(reason or '').strip(), 'candidate_ids': candidate_ids}

@ai_chat_bp.route('/api/messages/ai/enrich', methods=['POST'])
@token_required
def enrich_ai_message(current_user):
    import server
    '\n    Placeholder endpoint to trigger enrichment of a stub message.\n    Real implementation can delegate to an external script/worker.\n    '
    if server.AI_LIBRARY_WRITE_REQUIRES_ADMIN:
        resp = server.ensure_admin(current_user)
        if resp:
            server.log_audit_event('messages_ai_enrich', current_user.email, current_user, status='error', message='forbidden')
            return resp
    payload = request.get_json(silent=True) or {}
    overrides: Dict[str, Any] = {}
    if isinstance(payload.get('overrides'), dict):
        overrides.update(payload.get('overrides') or {})
    if payload.get('upstream_name') and 'upstream_name' not in overrides:
        overrides['upstream_name'] = payload.get('upstream_name')
    if payload.get('model') and 'model' not in overrides:
        overrides['model'] = payload.get('model')
    mid = str(payload.get('id') or '').strip()
    if not mid:
        server.log_audit_event('messages_ai_enrich', current_user.email, current_user, status='error', message='id_required')
        return (jsonify({'error': 'id_required'}), 400)
    try:
        pending_path = _ai_custom_storage_path()
    except ValueError as exc:
        server.log_audit_event('messages_ai_enrich', current_user.email, current_user, status='error', message=f'custom_storage_unavailable: {exc}')
        return (jsonify({'error': 'storage_unavailable', 'message': 'An internal error occurred'}), 500)
    pending = _find_jsonl_record_by_id(pending_path, mid)
    if pending is None:
        server.log_audit_event('messages_ai_enrich', current_user.email, current_user, status='error', message=f'not_found_pending id={mid}')
        return (jsonify({'error': 'not_found', 'message': 'message_id not found in pending queue'}), 404)
    if (pending.get('source') or '').lower() == 'core':
        server.log_audit_event('messages_ai_enrich', current_user.email, current_user, status='error', message=f'unsupported_core id={mid}')
        return (jsonify({'error': 'unsupported', 'message': 'core messages cannot be enriched'}), 400)
    canonical_mid = str(pending.get('id') or mid).strip() or mid
    if isinstance(pending, dict) and 'aliases' in pending:
        pending = dict(pending)
        pending.pop('aliases', None)
    validation = validate_message_id(canonical_mid, pending)
    normalized_mid = str(validation.get('normalized_id') or canonical_mid).strip() if isinstance(validation, dict) else canonical_mid
    if normalized_mid and normalized_mid != canonical_mid:
        parts = validation.get('parts') if isinstance(validation, dict) else None
        updated = dict(pending)
        updated['id'] = normalized_mid
        updated.pop('aliases', None)
        if isinstance(parts, dict):
            if parts.get('family'):
                updated['family'] = parts.get('family')
            if parts.get('protocol'):
                updated['protocol'] = parts.get('protocol')
            if parts.get('message'):
                updated['message'] = parts.get('message')
            if parts.get('src'):
                updated['from'] = parts.get('src')
            if parts.get('dst'):
                updated['to'] = parts.get('dst')
            if parts.get('release'):
                updated['release'] = parts.get('release')
        with server.AI_ENGINE_MUTEX:
            try:
                rewritten, rewrite_message = _rewrite_ai_custom_jsonl_record_atomic(record_id=canonical_mid, updated=updated)
            except ValueError as exc:
                server.log_audit_event('messages_ai_enrich', current_user.email, current_user, status='error', message=f'custom_storage_unavailable: {exc}')
                return (jsonify({'error': 'storage_unavailable', 'message': 'An internal error occurred'}), 500)
            if not rewritten:
                server.log_audit_event('messages_ai_enrich', current_user.email, current_user, status='error', message=f'custom_storage_write_failed: {rewrite_message}')
                return (jsonify({'error': 'storage_unavailable', 'message': 'An internal error occurred'}), 500)
            server.reload_ai_engine_locked()
        pending = updated
        canonical_mid = normalized_mid
        validation = validate_message_id(canonical_mid, pending)
    if not validation.get('ok'):
        with server.AI_ENGINE_MUTEX:
            archive = {'ts': server.utcnow().isoformat() + 'Z', 'actor': getattr(current_user, 'email', None), 'action': 'truth_promotion_rejected', 'reason_code': 'invalid_identity', 'message_id': canonical_mid, 'validation': validation}
            _append_jsonl_atomic(server.AI_TRUTH_PROMOTION_ARCHIVE_PATH, archive)
            _remove_ai_custom_jsonl_records_atomic(record_id=canonical_mid)
            server.reload_ai_engine_locked()
        server.log_audit_event('messages_ai_enrich', current_user.email, current_user, status='error', message=f'invalid_identity id={canonical_mid}')
        return (jsonify({'error': 'invalid_identity', 'messageId': canonical_mid, 'validation': validation}), 400)
    script_path = server._get_app_setting_str('TRUTH_ENRICH_WRAPPER', '') or os.path.join(os.path.dirname(__file__), 'enrich_stub.py')
    if not os.path.exists(script_path):
        server.log_audit_event('messages_ai_enrich', current_user.email, current_user, status='error', message=f'enrich_unavailable id={canonical_mid}')
        return (jsonify({'error': 'enrich_unavailable', 'message': f'{script_path} missing'}), 500)
    logs_dir = os.path.join(os.path.dirname(__file__), 'logs')
    os.makedirs(logs_dir, exist_ok=True)
    safe_mid = re.sub('[^A-Za-z0-9_.@-]+', '_', canonical_mid.replace('/', '_'))
    log_path = os.path.join(logs_dir, f'enrich_{safe_mid}.log')
    slot_acquired, active_info = server.acquire_ai_generation_slot(current_user)
    if not slot_acquired:
        server.log_audit_event('messages_ai_enrich', current_user.email, current_user, status='error', message='ai_busy')
        return (jsonify({'ok': False, 'error': 'ai_busy', 'message': server._default_ai_busy_message(active_info)}), 429)
    try:
        if bool(server.AI_TRUTH_PROMOTION_PRE_ENRICH_GATE_ENABLED):
            gate_meta = _run_truth_promotion_pre_enrich_gate(dict(pending), top_k=int(server.AI_TRUTH_PROMOTION_PRE_ENRICH_GATE_TOP_K or 0) or 20, overrides=overrides or None)
            if isinstance(gate_meta, dict) and gate_meta.get('status') == 'blocked_upstream':
                with server.AI_ENGINE_MUTEX:
                    archive = {'ts': server.utcnow().isoformat() + 'Z', 'actor': getattr(current_user, 'email', None), 'action': 'truth_promotion_gate_failed', 'reason_code': 'gate_failed', 'message_id': canonical_mid, 'gate': gate_meta}
                    _append_jsonl_atomic(server.AI_TRUTH_PROMOTION_ARCHIVE_PATH, archive)
                    server.reload_ai_engine_locked()
                server.log_audit_event('messages_ai_enrich', current_user.email, current_user, status='error', message=f'pre_gate_blocked id={canonical_mid}')
                return (jsonify({'ok': False, 'error': 'pre_gate_blocked', 'messageId': canonical_mid, 'gate': gate_meta, 'retry': True}), 503)
            decision = gate_meta.get('decision')
            if decision in ('reuse_existing', 'uncertain_need_human'):
                with server.AI_ENGINE_MUTEX:
                    archive = {'ts': server.utcnow().isoformat() + 'Z', 'actor': getattr(current_user, 'email', None), 'action': 'truth_promotion_rejected', 'reason_code': 'semantic_duplicate' if decision == 'reuse_existing' else 'uncertain', 'message_id': canonical_mid, 'gate': gate_meta}
                    _append_jsonl_atomic(server.AI_TRUTH_PROMOTION_ARCHIVE_PATH, archive)
                    _remove_ai_custom_jsonl_records_atomic(record_id=canonical_mid)
                    server.reload_ai_engine_locked()
                server.log_audit_event('messages_ai_enrich', current_user.email, current_user, status='error', message=f'pre_gate_reject id={canonical_mid} decision={decision}')
                if decision == 'reuse_existing':
                    return (jsonify({'ok': False, 'error': 'semantic_duplicate', 'messageId': canonical_mid, 'existingId': gate_meta.get('existing_id'), 'gate': gate_meta}), 409)
                return (jsonify({'ok': False, 'error': 'truth_promotion_uncertain', 'messageId': canonical_mid, 'gate': gate_meta}), 422)
        with server.AI_ENGINE_MUTEX:
            with tempfile.TemporaryDirectory() as tmpdir:
                ai_upstreams_file = str(server._ai_upstreams_file_path().resolve())
                ai_model_map_file = str(server._ai_model_map_file_path().resolve())
                forced_upstream_name = server._normalize_upstream_name(overrides.get('upstream_name')) if overrides else None
                attempts: List[Optional[AIUpstream]] = []
                if forced_upstream_name:
                    server.ensure_ai_upstream_dynamic_loaded()
                    try:
                        with server.AI_UPSTREAM_LOCK:
                            forced = next((u for u in getattr(server.AI_UPSTREAM_POOL, 'upstreams', None) or [] if u and getattr(u, 'name', None) and (str(u.name).strip().lower() == forced_upstream_name.lower())), None)
                        attempts = [forced] if forced else [None]
                    except Exception:
                        attempts = [None]
                else:
                    try:
                        _ = server.select_default_ai_upstream(None, advance_cursor=False)
                        cached = getattr(g, 'ai_default_upstream_attempts', None) if has_request_context() else None
                        if isinstance(cached, list) and cached and all((isinstance(u, AIUpstream) for u in cached)):
                            attempts = list(cached)
                    except Exception:
                        attempts = []
                    if not attempts:
                        try:
                            chosen = server.select_default_ai_upstream(None)
                        except Exception:
                            chosen = None
                        attempts = [chosen] if chosen else [None]
                base_cmd = [sys.executable, script_path, '--id', canonical_mid, '--pending-path', str(_ai_custom_storage_path()), '--truth-path', server.AI_DATA_PATH, '--out-dir', os.path.join(os.path.dirname(script_path), '..', '5gc_truth_pipeline', '_out', 'AI_ENRICH')]
                if int(server.AI_TRUTH_PROMOTION_ENRICH_TIMEOUT_SECS or 0) > 0:
                    base_cmd.extend(['--pipeline-timeout-secs', str(int(server.AI_TRUTH_PROMOTION_ENRICH_TIMEOUT_SECS))])
                if ai_upstreams_file:
                    base_cmd.extend(['--ai-upstreams-file', str(ai_upstreams_file)])
                if ai_model_map_file:
                    base_cmd.extend(['--ai-model-map-file', str(ai_model_map_file)])
                logs: List[str] = []
                proc: Optional[subprocess.CompletedProcess[str]] = None
                max_upstream_attempts = 3
                explicit_model_override = str(overrides.get('model') or '').strip() if overrides else ''
                for idx, upstream in enumerate(attempts[:max_upstream_attempts], start=1):
                    ai_upstream_name = str(upstream.name) if upstream and getattr(upstream, 'name', None) else ''
                    ai_model = ''
                    ai_model_fallbacks = ''
                    if explicit_model_override:
                        ai_model = explicit_model_override
                        ai_model_fallbacks = str(overrides.get('model_fallbacks') or overrides.get('modelFallbacks') or '').strip()
                    elif upstream and getattr(upstream, 'name', None):
                        try:
                            candidates = server.build_model_candidates_for_upstream('', explicit_model=False, upstream=upstream, base_url=str(getattr(upstream, 'url', '') or ''), api_key=str(getattr(upstream, 'key', '') or ''), mode=str(getattr(upstream, 'mode', '') or 'auto'), include_global_priority=True)
                            if candidates:
                                ai_model = str(candidates[0] or '').strip()
                                ai_model_fallbacks = ','.join((str(m).strip() for m in candidates[1:3] if str(m).strip()))
                        except Exception:
                            ai_model = ''
                            ai_model_fallbacks = ''
                    cmd = list(base_cmd)
                    if ai_upstream_name:
                        cmd.extend(['--ai-upstream-name', ai_upstream_name])
                    if ai_model:
                        cmd.extend(['--ai-model', ai_model])
                    if ai_model_fallbacks:
                        cmd.extend(['--ai-model-fallbacks', ai_model_fallbacks])
                    logs.append(f"\n=== attempt {idx}/{max_upstream_attempts} upstream={ai_upstream_name or 'auto'} model={ai_model or 'auto'} ===\n")
                    outer_timeout: Optional[int] = None
                    if int(server.AI_TRUTH_PROMOTION_ENRICH_TIMEOUT_SECS or 0) > 0:
                        outer_timeout = int(server.AI_TRUTH_PROMOTION_ENRICH_TIMEOUT_SECS) + 30
                    try:
                        proc = subprocess.run(cmd, capture_output=True, text=True, cwd=tmpdir, timeout=outer_timeout)
                        logs.append(proc.stdout or '')
                        logs.append(proc.stderr or '')
                        if proc.returncode == 0:
                            break
                    except subprocess.TimeoutExpired as exc:
                        logs.append(exc.stdout or '' if isinstance(exc.stdout, str) else '')
                        logs.append(exc.stderr or '' if isinstance(exc.stderr, str) else '')
                        logs.append(f'\n[timeout] enrich worker exceeded {outer_timeout}s\n')
                        proc = None
                        continue
            try:
                with open(log_path, 'w', encoding='utf-8') as lf:
                    lf.write(''.join(logs))
            except OSError:
                pass
            if not proc:
                archive = {'ts': server.utcnow().isoformat() + 'Z', 'actor': getattr(current_user, 'email', None), 'action': 'truth_promotion_enrich_failed', 'reason_code': 'enrich_timeout', 'message_id': canonical_mid, 'log': log_path}
                _append_jsonl_atomic(server.AI_TRUTH_PROMOTION_ARCHIVE_PATH, archive)
                server.reload_ai_engine_locked()
                server.log_audit_event('messages_ai_enrich', current_user.email, current_user, status='error', message=f'enrich_timeout id={canonical_mid}')
                return (jsonify({'error': 'enrich_timeout', 'messageId': canonical_mid, 'log': log_path, 'retry': True}), 504)
            if proc.returncode != 0:
                combined = ''
                combined = ((proc.stderr or '') + '\n' + (proc.stdout or '')).strip()
                if len(combined) > 6000:
                    combined = combined[:6000] + '\n...(truncated)'
                if int(getattr(proc, 'returncode', -1) or -1) == 3 or 'identity_changed:' in combined:
                    archive = {'ts': server.utcnow().isoformat() + 'Z', 'actor': getattr(current_user, 'email', None), 'action': 'truth_promotion_rejected', 'reason_code': 'identity_changed', 'message_id': canonical_mid, 'details': combined, 'pending': {'id': pending.get('id'), 'family': pending.get('family'), 'protocol': pending.get('protocol'), 'message': pending.get('message'), 'type': pending.get('type'), 'from': pending.get('from'), 'to': pending.get('to'), 'release': pending.get('release'), 'interface': pending.get('interface'), 'operation': pending.get('operation'), 'pfcp_msg_type': pending.get('pfcp_msg_type'), 'gtp': pending.get('gtp') if isinstance(pending.get('gtp'), dict) else None, 'http': pending.get('http') if isinstance(pending.get('http'), dict) else None}, 'log': log_path, 'returncode': int(getattr(proc, 'returncode', -1) or -1)}
                    _append_jsonl_atomic(server.AI_TRUTH_PROMOTION_ARCHIVE_PATH, archive)
                    _remove_ai_custom_jsonl_records_atomic(record_id=canonical_mid)
                    server.reload_ai_engine_locked()
                    server.log_audit_event('messages_ai_enrich', current_user.email, current_user, status='error', message=f'identity_changed id={canonical_mid}')
                    return (jsonify({'error': 'identity_changed', 'messageId': canonical_mid, 'message': combined or 'identity_changed', 'log': log_path}), 422)
                archive = {'ts': server.utcnow().isoformat() + 'Z', 'actor': getattr(current_user, 'email', None), 'action': 'truth_promotion_enrich_failed', 'reason_code': 'enrich_failed', 'message_id': canonical_mid, 'log': log_path, 'returncode': int(getattr(proc, 'returncode', -1) or -1)}
                _append_jsonl_atomic(server.AI_TRUTH_PROMOTION_ARCHIVE_PATH, archive)
                server.reload_ai_engine_locked()
                server.log_audit_event('messages_ai_enrich', current_user.email, current_user, status='error', message=f'enrich_failed id={canonical_mid}')
                return (jsonify({'error': 'enrich_failed', 'message': combined or 'enrich_failed', 'log': log_path}), 500)
            _remove_ai_custom_jsonl_records_atomic(record_id=canonical_mid)
            server.reload_ai_engine_locked()
        server.log_audit_event('messages_ai_enrich', current_user.email, current_user, status='success', message=f'id={canonical_mid}')
        return jsonify({'status': 'ok', 'id': mid, 'message': 'enriched', 'log': log_path})
    finally:
        server.release_ai_generation_slot()

def _captured_ie_truth_store_path() -> Path:
    import server
    configured = os.environ.get('CALLFLOW_CAPTURED_IE_TRUTH_PATH')
    if configured:
        return Path(configured).expanduser()
    return Path(server.SERVER_ROOT) / 'runtime_data' / 'captured_ie_truth.jsonl'

def _captured_ie_truth_cache_key(payload: Any) -> Optional[str]:
    if not isinstance(payload, dict):
        return None
    target_path = payload.get('target_path')
    captured_ie = payload.get('captured_ie')
    if not isinstance(target_path, list) or not target_path or any((not isinstance(part, str) or not part.strip() for part in target_path)) or (not isinstance(captured_ie, dict)):
        return None

    def shape(node: Any, depth: int=0, count: Optional[List[int]]=None) -> Any:
        if count is None:
            count = [0]
        count[0] += 1
        if count[0] > 1600 or depth > 32 or (not isinstance(node, dict)):
            return None
        label = str(node.get('label') or '').strip()
        label = re.sub('^\\s*item\\s+\\d+\\s*:\\s*', '', label, flags=re.IGNORECASE)
        result: Dict[str, Any] = {'label': label, 'type': node.get('type')}
        if isinstance(node.get('arrayIndex'), int) and (not isinstance(node.get('arrayIndex'), bool)):
            result['arrayIndex'] = node['arrayIndex']
        if node.get('type') == 'leaf':
            result['valueType'] = node.get('valueType')
        elif node.get('type') == 'container':
            children = node.get('children')
            if not isinstance(children, list):
                return None
            result['children'] = [shape(child, depth + 1, count) for child in children]
        return result
    primary_ref = payload.get('primary_ref')
    if not isinstance(primary_ref, dict):
        primary_ref = {}
    semantic_path = [re.sub('^\\s*item\\s+\\d+\\s*:\\s*', '', part.strip(), flags=re.IGNORECASE) for part in target_path]
    identity = {'truth_generator_revision': 12, 'message_id': str(payload.get('message_id') or '').strip(), 'protocol': str(payload.get('protocol') or '').strip(), 'message_name': str(payload.get('message_name') or '').strip(), 'source': str(payload.get('source') or '').strip(), 'target': str(payload.get('target') or '').strip(), 'target_path': semantic_path, 'primary_ref': {key: str(primary_ref.get(key) or '').strip() for key in ('ts', 'section', 'version', 'document_version', 'version_kind', 'release', 'source_release', 'source_file', 'source_sha256')}, 'ie_shape': shape(captured_ie)}
    encoded = json.dumps(identity, ensure_ascii=False, sort_keys=True, separators=(',', ':'))
    return hashlib.sha256(encoded.encode('utf-8')).hexdigest()

def _load_captured_ie_truth(path: Path, key: str, target_path_ids: List[str], captured_ie=None, prepared_only=False) -> Optional[Dict[str, Any]]:
    try:
        lines = path.read_text(encoding='utf-8-sig').splitlines()
    except FileNotFoundError:
        return None
    except OSError:
        return None
    for line in reversed(lines):
        try:
            record = json.loads(line)
        except (TypeError, json.JSONDecodeError):
            continue
        if not isinstance(record, dict) or record.get('key') != key:
            continue
        truth = _captured_ie_truth_from_record(record, target_path_ids, captured_ie, prepared_only=prepared_only)
        if truth is not None:
            return truth
    return None

def _captured_ie_truth_field_evidence(raw):
    if not isinstance(raw, dict):
        return None
    status = raw.get('status') if raw.get('status') in ('available', 'unavailable') else 'unavailable'
    scope = raw.get('scope') if raw.get('scope') in ('ie_definition', 'message_definition', 'unavailable') else 'unavailable'
    return {'status': status, 'reference': raw.get('reference', '') if status == 'available' and isinstance(raw.get('reference'), str) else '', 'scope': scope, 'sourceHasSemanticText': raw.get('sourceHasSemanticText') is True or raw.get('semanticSupport') is True, 'documentVersion': raw.get('documentVersion') if isinstance(raw.get('documentVersion'), str) else None, 'semanticReviewStatus': raw.get('semanticReviewStatus') if raw.get('semanticReviewStatus') in ('reviewed', 'not_reviewed') else None, 'sourceFile': raw.get('sourceFile') if isinstance(raw.get('sourceFile'), str) else None, 'sourceSha256': raw.get('sourceSha256') if isinstance(raw.get('sourceSha256'), str) else None}

def _prepared_captured_ie_truth_complete(record, target_path_ids, captured_ie):
    """Check explicit v2 field binding, never infer identity from field order.

    Structural coverage is not semantic/content approval.
    """
    truth = record.get('truth')
    if not isinstance(truth, dict) or truth.get('status') != 'truth' or type(truth.get('bindingVersion')) is not int or (truth['bindingVersion'] != 2) or (not isinstance(truth.get('fields'), list)) or (not target_path_ids) or any((not isinstance(part, str) or not part for part in target_path_ids)) or (not isinstance(captured_ie, dict)) or (captured_ie.get('id') != target_path_ids[-1]):
        return False
    expected = set()

    def visit(node, relative_ids, depth):
        key = tuple(relative_ids)
        if not isinstance(node, dict) or not isinstance(node.get('id'), str) or (not node['id']) or (key in expected) or (len(expected) >= 1600) or (depth > 32):
            return False
        expected.add(key)
        if node.get('type') == 'leaf':
            return True
        children = node.get('children')
        return node.get('type') == 'container' and isinstance(children, list) and all((isinstance(child, dict) and isinstance(child.get('id'), str) and visit(child, [*relative_ids, child['id']], depth + 1) for child in children))
    if not visit(captured_ie, [], 0) or len(truth['fields']) != len(expected):
        return False
    seen = set()
    for field in truth['fields']:
        if not isinstance(field, dict) or 'relativeChildIndexes' in field or (not isinstance(field.get('relativeNodeIds'), list)) or any((not isinstance(part, str) or not part for part in field['relativeNodeIds'])) or (not isinstance(field.get('description'), str)) or (not field['description'].strip()):
            return False
        key = tuple(field['relativeNodeIds'])
        if key not in expected or key in seen:
            return False
        seen.add(key)
    return True

def _captured_ie_truth_from_record(record, target_path_ids, captured_ie=None, prepared_only=False):
    if prepared_only and (not _prepared_captured_ie_truth_complete(record, target_path_ids, captured_ie)):
        return None
    stored_truth = record.get('truth')
    if not isinstance(stored_truth, dict) or not isinstance(stored_truth.get('fields'), list):
        return None
    fields = []
    for field in stored_truth['fields']:
        if not isinstance(field, dict) or not isinstance(field.get('relativeNodeIds'), list):
            continue
        relative_ids = field['relativeNodeIds']
        if isinstance(field.get('relativeChildIndexes'), list):
            node = captured_ie
            relative_ids = []
            for index in field['relativeChildIndexes']:
                children = node.get('children', []) if isinstance(node, dict) else []
                if not isinstance(index, int) or index < 0 or index >= len(children):
                    return None
                node = children[index]
                relative_ids.append(node['id'])
        restored = {'nodeIds': [*target_path_ids, *relative_ids], 'description': field.get('description', ''), 'basis': field.get('basis') if field.get('basis') in {'normative_source', 'protocol_knowledge', 'structural_position', 'unknown'} else 'unknown', 'confidence': field.get('confidence', 'low')}
        evidence = _captured_ie_truth_field_evidence(field.get('evidence'))
        if evidence:
            restored['evidence'] = evidence
            direct_review = evidence.get('status') == 'available' and evidence.get('semanticReviewStatus') == 'reviewed' and (evidence.get('sourceHasSemanticText') is True) and (evidence.get('scope') == 'ie_definition') and bool(evidence.get('reference')) and bool(evidence.get('sourceFile')) and bool(re.fullmatch('[a-fA-F0-9]{64}', str(evidence.get('sourceSha256') or '')))
            if restored['basis'] == 'normative_source' and (not direct_review):
                restored['basis'] = 'protocol_knowledge'
                restored['confidence'] = 'low'
        fields.append(restored)
    return {**stored_truth, 'fields': fields}

@ai_chat_bp.route('/api/messages/ai/ie-truth/batch', methods=['POST'])
def load_ai_ie_truth_batch():
    """Read a message's prepared IE explanations with one backend snapshot."""
    import server
    payload = request.get_json(silent=True)
    items = payload.get('requests') if isinstance(payload, dict) else None
    if not isinstance(items, list) or len(items) > 512:
        return (jsonify({'error': 'invalid_request'}), 400)
    prepared_only = payload.get('prepared_only') is True
    keys = [_captured_ie_truth_cache_key(item) for item in items]
    if any((not key or not isinstance(item.get('target_path_ids'), list) or any((not isinstance(part, str) for part in item['target_path_ids'])) for key, item in zip(keys, items))):
        return (jsonify({'error': 'invalid_request'}), 400)
    with server.AI_ENGINE_MUTEX:
        try:
            lines = _captured_ie_truth_store_path().read_text(encoding='utf-8-sig').splitlines()
        except OSError:
            lines = []
    wanted = set(keys)
    records = {}
    for line in lines:
        try:
            record = json.loads(line)
        except (TypeError, json.JSONDecodeError):
            continue
        if isinstance(record, dict) and record.get('key') in wanted:
            records[record['key']] = record
    results = [_captured_ie_truth_from_record(records[key], item['target_path_ids'], item['captured_ie'], prepared_only=prepared_only) if key in records else None for key, item in zip(keys, items)]
    response = jsonify({'results': results})
    response.headers['Cache-Control'] = 'no-store'
    return response

@contextmanager
def _captured_ie_truth_write_lock(path: Path):
    """Serialize API and offline-generator writes to the same backend store."""
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.with_suffix(path.suffix + '.lock').open('a+b') as handle:
        if os.name == 'nt':
            import msvcrt
            handle.seek(0, os.SEEK_END)
            if not handle.tell():
                handle.write(b'0')
                handle.flush()
            deadline = time.monotonic() + 30
            while True:
                try:
                    handle.seek(0)
                    msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
                    break
                except OSError:
                    if time.monotonic() >= deadline:
                        raise
                    time.sleep(0.05)
            try:
                yield
            finally:
                handle.seek(0)
                msvcrt.locking(handle.fileno(), msvcrt.LK_UNLCK, 1)
        else:
            import fcntl
            fcntl.flock(handle.fileno(), fcntl.LOCK_EX)
            try:
                yield
            finally:
                fcntl.flock(handle.fileno(), fcntl.LOCK_UN)

def _save_captured_ie_truth(path: Path, key: str, truth: Dict[str, Any], target_path_ids: List[str], captured_ie=None) -> bool:
    try:
        with _captured_ie_truth_write_lock(path):
            return _save_captured_ie_truth_unlocked(path, key, truth, target_path_ids, captured_ie)
    except OSError:
        return False

def _save_captured_ie_truth_unlocked(path: Path, key: str, truth: Dict[str, Any], target_path_ids: List[str], captured_ie=None) -> bool:
    positions = {}

    def index_children(node, ids, indexes):
        positions[tuple(ids)] = indexes
        for index, child in enumerate(node.get('children', [])):
            index_children(child, [*ids, child['id']], [*indexes, index])
    if isinstance(captured_ie, dict):
        index_children(captured_ie, [], [])
    fields = []
    for field in truth.get('fields', []):
        node_ids = field.get('nodeIds') if isinstance(field, dict) else None
        if not isinstance(node_ids, list) or node_ids[:len(target_path_ids)] != target_path_ids:
            continue
        stored_field = {'relativeNodeIds': node_ids[len(target_path_ids):], **({'relativeChildIndexes': positions[tuple(node_ids[len(target_path_ids):])]} if tuple(node_ids[len(target_path_ids):]) in positions else {}), 'description': field.get('description', ''), 'basis': field.get('basis') if field.get('basis') in {'normative_source', 'protocol_knowledge', 'structural_position', 'unknown'} else 'unknown', 'confidence': field.get('confidence', 'low')}
        evidence = _captured_ie_truth_field_evidence(field.get('evidence'))
        if evidence:
            stored_field['evidence'] = evidence
        fields.append(stored_field)
    record = {'key': key, 'truth': {**truth, 'fields': fields}}
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        try:
            lines = path.read_text(encoding='utf-8-sig').splitlines(keepends=True)
        except FileNotFoundError:
            lines = []
        kept = []
        replaced = False
        for line in lines:
            try:
                existing = json.loads(line)
            except (TypeError, json.JSONDecodeError):
                kept.append(line if line.endswith('\n') else f'{line}\n')
                continue
            if isinstance(existing, dict) and existing.get('key') == key:
                if not replaced:
                    kept.append(json.dumps(record, ensure_ascii=False) + '\n')
                    replaced = True
            else:
                kept.append(line if line.endswith('\n') else f'{line}\n')
        if not replaced:
            kept.append(json.dumps(record, ensure_ascii=False) + '\n')
        temporary = path.with_name(f'.{path.name}.{uuid.uuid4().hex}.tmp')
        temporary.write_text(''.join(kept), encoding='utf-8')
        for attempt in range(20):
            try:
                os.replace(temporary, path)
                break
            except PermissionError:
                if attempt == 19:
                    raise
                time.sleep(0.05)
        return True
    except OSError:
        return False

def select_system_prompt_for_intent(intent: Optional[str]) -> str:
    import server
    if intent == 'troubleshoot':
        return server.TROUBLESHOOTER_SYSTEM_PROMPT
    if intent in server.NARRATIVE_INTENTS:
        return server.EXPLAINER_SYSTEM_PROMPT
    return server.LLM_ASSISTANT_PROMPT

def apply_intent_metadata(payload: Optional[Dict[str, Any]], primary_intent: Optional[str], core_intents: List[str], secondary_intents: Optional[List[str]]=None):
    import server
    '\n    Ensure meta carries primary/core intents and secondary hints for UI/guardrails.\n    Does not override existing primary markers set by downstream prompts.\n    '
    if not isinstance(payload, dict):
        return
    meta = payload.get('meta')
    if not isinstance(meta, dict):
        meta = {}
        payload['meta'] = meta
    if primary_intent and (not meta.get('primary_core_intent')):
        meta['primary_core_intent'] = primary_intent
    if primary_intent and (not meta.get('primary_intent')):
        meta['primary_intent'] = primary_intent
    merged: List[str] = []
    for source in (meta.get('core_intents'), meta.get('allowed_core_intents'), core_intents):
        if not source:
            continue
        for intent in source:
            norm = server._normalize_core_intent(intent)
            if norm and norm not in merged:
                merged.append(norm)
    if merged:
        meta['core_intents'] = merged
        meta['allowed_core_intents'] = merged
    if secondary_intents is not None:
        normalized_secondary = []
        for intent in secondary_intents:
            norm = server._normalize_core_intent(intent)
            if norm and norm not in normalized_secondary:
                normalized_secondary.append(norm)
        if normalized_secondary:
            meta['secondary_core_intents'] = normalized_secondary
    payload['meta'] = meta

def _augment_context_for_secondary(context_blocks: Dict[str, Optional[str]], primary_payload: Optional[Dict[str, Any]]) -> Dict[str, Optional[str]]:
    import server
    '\n    Clone context blocks and inject latest flow preview when available for secondary prompts.\n    '
    cloned = dict(context_blocks or {})
    if primary_payload:
        generated_flow = primary_payload.get('full_flow_steps') or primary_payload.get('test_case_steps')
        if generated_flow and (not cloned.get('preview_context')):
            try:
                cloned['preview_context'] = json.dumps(generated_flow, ensure_ascii=False)
            except Exception:
                cloned['preview_context'] = str(generated_flow)
        if primary_payload.get('intent_payload') and (not cloned.get('intent_json')):
            try:
                cloned['intent_json'] = json.dumps(primary_payload.get('intent_payload'), ensure_ascii=False)
            except Exception:
                cloned['intent_json'] = str(primary_payload.get('intent_payload'))
    return cloned

def generate_secondary_intent_payloads(secondary_intents: List[str], history: List[Dict[str, str]], idx_entry: Dict[str, Any], selection: Optional[Dict[str, Any]], context_blocks: Dict[str, Optional[str]], overrides: Optional[dict], control_payload: Optional[Dict[str, Any]], router_decision: Optional[Dict[str, Any]], support_token: str, focus_ie_context: Optional[Dict[str, Any]], primary_payload: Optional[Dict[str, Any]], attachment_files: Optional[List[Dict[str, Any]]], request_id: str, attachments_routed_to_prompt: bool, client_id: Optional[str]=None, entry_point_limit: Optional[Dict[str, int]]=None, entry_point: Optional[str]=None, suppressed: Optional[List[Dict[str, Any]]]=None) -> List[Dict[str, Any]]:
    import server
    '\n    Execute secondary intents (flow builder or narrative) and return payload list.\n    Does not persist; caller may attach to primary response.\n    '
    results: List[Dict[str, Any]] = []
    if not secondary_intents:
        return results
    trimmed_intents = list(secondary_intents)
    truncated = False
    if len(trimmed_intents) > server.MAX_SECONDARY_INTENTS:
        trimmed_intents = trimmed_intents[:server.MAX_SECONDARY_INTENTS]
        truncated = True
        if suppressed is not None:
            suppressed.append({'intent': 'multiple', 'reason': 'secondary_cap', 'max': server.MAX_SECONDARY_INTENTS})
    core_intents = []
    if isinstance(router_decision, dict):
        core_intents = router_decision.get('core_intents') or router_decision.get('allowed_core_intents') or []

    def execute_secondary_intent(raw_intent: Any) -> Tuple[Optional[Dict[str, Any]], Optional[Dict[str, Any]]]:
        intent = server._normalize_core_intent(raw_intent)
        if not intent:
            return (None, None)
        try:
            if client_id:
                if not server.consume_default_ai_rate_limit(overrides, client_id=client_id, bucket_suffix='secondary'):
                    server.append_ai_log({'stage': 'secondary_intent', 'intent': intent, 'status': 'rate_limited'})
                    return (None, {'intent': intent, 'reason': 'rate_limited'})
                if entry_point_limit:
                    up = server.select_default_ai_upstream(overrides)
                    suffix = f"secondary:entry:{entry_point or 'unknown'}"
                    base_url = None
                    if up:
                        suffix = f'{suffix}:up:{up.name}'
                        base_url = up.url
                    if not server.consume_rate_limit(overrides, client_id=client_id, bucket_suffix=suffix, window=entry_point_limit.get('window'), max_requests=entry_point_limit.get('max_requests'), base_url=base_url):
                        server.append_ai_log({'stage': 'secondary_intent', 'intent': intent, 'status': 'rate_limited_entry'})
                        return (None, {'intent': intent, 'reason': 'rate_limited_entry'})
            context_for_intent = _augment_context_for_secondary(context_blocks, primary_payload)
            intent_payload = router_decision.get('intent_payload') if isinstance(router_decision, dict) else None
            if intent in server.FLOW_BUILDER_INTENTS and server.AI_THREE_STAGE_ENABLED:
                payload = server.run_three_stage_pipeline(history, idx_entry, selection, context_for_intent, overrides, intent_payload, two_stage_reuse=bool(intent == 'generate_case'))
                if not payload:
                    server.append_ai_log({'stage': 'secondary_intent', 'intent': intent, 'status': 'empty'})
                    return (None, None)
                pipeline_token_raw = payload.get('supportToken') or payload.get('support_token')
                idx_entry_effective = idx_entry
                support_token_effective = support_token
                if isinstance(pipeline_token_raw, str) and pipeline_token_raw.strip():
                    support_token_effective, idx_entry_effective = server.get_idx_entry(pipeline_token_raw.strip())
                payload['supportToken'] = support_token_effective
                payload['request_id'] = request_id
                server.apply_control_guidance(payload, control_payload)
                server.normalize_response_payload(payload)
                server.normalize_steps_against_idx_entry(payload, idx_entry_effective)
                try:
                    used_tokens = server._collect_message_idx_tokens(payload)
                    idx_payload = server.build_idx_entry_payload(idx_entry_effective)
                    payload['idxEntry'] = server._subset_idx_entry_payload(idx_payload, used_tokens)
                except Exception:
                    payload['idxEntry'] = {'map': {}, 'list': []}
                apply_intent_metadata(payload, intent, core_intents or [intent], secondary_intents)
                server.validate_and_harden_response(payload)
                if attachment_files and (not attachments_routed_to_prompt):
                    server.apply_attachment_sequences(payload, attachment_files, idx_entry_effective, overrides, control_payload, router_decision)
                if router_decision and (not payload.get('intent_payload')):
                    payload['intent_payload'] = router_decision.get('intent_payload')
                entry = {'intent': intent, 'payload': payload}
                server.append_ai_log({'stage': 'secondary_intent', 'intent': intent, 'status': 'success', 'response': payload})
                return (entry, None)
            system_prompt = select_system_prompt_for_intent(intent)
            llm_messages = server.build_llm_messages(history, idx_entry, selection, context_for_intent, system_prompt)
            payload = {'messages': llm_messages, 'temperature': 0.2, 'top_p': 1.0, 'stream': False, 'response_format': {'type': 'json_object'}}
            resp = server.forward_to_llm(payload, overrides, False)
            if isinstance(resp, tuple):
                server.append_ai_log({'stage': 'secondary_intent', 'intent': intent, 'status': 'error', 'error': str(resp)})
                return (None, None)
            if isinstance(resp, Response):
                if resp.status_code != 200:
                    server.append_ai_log({'stage': 'secondary_intent', 'intent': intent, 'status': 'error_http', 'http_status': resp.status_code})
                    return (None, None)
                raw_text = resp.get_data(as_text=True)
                try:
                    upstream = json.loads(raw_text)
                except json.JSONDecodeError:
                    server.append_ai_log({'stage': 'secondary_intent', 'intent': intent, 'status': 'error', 'error': 'invalid_upstream_json'})
                    return (None, None)
                assistant_text = server.extract_assistant_text(upstream)
                response_payload = server.build_unified_response(assistant_text, idx_entry, support_token)
            else:
                server.append_ai_log({'stage': 'secondary_intent', 'intent': intent, 'status': 'error', 'error': 'unsupported_response'})
                return (None, None)
            if not response_payload:
                return (None, None)
            response_payload['request_id'] = request_id
            server.apply_control_guidance(response_payload, control_payload)
            apply_intent_metadata(response_payload, intent, core_intents or [intent], secondary_intents)
            server.enforce_troubleshoot_guardrails(response_payload)
            server.enforce_explainer_guardrails(response_payload)
            server.normalize_explainer_trace(response_payload, focus_ie_context)
            server.normalize_explanations(response_payload)
            server.normalize_response_payload(response_payload)
            server.validate_and_harden_response(response_payload)
            if router_decision and (not response_payload.get('intent_payload')):
                response_payload['intent_payload'] = router_decision.get('intent_payload')
            entry = {'intent': intent, 'payload': response_payload}
            server.append_ai_log({'stage': 'secondary_intent', 'intent': intent, 'status': 'success', 'response': response_payload})
            return (entry, None)
        except Exception as exc:
            server.append_ai_error_log('secondary_intent_exception', intent=raw_intent, error=str(exc))
            return (None, None)
    parallel_ok = len(trimmed_intents) > 1
    if parallel_ok:
        max_workers = server._secondary_intents_max_workers(overrides, len(trimmed_intents))
        if max_workers > 1:
            ordered_results: List[Optional[Dict[str, Any]]] = [None] * len(trimmed_intents)
            suppressed_entries: List[Tuple[int, Dict[str, Any]]] = []
            with ThreadPoolExecutor(max_workers=max_workers) as executor:
                future_map = {executor.submit(execute_secondary_intent, raw_intent): idx for idx, raw_intent in enumerate(trimmed_intents)}
                for future in as_completed(future_map):
                    idx = future_map[future]
                    raw_intent = trimmed_intents[idx]
                    try:
                        entry, suppressed_entry = future.result()
                    except Exception as exc:
                        server.append_ai_error_log('secondary_intent_exception', intent=raw_intent, error=str(exc))
                        continue
                    if suppressed_entry and suppressed is not None:
                        suppressed_entries.append((idx, suppressed_entry))
                    if entry:
                        ordered_results[idx] = entry
            if suppressed is not None and suppressed_entries:
                suppressed.extend([entry for _, entry in sorted(suppressed_entries, key=lambda x: x[0])])
            results.extend([entry for entry in ordered_results if entry])
            return results
    for raw_intent in trimmed_intents:
        entry, suppressed_entry = execute_secondary_intent(raw_intent)
        if suppressed_entry and suppressed is not None:
            suppressed.append(suppressed_entry)
        if entry:
            results.append(entry)
    return results
_CODEX_CHAT_MAX_PROMPT_CHARS = 16000

@functools.lru_cache(maxsize=1)
def _vonr_demo_capture_bindings() -> Dict[str, Tuple[str, str, frozenset]]:
    path = _ROOT / 'lab-data' / 'vonr-demo.json'
    try:
        demo = json.loads(path.read_text(encoding='utf-8'))
    except (OSError, ValueError):
        return {}
    bindings: Dict[str, Tuple[str, str, frozenset]] = {}
    for step in demo.get('steps', []):
        if not isinstance(step, dict) or not isinstance(step.get('id'), str):
            continue
        capture = step.get('capture') or {}
        capture_id, digest, frames = (capture.get('captureId'), capture.get('pcapSha256'), capture.get('frames'))
        if isinstance(capture_id, str) and capture_id.startswith('vonr-') and isinstance(digest, str) and re.fullmatch('[a-fA-F0-9]{64}', digest) and isinstance(frames, list):
            valid_frames = frozenset((frame for frame in frames if isinstance(frame, int) and (not isinstance(frame, bool)) and (frame > 0)))
            bindings[step['id']] = (capture_id, digest.lower(), valid_frames)
    return bindings

def _case_workspace_is_valid_for_request(current_user: Any, case_payload: Dict[str, Any]) -> bool:
    raw_case_id = case_payload.get('caseId')
    if raw_case_id is not None:
        if isinstance(raw_case_id, int) and (not isinstance(raw_case_id, bool)):
            case_id = raw_case_id
        elif isinstance(raw_case_id, str) and raw_case_id.isdecimal():
            case_id = int(raw_case_id)
        else:
            return False
        if case_id < 1:
            return False
        try:
            record = TestCase.query.filter_by(id=case_id).first()
        except Exception:
            return False
        if not record:
            return False
        from utils.ai_case_workspace import case_snapshot_access_allowed
        if not case_snapshot_access_allowed(current_user.id, record.user_id, record.is_public):
            return False
        from utils.content_access import case_restricted, material_access, EXTERNAL_AI
        if case_restricted(record) and (not material_access(current_user, EXTERNAL_AI)):
            return False
    steps = case_payload.get('steps')
    if not isinstance(steps, list):
        return False
    vonr_bindings = _vonr_demo_capture_bindings()

    def is_vonr_step(step):
        if not isinstance(step, dict):
            return False
        capture = step.get('capture')
        if not isinstance(capture, dict):
            return False
        training_scope = capture.get('trainingScope')
        return str(capture.get('captureId') or '').startswith('vonr-') or (isinstance(training_scope, dict) and training_scope.get('ruleset') == 'vonr-main-flow-v2')
    has_vonr_scope = raw_case_id is None and (str(case_payload.get('title') or '').strip().casefold() == 'vonr' or any((is_vonr_step(step) for step in steps)))
    if not has_vonr_scope:
        return True
    if not vonr_bindings:
        return False
    seen_messages = set()
    for step in steps:
        if not isinstance(step, dict) or step.get('type') != 'message':
            return False
        identifier = step.get('id')
        capture = step.get('capture') or {}
        binding = vonr_bindings.get(identifier)
        if not binding:
            return False
        capture_id, digest, allowed_frames = binding
        frames = capture.get('frames')
        if capture.get('captureId') != capture_id or str(capture.get('pcapSha256') or '').lower() != digest or (not isinstance(frames, list)) or any((not isinstance(frame, int) or isinstance(frame, bool) or frame not in allowed_frames for frame in frames)):
            return False
        seen_messages.add(identifier)
    return bool(seen_messages)

@ai_chat_bp.route('/api/ai/generate', methods=['POST'])
@token_required
def ai_generate(current_user):
    import server
    data = request.get_json(silent=True) or {}
    if not isinstance(data, dict):
        return (jsonify(error='invalid_history'), 400)
    if 'capture_question' in data:
        from utils.capture_assistant import answer_capture_question
        return answer_capture_question(current_user, data)
    if data.get('chat_mode') == 'read_only_qa':
        return (jsonify(error='capture_selection_required', message='Select a capture message to ask about its evidence.'), 400)
    history = data.get('messages')
    if not isinstance(history, list) or not history:
        return (jsonify({'error': 'invalid_history'}), 400)
    overrides = data.get('settings')
    if not isinstance(overrides, dict):
        overrides = None
    conversation_id = server.normalize_conversation_id(data.get('conversationId'))
    response_message_id = data.get('responseMessageId')
    response_timestamp = data.get('responseTimestamp')
    resume_pending_id = request.headers.get('X-Resume-Pending')
    control_payload = data.get('control')
    if not isinstance(control_payload, dict):
        control_payload = None
    entry_point = server.normalize_entry_point_value(control_payload.get('entry_point')) if control_payload else None
    auth_user = current_user
    slot_acquired = False
    active_info = None
    custom_slot_acquired = False
    custom_active_info = None
    if not server.consume_rate_limit(overrides, client_id=f'user:{auth_user.id}', bucket_suffix='ai_generate', window=60, max_requests=20, enabled=True):
        return server.rate_limit_response('Too many AI requests. Please wait before trying again.')
    if server.is_shared_default_ai_quota(overrides):
        slot_acquired, active_info = server.acquire_ai_generation_slot(auth_user)
        if not slot_acquired:
            return (jsonify({'error': 'ai_busy', 'message': server._default_ai_busy_message(active_info)}), 429)
    else:
        custom_slot_acquired, custom_active_info = server.acquire_custom_ai_generation_slot(auth_user)
        if not custom_slot_acquired:
            limit = int((custom_active_info or {}).get('limit') or server.AI_CUSTOM_MAX_IN_FLIGHT or 0)
            in_flight = int((custom_active_info or {}).get('in_flight') or limit or 0)
            return (jsonify({'error': 'ai_busy', 'message': f'Too many concurrent custom AI requests ({in_flight}/{limit}). Please wait for an existing request to finish.'}), 429)
    slot_released = False
    custom_slot_released = False

    def release_ai_slots():
        nonlocal slot_released, custom_slot_released
        if slot_acquired and (not slot_released):
            server.release_ai_generation_slot()
            slot_released = True
        if custom_slot_acquired and (not custom_slot_released):
            server.release_custom_ai_generation_slot()
            custom_slot_released = True
    support_token = data.get('supportToken')
    idx_entry_override = data.get('idxEntry')
    if idx_entry_override is None:
        idx_entry_override = data.get('idx_entry')
    if idx_entry_override is not None:
        error = server._validate_idx_entry_override(idx_entry_override)
        if error:
            release_ai_slots()
            return (jsonify({'error': 'invalid_idx_entry', 'message': error}), 400)
    if isinstance(idx_entry_override, dict) and isinstance(idx_entry_override.get('map'), dict):
        idx_payload = server.build_idx_entry_payload(idx_entry_override)
        idx_map = idx_payload.get('map') or {}
        public_map: Dict[str, Any] = {}
        for idx_key, mid in idx_map.items():
            msg = server.MESSAGE_LOOKUP.get(mid)
            public_map[idx_key] = server._build_public_idx_entry(msg) if isinstance(msg, dict) else {'label': mid}
        idx_list = idx_payload.get('list') or list(idx_map.keys())
        try:
            idx_list = sorted(idx_list, key=lambda token: int(token))
        except Exception:
            idx_list = list(idx_list)
        idx_entry = {'map': idx_map, 'list': idx_list, 'public_map': public_map, 'created': time.time()}
        token_candidate = str(support_token).strip() if isinstance(support_token, str) else ''
        if token_candidate and token_candidate in server.AI_IDX_CACHE:
            support_token = token_candidate
        else:
            support_token = uuid.uuid4().hex
        with server.AI_IDX_CACHE_LOCK:
            server.AI_IDX_CACHE[support_token] = idx_entry
        server.prune_idx_cache()
    else:
        token_value = str(support_token).strip() if isinstance(support_token, str) else ''
        support_token, idx_entry = server.get_idx_entry(token_value or None)
    request_id = uuid.uuid4().hex
    client_id = server.get_client_identifier()
    raw_selection = data.get('focus_selection') or data.get('selection')
    normalized_selection = None
    if isinstance(raw_selection, dict):
        try:
            normalized_selection = normalize_selection(raw_selection, idx_entry)
        except Exception as exc:
            current_app.logger.exception('Failed to normalize selection: %s', exc)
            normalized_selection = None
    force_key_only = bool(control_payload.get('force_message_key_only')) if isinstance(control_payload, dict) else False
    idx_entry_for_llm = {} if force_key_only else idx_entry
    attachments_payload = data.get('attachments')
    attachment_files: List[Dict[str, Any]] = []
    if isinstance(attachments_payload, list) and attachments_payload:
        attachment_files, attachment_error = server.prepare_chat_attachments(attachments_payload)
        if attachment_error:
            server.cleanup_chat_attachments(attachment_files)
            return (jsonify({'error': 'invalid_attachment', 'message': attachment_error}), 400)
    stream_request = data.get('stream')
    if has_request_context():
        g.request_id = request_id
    try:
        server.append_ai_log({'stage': 'ai_generate_entry', 'request_id': request_id, 'entry_point': entry_point, 'client_id': client_id, 'stream': bool(stream_request), 'control_keys': list(control_payload.keys()) if isinstance(control_payload, dict) else [], 'attachments_meta': [{'name': a.get('name'), 'kind': a.get('kind'), 'size': len(a.get('content', b'')) if isinstance(a.get('content'), (bytes, bytearray)) else None} for a in attachments_payload or [] if isinstance(a, dict)], 'history_roles': [m.get('role') for m in history] if isinstance(history, list) else []})
    except Exception:
        pass
    router_decision = server.route_intent_v2(history, control_payload, normalized_selection, attachment_files, overrides)
    if not router_decision:
        router_decision = server.decide_core_intent(control_payload, normalized_selection, attachment_files)
    core_intents = router_decision.get('core_intents') or router_decision.get('allowed_core_intents') or []
    primary_core_intent = router_decision.get('primary_core_intent')
    if primary_core_intent and primary_core_intent not in core_intents:
        core_intents = [primary_core_intent] + [intent for intent in core_intents if intent != primary_core_intent]
    elif not primary_core_intent and core_intents:
        primary_core_intent = core_intents[0]
        router_decision['primary_core_intent'] = primary_core_intent
    router_decision['core_intents'] = core_intents
    router_decision.setdefault('allowed_core_intents', core_intents)
    secondary_core_intents = [intent for intent in core_intents if intent != primary_core_intent]
    router_decision['secondary_core_intents'] = secondary_core_intents
    router_clar_qs = router_decision.get('clarifying_questions') or []
    attachment_draft_block = None
    has_flow_intent = any((intent in server.FLOW_BUILDER_INTENTS for intent in ([primary_core_intent] if primary_core_intent else []) + secondary_core_intents))
    if attachment_files and (router_decision.get('prefer_flow_builder') or has_flow_intent):
        attachment_draft_block = server.build_attachment_case_draft(attachment_files, idx_entry_for_llm)
    attachments_routed_to_prompt = bool(attachment_draft_block)
    attachment_meta_log = [{'name': att.get('name'), 'kind': att.get('kind'), 'size': att.get('size')} for att in attachment_files]
    session_summary = data.get('sessionSummary') or data.get('session_summary')
    history_summary = data.get('historySummary') or data.get('history_summary')
    focus_summary = data.get('focusSummary') or data.get('focus_summary')
    focus_ie = data.get('focusIE') or data.get('focus_ie')
    case_context = data.get('caseContext') or data.get('case_context')
    preview_context = data.get('previewContext') or data.get('preview_context')
    entry_point_limit = None
    if entry_point:
        entry_point_limit = server.ENTRY_POINT_RATE_LIMITS.get(entry_point)
    log_entry: Dict[str, Any] = {'request_id': request_id, 'history': history, 'attachments': attachment_meta_log, 'stream_requested': bool(data.get('stream')), 'overrides_supplied': bool(data.get('settings')), 'timestamp': server.utcnow().isoformat() + 'Z', 'selection': normalized_selection, 'control': control_payload, 'session_summary': session_summary, 'history_summary': history_summary, 'focus_summary': focus_summary, 'focus_ie': focus_ie, 'case_context': case_context, 'preview_context': preview_context, 'entry_point': entry_point, 'attachments_routed_to_prompt': attachments_routed_to_prompt}
    log_entry['router_primary_intent'] = primary_core_intent
    log_entry['router_allowed_intents'] = core_intents
    log_entry['router_secondary_intents'] = secondary_core_intents
    log_entry['router_prefers_flow_builder'] = bool(router_decision.get('prefer_flow_builder'))
    log_entry['router_clarifying_questions'] = router_decision.get('clarifying_questions')
    log_entry['secondary_requested'] = secondary_core_intents
    release_managed_by_stream = False
    try:
        if (router_decision.get('primary_core_intent') == 'clarify' or router_clar_qs) and (not router_decision.get('prefer_flow_builder')):
            response_body = {'meta': {'primary_intent': 'clarify', 'intents': ['clarify'], 'preview_action': 'keep', 'context_used': 'intent_router'}, 'natural_language': 'Please confirm your intent.', 'clarifying_questions': router_clar_qs or ['Please specify what you want to do.'], 'intent_payload': router_decision.get('intent_payload'), 'request_id': request_id}
            server.append_ai_log({**log_entry, 'status': 'clarify_shortcircuit', 'response': response_body})
            return jsonify(response_body)
        normalized = []
        for msg in history:
            role = msg.get('role')
            content = msg.get('content')
            if role not in ('user', 'assistant'):
                continue
            normalized.append({'role': role, 'content': '' if content is None else str(content)})
        if not normalized:
            return (jsonify({'error': 'empty_history'}), 400)
        if attachment_files and normalized and (normalized[-1].get('role') == 'user'):
            attachment_summary = '\n'.join((f"- {att.get('name', 'attachment')} ({att.get('kind')})" for att in attachment_files))
            normalized[-1]['content'] = normalized[-1]['content'] + f'\n\nAttachments provided:\n{attachment_summary}'
        pending_record_id: Optional[int] = None
        if auth_user and response_message_id:
            if resume_pending_id:
                try:
                    pending_record_id = int(resume_pending_id)
                except (TypeError, ValueError):
                    pending_record_id = None
            elif server.is_default_ai_mode(overrides):
                pending_record_id = server.register_pending_generation(auth_user.id, conversation_id, response_message_id, response_timestamp, data, None)
        context_blocks = {'control_json': json.dumps(control_payload, ensure_ascii=False, indent=2) if isinstance(control_payload, dict) else None, 'session_summary': session_summary, 'history_summary': history_summary, 'focus_summary': focus_summary, 'focus_ie': focus_ie, 'case_context': case_context, 'preview_context': preview_context, 'protocol_rules': server.PROTOCOL_RULES_BLOCK, 'step_schema_hint': server.STEP_SCHEMA_HINT_BLOCK, 'attachment_case_draft': attachment_draft_block}
        persist_args = None
        if auth_user and response_message_id:
            persist_args = {'user': auth_user, 'conversation_id': conversation_id, 'message_id': response_message_id, 'timestamp_ms': response_timestamp, 'context_blocks': context_blocks, 'pending_id': pending_record_id}
        pipeline_payload: Optional[Dict[str, Any]] = None
        if server.AI_THREE_STAGE_ENABLED and router_decision.get('prefer_flow_builder'):
            try:
                pipeline_payload = server.run_three_stage_pipeline(normalized, idx_entry_for_llm, normalized_selection, context_blocks, data.get('settings'), router_decision.get('intent_payload'), two_stage_reuse=bool(primary_core_intent == 'generate_case' and (not force_key_only)))
            except Exception as exc:
                server.append_ai_error_log('pipeline_error', request_id=request_id, error=str(exc))
                pipeline_payload = None
            if pipeline_payload:
                pipeline_token_raw = pipeline_payload.get('supportToken') or pipeline_payload.get('support_token')
                if isinstance(pipeline_token_raw, str) and pipeline_token_raw.strip():
                    support_token, idx_entry = server.get_idx_entry(pipeline_token_raw.strip())
                pipeline_payload['supportToken'] = support_token
                pipeline_payload['request_id'] = request_id
                server.apply_control_guidance(pipeline_payload, control_payload)
                server.normalize_response_payload(pipeline_payload)
                server.normalize_steps_against_idx_entry(pipeline_payload, idx_entry, force_message_key_only=force_key_only)
                try:
                    used_tokens = server._collect_message_idx_tokens(pipeline_payload)
                    idx_payload = server.build_idx_entry_payload(idx_entry)
                    pipeline_payload['idxEntry'] = server._subset_idx_entry_payload(idx_payload, used_tokens)
                except Exception:
                    pipeline_payload['idxEntry'] = {'map': {}, 'list': []}
                apply_intent_metadata(pipeline_payload, primary_core_intent, core_intents, secondary_core_intents)
                server.validate_and_harden_response(pipeline_payload)
                if attachment_files and (not attachments_routed_to_prompt):
                    server.apply_attachment_sequences(pipeline_payload, attachment_files, idx_entry, overrides, control_payload, router_decision)
                suppressed_secondary: List[Dict[str, Any]] = []
                secondary_payloads = generate_secondary_intent_payloads(secondary_core_intents, normalized, idx_entry, normalized_selection, context_blocks, data.get('settings'), control_payload, router_decision, support_token, focus_ie, pipeline_payload, attachment_files, request_id, attachments_routed_to_prompt, client_id, entry_point_limit, entry_point, suppressed_secondary)
                if secondary_payloads:
                    pipeline_payload['secondary_payloads'] = secondary_payloads
                    apply_intent_metadata(pipeline_payload, primary_core_intent, core_intents, secondary_core_intents)
                meta = pipeline_payload.get('meta') or {}
                if secondary_core_intents:
                    meta['secondary_intents_requested'] = secondary_core_intents
                if secondary_core_intents:
                    meta['stream_disabled_due_to_secondary'] = True
                if suppressed_secondary:
                    meta['secondary_intents_suppressed'] = suppressed_secondary
                    pipeline_payload['secondary_error'] = suppressed_secondary
                pipeline_payload['meta'] = meta
                if router_decision and (not pipeline_payload.get('intent_payload')):
                    pipeline_payload['intent_payload'] = router_decision.get('intent_payload')
                if persist_args:
                    server.autopersist_ai_response(persist_args.get('user'), persist_args.get('conversation_id', conversation_id), pipeline_payload, persist_args.get('message_id'), persist_args.get('timestamp_ms'), persist_args.get('context_blocks', context_blocks), persist_args.get('pending_id'))
                release_ai_slots()
                server.append_ai_log({**log_entry, 'status': 'pipeline_success', 'response': pipeline_payload, 'secondary_summary': {'requested': secondary_core_intents, 'suppressed': suppressed_secondary}})
                return jsonify(pipeline_payload)
        explainer_intents = {'explain_flow', 'clarify', 'summarize', 'troubleshoot'}
        allowed_core_intents = core_intents
        use_explainer_prompt = False
        if primary_core_intent in explainer_intents:
            use_explainer_prompt = True
        elif primary_core_intent == 'optimize_ie' and (not router_decision.get('prefer_flow_builder')):
            use_explainer_prompt = True
        elif not primary_core_intent and allowed_core_intents:
            if all((intent in explainer_intents for intent in allowed_core_intents)):
                use_explainer_prompt = True
            elif all((intent in explainer_intents.union({'optimize_ie'}) for intent in allowed_core_intents)) and (not router_decision.get('prefer_flow_builder')):
                use_explainer_prompt = True
        if use_explainer_prompt and primary_core_intent == 'troubleshoot':
            system_prompt = server.TROUBLESHOOTER_SYSTEM_PROMPT
            log_entry['system_prompt'] = 'troubleshooter'
        elif use_explainer_prompt:
            system_prompt = server.EXPLAINER_SYSTEM_PROMPT
            log_entry['system_prompt'] = 'explainer'
        else:
            system_prompt = server.LLM_ASSISTANT_PROMPT
            log_entry['system_prompt'] = 'assistant'
        llm_messages = server.build_llm_messages(normalized, idx_entry_for_llm, normalized_selection, context_blocks, system_prompt)
        log_entry['normalized_messages'] = normalized
        payload = {'messages': llm_messages, 'temperature': 0.2, 'top_p': 1.0, 'stream': False, 'response_format': {'type': 'json_object'}}
        try:
            idx_size = len((idx_entry_for_llm or {}).get('map') or {}) if isinstance(idx_entry_for_llm, dict) else 0
        except Exception:
            idx_size = 0
        if idx_size >= 15 and payload.get('max_tokens') is None:
            payload['max_tokens'] = 8000
        log_entry['llm_payload'] = payload
        log_entry['payload_model'] = payload.get('model')
        if not server.consume_default_ai_rate_limit(overrides, client_id=client_id, bucket_suffix='generate'):
            return server.rate_limit_response()
        entry_point_limit = server.ENTRY_POINT_RATE_LIMITS.get(entry_point) if entry_point else None
        if entry_point_limit:
            up = server.select_default_ai_upstream(overrides)
            suffix = f'entry:{entry_point}'
            base_url = None
            if up:
                suffix = f'{suffix}:up:{up.name}'
                base_url = up.url
            if not server.consume_rate_limit(overrides, client_id=client_id, bucket_suffix=suffix, window=entry_point_limit.get('window'), max_requests=entry_point_limit.get('max_requests'), base_url=base_url):
                return server.entry_point_rate_limit_response(entry_point, entry_point_limit)
        allow_secondary_stream = True
        if isinstance(control_payload, dict):
            flag = control_payload.get('allow_secondary_stream')
            if flag is False:
                allow_secondary_stream = False
        if stream_request is None:
            stream_override = True
        else:
            stream_override = bool(stream_request)
        secondary_skipped_due_to_stream: List[str] = []
        if secondary_core_intents and stream_override and (not allow_secondary_stream):
            stream_override = False
            log_entry['stream_downgraded'] = True
        else:
            log_entry['stream_downgraded'] = False
        meta_injection: Dict[str, Any] = {}
        if secondary_core_intents and (not stream_override):
            meta_injection['stream_disabled_due_to_secondary'] = True
        if secondary_core_intents:
            meta_injection['secondary_intents_requested'] = secondary_core_intents
        if stream_override:
            stream_payload = dict(payload)
            stream_payload['stream'] = True
            log_entry['llm_payload'] = stream_payload
            server.append_ai_log({**log_entry, 'status': 'stream_forwarded'})
            release_managed_by_stream = True
            try:
                return server.stream_ai_generate_response(payload, overrides, idx_entry_for_llm, support_token, control_payload, persist_args, release_ai_slots, meta_injection, secondary_skipped_due_to_stream, {'secondary_intents': secondary_core_intents, 'history': normalized, 'idx_entry': idx_entry_for_llm, 'selection': normalized_selection, 'context_blocks': context_blocks, 'overrides': overrides, 'control_payload': control_payload, 'router_decision': router_decision, 'support_token': support_token, 'focus_ie': focus_ie, 'attachments': attachment_files, 'request_id': request_id, 'attachments_routed_to_prompt': attachments_routed_to_prompt, 'client_id': client_id, 'entry_point_limit': entry_point_limit, 'entry_point': entry_point, 'primary_core_intent': primary_core_intent, 'core_intents': core_intents, 'secondary_core_intents': secondary_core_intents, 'secondary_cap': server.MAX_SECONDARY_INTENTS})
            except Exception:
                release_managed_by_stream = False
                raise
        llm_response = server.forward_to_llm(payload, overrides, False)
        if isinstance(llm_response, tuple):
            release_ai_slots()
            server.append_ai_log({**log_entry, 'status': 'error', 'error': str(llm_response)})
            return llm_response
        if isinstance(llm_response, Response):
            if llm_response.status_code != 200:
                release_ai_slots()
                server.append_ai_log({**log_entry, 'status': 'error_http', 'http_status': llm_response.status_code})
                return llm_response
            raw_text = llm_response.get_data(as_text=True)
            try:
                upstream = json.loads(raw_text)
            except json.JSONDecodeError:
                server.append_ai_log({**log_entry, 'status': 'error', 'error': 'invalid_upstream_json'})
                return (jsonify({'error': 'invalid_upstream'}), 502)
            assistant_text = server.extract_assistant_text(upstream)
            response_payload = server.build_unified_response(assistant_text, idx_entry, support_token, force_message_key_only=force_key_only)
            if not response_payload:
                release_ai_slots()
                server.append_ai_log({**log_entry, 'status': 'error', 'error': 'unparsable_upstream'})
                return (jsonify({'error': 'invalid_upstream'}), 502)
            response_payload['request_id'] = request_id
            server.apply_control_guidance(response_payload, control_payload)
            server.normalize_response_payload(response_payload)
            apply_intent_metadata(response_payload, primary_core_intent, core_intents, secondary_core_intents)
            server.enforce_troubleshoot_guardrails(response_payload)
            server.enforce_explainer_guardrails(response_payload)
            server.normalize_explainer_trace(response_payload, focus_ie)
            server.normalize_explanations(response_payload)
            server.validate_and_harden_response(response_payload)
            if router_decision and (not response_payload.get('intent_payload')):
                response_payload['intent_payload'] = router_decision.get('intent_payload')
            if router_clar_qs:
                existing_clar = response_payload.get('clarifying_questions') or []
                response_payload['clarifying_questions'] = list(existing_clar) + [q for q in router_clar_qs if q not in existing_clar]
            if attachment_files and (not attachments_routed_to_prompt):
                server.apply_attachment_sequences(response_payload, attachment_files, idx_entry_for_llm, overrides, control_payload, router_decision)
            suppressed_secondary: List[Dict[str, Any]] = []
            secondary_payloads = generate_secondary_intent_payloads(secondary_core_intents, normalized, idx_entry, normalized_selection, context_blocks, overrides, control_payload, router_decision, support_token, focus_ie, response_payload, attachment_files, request_id, attachments_routed_to_prompt, client_id, entry_point_limit, entry_point, suppressed_secondary)
            if secondary_payloads:
                response_payload['secondary_payloads'] = secondary_payloads
                apply_intent_metadata(response_payload, primary_core_intent, core_intents, secondary_core_intents)
            meta = response_payload.get('meta') or {}
            if secondary_core_intents:
                meta['secondary_intents_requested'] = secondary_core_intents
            if secondary_core_intents:
                meta['stream_disabled_due_to_secondary'] = True
            if suppressed_secondary:
                meta['secondary_intents_suppressed'] = suppressed_secondary
                response_payload['secondary_error'] = suppressed_secondary
            response_payload['meta'] = meta
            if persist_args:
                server.autopersist_ai_response(persist_args.get('user'), persist_args.get('conversation_id', conversation_id), response_payload, persist_args.get('message_id'), persist_args.get('timestamp_ms'), persist_args.get('context_blocks', context_blocks), persist_args.get('pending_id'))
            release_ai_slots()
            server.append_ai_log({**log_entry, 'status': 'success', 'llm_raw_text': assistant_text, 'response': response_payload, 'secondary_summary': {'requested': secondary_core_intents, 'suppressed': suppressed_secondary}})
            return jsonify(response_payload)
        release_ai_slots()
        return llm_response
    except Exception as exc:
        if pending_record_id:
            server.mark_pending_generation_failed(pending_record_id, str(exc))
        server.append_ai_error_log('ai_generate_exception', request_id=request_id, error=str(exc))
        current_app.logger.exception('Unhandled exception in ai_generate')
        raise
    finally:
        if not release_managed_by_stream:
            release_ai_slots()
        server.cleanup_chat_attachments(attachment_files)

@ai_chat_bp.route('/api/ai/chat/history', methods=['GET'])
@token_required
def get_ai_chat_history(current_user):
    import server
    conversation_id = server.normalize_conversation_id(request.args.get('conversationId'))
    limit = request.args.get('limit', type=int)
    query = ChatMessageLog.query.filter_by(user_id=current_user.id, conversation_id=conversation_id).order_by(ChatMessageLog.created_at.asc())
    if limit and limit > 0:
        query = query.limit(min(limit, 1000))
    records = query.all()
    return jsonify({'messages': [server.serialize_chat_message(rec) for rec in records]})

@ai_chat_bp.route('/api/ai/chat/history', methods=['POST'])
@token_required
def store_ai_chat_message(current_user):
    import server
    payload = request.get_json(silent=True) or {}
    conversation_id = server.normalize_conversation_id(payload.get('conversationId'))
    message = payload.get('message')
    if not isinstance(message, dict):
        return (jsonify({'error': 'invalid_message'}), 400)
    try:
        record = server.persist_chat_message_record(current_user.id, conversation_id, message)
        db.session.commit()
    except ValueError as exc:
        db.session.rollback()
        return (jsonify({'error': str(exc)}), 400)
    except Exception as exc:
        db.session.rollback()
        current_app.logger.exception('Failed to persist chat message')
        return (jsonify({'error': 'persist_failed', 'message': 'An internal error occurred'}), 500)
    return (jsonify({'message': server.serialize_chat_message(record)}), 201)

@ai_chat_bp.route('/api/ai/chat/queue/beacon', methods=['POST'])
@token_required
def flush_chat_queue_beacon(current_user):
    import server
    payload = request.get_json(silent=True) or {}
    pending_entries = payload.get('pending')
    if not isinstance(pending_entries, list) or not pending_entries:
        return jsonify({'accepted': 0})
    accepted = 0
    errors: List[str] = []
    truncated = 0
    max_entries = pending_entries[:server.QUEUE_BEACON_MAX_MESSAGES]
    if len(pending_entries) > len(max_entries):
        truncated = len(pending_entries) - len(max_entries)
    for entry in max_entries:
        if not isinstance(entry, dict):
            continue
        conversation_id = server.normalize_conversation_id(entry.get('conversationId'))
        message = entry.get('message')
        if not isinstance(message, dict):
            continue
        try:
            server.persist_chat_message_record(current_user.id, conversation_id, message)
            db.session.commit()
            accepted += 1
        except ValueError as exc:
            db.session.rollback()
            errors.append(str(exc))
        except Exception as exc:
            db.session.rollback()
            errors.append(str(exc))
    response_body: Dict[str, Any] = {'accepted': accepted, 'submitted': len(max_entries), 'truncated': truncated}
    if errors:
        response_body['errors'] = errors[:3]
    beacon_meta = {'user_id': getattr(current_user, 'id', None), 'accepted': accepted, 'submitted': len(max_entries), 'total_pending_hint': payload.get('totalPending'), 'remaining_after_batch': payload.get('remainingAfterBatch'), 'batch_index': payload.get('batchIndex'), 'batch_size': payload.get('batchSize'), 'errors': len(errors), 'truncated': truncated}
    current_app.logger.info('Queue beacon summary: %s', beacon_meta)
    return jsonify(response_body)

@ai_chat_bp.route('/api/ai/chat/history', methods=['DELETE'])
@token_required
def clear_ai_chat_history(current_user):
    import server
    conversation_id = server.normalize_conversation_id(request.args.get('conversationId'))
    try:
        deleted = _delete_chat_messages(current_user.id, conversation_id, server.utcnow())
        db.session.commit()
    except Exception:
        db.session.rollback()
        current_app.logger.exception('Failed to clear conversation')
        return (jsonify(error='clear_failed', message='The conversation could not be cleared. Please try again.'), 503)
    return jsonify(deleted=deleted)

def _delete_chat_messages(user_id, conversation_id, now):
    deleted = ChatMessageLog.query.filter_by(user_id=user_id, conversation_id=conversation_id).delete()
    convo = AIConversation.query.filter_by(user_id=user_id, conversation_id=conversation_id).first()
    if convo:
        convo.message_count = 0
        convo.summary = None
        convo.last_message_at = now
    return deleted

@ai_chat_bp.route('/api/ai/conversations', methods=['GET'])
@token_required
def list_ai_conversations(current_user):
    import server
    from utils.content_access import conversation_restricted, material_access
    server.sync_user_conversations_from_history(current_user.id)
    include_archived = request.args.get('includeArchived', '').lower() in ('1', 'true', 'yes')
    limit = request.args.get('limit', type=int) or 50
    query = AIConversation.query.filter_by(user_id=current_user.id)
    if not include_archived:
        query = query.filter_by(is_archived=False)
    conversations = query.order_by(AIConversation.last_message_at.desc(), AIConversation.created_at.desc()).limit(min(limit, 200)).all()
    return jsonify({'conversations': [conv.to_dict() for conv in conversations if not conversation_restricted(current_user, conv.conversation_id) or material_access(current_user)]})

@ai_chat_bp.route('/api/ai/conversations', methods=['POST'])
@token_required
def create_ai_conversation(current_user):
    import server
    payload = request.get_json(silent=True) or {}
    requested_id = payload.get('conversationId')
    if requested_id:
        conversation_id = server.normalize_conversation_id(requested_id)
        if conversation_id == 'default':
            conversation_id = server.generate_conversation_id()
    else:
        conversation_id = server.generate_conversation_id()
    existing = AIConversation.query.filter_by(user_id=current_user.id, conversation_id=conversation_id).first()
    if existing:
        return (jsonify({'error': 'conversation_exists'}), 409)
    title = payload.get('title')
    record = AIConversation(user_id=current_user.id, conversation_id=conversation_id, title=(title[:160] if isinstance(title, str) and title.strip() else None) or 'New conversation')
    db.session.add(record)
    db.session.commit()
    return (jsonify({'conversation': record.to_dict()}), 201)

@ai_chat_bp.route('/api/ai/conversations/<conversation_id>', methods=['PATCH'])
@token_required
def update_ai_conversation(current_user, conversation_id):
    import server
    normalized = server.normalize_conversation_id(conversation_id)
    record = AIConversation.query.filter_by(user_id=current_user.id, conversation_id=normalized).first()
    if not record:
        return (jsonify({'error': 'not_found'}), 404)
    payload = request.get_json(silent=True) or {}
    if 'title' in payload:
        title_value = payload.get('title') or ''
        record.title = title_value.strip()[:160] or record.title or 'New conversation'
    if 'summary' in payload:
        summary_value = payload.get('summary')
        record.summary = summary_value if isinstance(summary_value, str) else record.summary
    if 'isArchived' in payload or 'archived' in payload:
        archived_flag = payload.get('isArchived')
        if archived_flag is None:
            archived_flag = payload.get('archived')
        record.is_archived = bool(archived_flag)
    db.session.commit()
    return jsonify({'conversation': record.to_dict()})

@ai_chat_bp.route('/api/ai/conversations/<conversation_id>', methods=['DELETE'])
@token_required
def delete_ai_conversation(current_user, conversation_id):
    import server
    normalized = server.normalize_conversation_id(conversation_id)
    record = AIConversation.query.filter_by(user_id=current_user.id, conversation_id=normalized).first()
    if not record:
        return (jsonify({'error': 'not_found'}), 404)
    deleted_messages = ChatMessageLog.query.filter_by(user_id=current_user.id, conversation_id=normalized).delete()
    deleted_previews = AIPreviewHistory.query.filter_by(user_id=current_user.id, conversation_id=normalized).delete()
    db.session.delete(record)
    db.session.commit()
    return jsonify({'deleted': True, 'conversationId': normalized, 'messagesDeleted': deleted_messages, 'previewsDeleted': deleted_previews})

@ai_chat_bp.route('/api/ai/previews', methods=['GET'])
@token_required
def get_ai_preview_history(current_user):
    import server
    conversation_id = server.normalize_conversation_id(request.args.get('conversationId'))
    limit = request.args.get('limit', type=int)
    query = AIPreviewHistory.query.filter_by(user_id=current_user.id, conversation_id=conversation_id).order_by(AIPreviewHistory.created_at.asc())
    if limit and limit > 0:
        query = query.limit(min(limit, 200))
    records = query.all()
    return jsonify({'entries': [server.serialize_preview_entry(rec) for rec in records]})

@ai_chat_bp.route('/api/ai/previews', methods=['POST'])
@token_required
def store_ai_preview(current_user):
    import server
    payload = request.get_json(silent=True) or {}
    entry = payload.get('entry')
    if not isinstance(entry, dict):
        return (jsonify({'error': 'invalid_entry'}), 400)
    preview_uid = entry.get('id') or entry.get('previewId')
    if not preview_uid:
        return (jsonify({'error': 'preview_id_required'}), 400)
    conversation_id = server.normalize_conversation_id(payload.get('conversationId'))
    record = AIPreviewHistory.query.filter_by(user_id=current_user.id, preview_uid=preview_uid).first()
    if not record:
        record = AIPreviewHistory(user_id=current_user.id, preview_uid=preview_uid, conversation_id=conversation_id)
    server.ensure_conversation(current_user.id, conversation_id)
    record.title = entry.get('title')
    record.steps = server.json_dumps_safe(entry.get('steps') or [])
    record.notes = entry.get('notes')
    record.natural_language = entry.get('naturalLanguage') or entry.get('notes')
    record.intent = entry.get('intent')
    record.source = (entry.get('source') or 'chat')[:32]
    record.source_message_id = entry.get('sourceMessageId')
    record.source_message_index = entry.get('sourceMessageIndex')
    attachment_summary = entry.get('attachments')
    extra_payload = {'attachmentSummary': attachment_summary, 'diagnostics': entry.get('diagnostics'), 'clarificationOptions': entry.get('clarificationOptions'), 'followups': entry.get('followups'), 'featureTags': entry.get('featureTags')}
    if isinstance(entry.get('displaySteps'), list):
        extra_payload['displaySteps'] = entry.get('displaySteps')
    record.attachments = server.json_dumps_safe(extra_payload)
    record.ie_suggestions = server.json_dumps_safe(entry.get('ieSuggestions'))
    record.clarifying_questions = server.json_dumps_safe(entry.get('clarifyingQuestions'))
    raw_meta = entry.get('meta')
    base_meta = raw_meta if isinstance(raw_meta, dict) else {}
    merged_meta = dict(base_meta) if isinstance(base_meta, dict) else {}
    if entry.get('previewAction') is not None:
        merged_meta['preview_action'] = entry.get('previewAction')
    if entry.get('basePreviewId') is not None:
        merged_meta['base_preview_id'] = entry.get('basePreviewId')
    support_token = entry.get('supportToken') or entry.get('support_token')
    if isinstance(support_token, str) and support_token.strip():
        merged_meta['supportToken'] = support_token.strip()
    idx_entry_payload = entry.get('idxEntry') or entry.get('idx_entry')
    if idx_entry_payload is not None:
        error = server._validate_idx_entry_override(idx_entry_payload)
        if error:
            idx_entry_payload = None
    if isinstance(idx_entry_payload, dict) and isinstance(idx_entry_payload.get('map'), dict):
        safe_payload = server.build_idx_entry_payload(idx_entry_payload)
        used_tokens = server._collect_message_idx_tokens([entry.get('steps') or [], entry.get('displaySteps') or []])
        safe_payload = server._subset_idx_entry_payload(safe_payload, used_tokens) if used_tokens else {'map': {}, 'list': []}
        if safe_payload.get('map'):
            merged_meta['idxEntry'] = safe_payload
    record.meta_payload = server.json_dumps_safe(merged_meta if merged_meta else raw_meta)
    record.client_created_at = entry.get('createdAt')
    record.conversation_id = conversation_id
    db.session.add(record)
    db.session.commit()
    return (jsonify({'entry': server.serialize_preview_entry(record)}), 201)

@ai_chat_bp.route('/api/ai/previews', methods=['DELETE'])
@token_required
def clear_ai_previews(current_user):
    import server
    conversation_id = server.normalize_conversation_id(request.args.get('conversationId'))
    deleted = AIPreviewHistory.query.filter_by(user_id=current_user.id, conversation_id=conversation_id).delete()
    db.session.commit()
    return jsonify({'deleted': deleted})

@ai_chat_bp.route('/api/upload', methods=['POST'])
@token_required
def upload_file(current_user):
    import server
    if 'file' not in request.files:
        return (jsonify({'error': 'No file part'}), 400)
    file = request.files['file']
    if file.filename == '':
        return (jsonify({'error': 'No selected file'}), 400)
    if file:
        original_name = secure_filename(file.filename)
        if not server.allowed_file(original_name):
            return (jsonify({'error': 'Unsupported file type. Only image uploads are supported.'}), 400)
        if not original_name.lower().endswith(('.png', '.jpg', '.jpeg', '.bmp')):
            return (jsonify({'error': 'Only image uploads are supported.'}), 400)
        ext = os.path.splitext(original_name)[1].lower() or '.png'
        stored_name = f'{uuid.uuid4().hex}{ext}'
        filepath = os.path.join(server.UPLOAD_FOLDER, stored_name)
        file.save(filepath)
        response_text = f"File '{original_name}' uploaded successfully."
        structured_data = None
        slot_acquired = False
        active_info = None
        try:
            client_id = server.get_client_identifier()
            if not server.consume_rate_limit(None, client_id=client_id, bucket_suffix='upload'):
                return server.rate_limit_response()
            slot_acquired, active_info = server.acquire_ai_generation_slot(current_user)
            if not slot_acquired:
                return (jsonify({'error': 'ai_busy', 'message': server._default_ai_busy_message(active_info)}), 429)
            detected_text, scenario = server.ai_engine.extract_image_context(filepath)
            image_payload = server.encode_image_to_data_url(filepath)
            _, idx_entry = server.issue_idx_token()
            raw_steps = server.generate_llm_sequence(detected_text, scenario=scenario, image_data_url=image_payload, idx_entry=idx_entry)
            test_case_steps = server.convert_raw_steps_to_generated(raw_steps, idx_entry)
            if test_case_steps:
                response_text += f"\n\nProcessed image '{original_name}'. I detected a signaling flow and converted it to a test case."
                structured_data = {'intent': 'test_case', 'test_case_steps': test_case_steps}
            else:
                response_text += '\n\nCould not extract a valid flow from the image.'
        finally:
            if slot_acquired:
                server.release_ai_generation_slot()
            try:
                os.remove(filepath)
            except OSError:
                pass
        return jsonify({'response': response_text, 'data': structured_data})

@ai_chat_bp.route('/api/optimize', methods=['POST'])
@token_required
def optimize(current_user):
    import server
    data = request.get_json(silent=True) or {}
    case_data = data.get('case_data')
    if not case_data:
        return (jsonify({'error': 'No case data provided'}), 400)
    if isinstance(case_data, list):
        case_data = {'items': case_data}
    optimize_max_items = max(0, int(server._get_app_setting_int('OPTIMIZE_MAX_ITEMS', 2000)))
    if optimize_max_items > 0 and isinstance(case_data, dict):
        items = case_data.get('items')
        if isinstance(items, list) and len(items) > optimize_max_items:
            return (jsonify({'error': 'too_many_items', 'message': f'Max {optimize_max_items} items supported.'}), 400)
    result = server.ai_engine.optimize_ie(case_data)
    response_text = 'Optimization analysis complete.'
    if result['suggestions']:
        response_text += f" Found {len(result['suggestions'])} suggestions."
        for sug in result['suggestions']:
            keys = ', '.join(sug['overrides'].keys())
            response_text += f"\n- {sug['message_id']}: Check {keys}"
    else:
        response_text += ' No inconsistencies found.'
    return jsonify({'response': response_text, 'data': {'optimization_result': result}})

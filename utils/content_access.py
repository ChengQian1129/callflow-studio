"""Resource-scoped Ericsson boundary; ordinary application access is unchanged."""
from datetime import datetime, timezone
from functools import lru_cache
from pathlib import Path
import hashlib
import json
import math
import re
import posixpath
from flask import current_app, g, jsonify, request, has_app_context, has_request_context, send_file, Response
from sqlalchemy import event, inspect, select
from sqlalchemy.orm import Session, defer
from sqlalchemy.exc import SQLAlchemyError
from database import ContentGrant, PublicCaseRelease, PublicCaseOperationDetail, ProtectedCaseAlias, MaterialRestriction, TestCase, ChatMessageLog, AIPreviewHistory, AIConversation, User, db
from scripts.shared_case_bundle import read_catalog, read_valid_bundle, select_bundle
from utils.auth_helpers import resolve_optional_user, set_read_session
from utils.shared_case_revisions import latest_revision, project_revision, released_aliases, revision_operation, revision_pcap
READ = 'ericsson.case.read_source'
EXPORT = 'ericsson.material.export'
EXTERNAL_AI = 'ericsson.material.external_ai'
OPERATION_DETAIL = 'ericsson.case.operation_detail'
CAPABILITIES = frozenset({READ, EXPORT, EXTERNAL_AI, OPERATION_DETAIL})
ROOT = Path(__file__).resolve().parents[1]
_package_cache = None
_shared_public_projection_cache = {}
_release_validation_cache = {}
_shared_bundle_selection_cache = {}
_VONR_CASE_ID = 'vonr-two-ue-voice-call'
_VONR_CASE_TITLE = '5G VoNR voice call between two UEs'

def _shared_projection_root():
    """Locate a complete bundle whose Case identities still match the catalog."""
    configured = current_app.config.get('SHARED_PROJECTION_DIR') if has_app_context() else None
    catalog_path = current_app.config.get('SHARED_CASE_CATALOG_PATH') if has_app_context() else None
    catalog_file = Path(catalog_path) if catalog_path else ROOT / 'outputs' / 'case-catalog-current.json'
    try:
        catalog_stat = catalog_file.stat()
    except OSError:
        return None
    candidates = [Path(configured).resolve()] if configured else [path for path in (ROOT / 'outputs').glob('shared-case-projections-current-*') if path.is_dir()]
    index_signature = []
    for path in sorted(candidates, key=str):
        try:
            stat = (path / 'index.json').stat()
            index_signature.append((str(path.resolve()), stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns))
        except OSError:
            index_signature.append((str(path.resolve()), None))
    cache_key = (str(catalog_file.resolve()), catalog_stat.st_size, catalog_stat.st_mtime_ns, catalog_stat.st_ctime_ns, tuple(index_signature))
    if cache_key in _shared_bundle_selection_cache:
        return _shared_bundle_selection_cache[cache_key]
    catalog = read_catalog(catalog_file)
    if catalog is None:
        return None
    if configured:
        path = candidates[0]
        selected = path if path.is_dir() and read_valid_bundle(path, catalog) is not None else None
    else:
        selected = select_bundle(ROOT / 'outputs', catalog)
    _shared_bundle_selection_cache.clear()
    _shared_bundle_selection_cache[cache_key] = selected
    return selected

def _shared_projection_index():
    root = _shared_projection_root()
    if root is None:
        return (None, {})
    try:
        data = json.loads((root / 'index.json').read_text(encoding='utf-8'))
        rows = {str(row.get('canonical_id')): row for row in data.get('cases', []) if isinstance(row, dict) and isinstance(row.get('canonical_id'), str)}
        return (root, rows)
    except (OSError, ValueError, TypeError, AttributeError):
        return (root, {})

def _shared_digest(value):
    return hashlib.sha256(json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(',', ':')).encode('utf-8')).hexdigest()

def _shared_candidate_row(public_id):
    root, rows = _shared_projection_index()
    row = rows.get(str(public_id))
    if not row or row.get('projection') in (None, 'not_generated'):
        return (None, None)
    return (root, row)

def _shared_candidate_projection(public_id):
    root, row = _shared_candidate_row(public_id)
    if root is None or row is None:
        return (None, None)
    relative = row.get('projection')
    if not isinstance(relative, str) or Path(relative).is_absolute() or '..' in Path(relative).parts:
        return (None, None)
    path = (root / relative).resolve()
    if not str(path).startswith(str((root / 'shared').resolve())) or not path.is_file():
        return (None, None)
    try:
        projection = json.loads(path.read_text(encoding='utf-8'))
    except (OSError, ValueError, TypeError):
        return (None, None)
    if not isinstance(projection, dict) or projection.get('canonical_id') != public_id:
        return (None, None)
    if _shared_digest(projection) != row.get('projection_sha256'):
        return (None, None)
    return (row, projection)

def _shared_candidate_source_name(public_id):
    """Read source aliases only in the server-side protected lookup."""
    try:
        catalog = json.loads((ROOT / 'outputs' / 'case-catalog-current.json').read_text(encoding='utf-8'))
        for row in catalog.get('cases', []):
            if row.get('canonical_id') == public_id:
                return row.get('source_name')
    except (OSError, ValueError, TypeError, AttributeError):
        return None
    return None

def _with_operation_detail_refs(item, action_ids):
    """Add server-derived availability without including protected content."""
    content = item['content']
    operations = content.get('operations')
    if not isinstance(operations, list) or not operations or (not all((isinstance(operation, dict) for operation in operations))):
        return item
    return {**item, 'content': {**content, 'operations': [{**{key: value for key, value in operation.items() if key != 'hasSourceDetail'}, **({'hasSourceDetail': True} if operation.get('id') in action_ids else {})} for operation in operations]}}

def _shared_candidate_public_projection(public_id):
    """Convert an internal reader projection to the public-style reader shape.

    This serializer intentionally contains no source identity, capture URL,
    evidence locator, command, result assertion or source-step field. The
    protected overlay remains a separate resource.
    """
    root, candidate_row = _shared_candidate_row(public_id)
    if root is None or candidate_row is None:
        return None
    cache_key = (str(root), str(public_id), candidate_row.get('projection_sha256'))
    if cache_key in _shared_public_projection_cache:
        return _shared_public_projection_cache[cache_key]
    row, projection = _shared_candidate_projection(public_id)
    if row is None or projection is None:
        return None
    from utils.capture_reading import reading_metadata
    public_ids = {step.get('id'): f'{public_id}-step-{index + 1}' for index, step in enumerate((step for step in projection.get('timeline', []) if isinstance(step, dict) and step.get('type') == 'message'))}
    public_steps = []
    operations = []
    protected_action_ids = {item.get('id') for item in projection.get('operation_detail_refs', []) if isinstance(item, dict) and isinstance(item.get('id'), str)}
    for position, step in enumerate(projection.get('timeline') or []):
        if not isinstance(step, dict):
            continue
        if step.get('type') == 'message':
            capture = step.get('capture') if isinstance(step.get('capture'), dict) else {}
            fields = capture.get('fields') if isinstance(capture.get('fields'), list) else []
            message_id = f'm{len(public_steps) + 1}'
            safe_capture = {'captureId': str(public_id), 'messageIds': [message_id], 'frames': [value for value in capture.get('frames', []) if type(value) is int and value > 0], 'relativeTime': capture.get('relativeTime') if type(capture.get('relativeTime')) in (int, float) else None, 'fields': fields, 'transport': str(capture.get('transport') or ''), 'srcIp': str(capture.get('srcIp') or ''), 'dstIp': str(capture.get('dstIp') or ''), 'srcPort': str(capture.get('srcPort') or ''), 'dstPort': str(capture.get('dstPort') or ''), 'mappingStatus': str(capture.get('mappingStatus') or 'audited'), 'warnings': [], 'pcapSha256': capture.get('pcapSha256') or '', **reading_metadata(capture, public_ids)}
            if capture.get('encapsulation') is not None:
                safe_capture['encapsulation'] = str(capture['encapsulation'])
            if capture.get('via') is not None:
                safe_capture['via'] = str(capture['via'])
            folded_nas = capture.get('foldedNas')
            if step.get('protocol') == 'S1AP' and isinstance(folded_nas, dict) and (folded_nas.get('direction') in ('uplink', 'downlink')) and isinstance(folded_nas.get('messageName'), str) and isinstance(folded_nas.get('nodes'), list) and (len(folded_nas['nodes']) == 3) and all((isinstance(node, str) and node.strip() for node in folded_nas['nodes'])) and (type(folded_nas.get('frame')) is int) and (folded_nas['frame'] in safe_capture['frames']):
                safe_capture['foldedNas'] = {'messageName': folded_nas['messageName'], 'direction': folded_nas['direction'], 'nodes': folded_nas['nodes'], 'frame': folded_nas['frame'], 'projectionVerified': True}
            public_steps.append({'id': f'{public_id}-step-{len(public_steps) + 1}', 'type': 'message', 'stepNumber': int(step.get('stepNumber') or position + 1), 'protocol': str(step.get('protocol') or 'Message'), 'messageName': str(step.get('messageName') or 'Captured message'), 'source': str(step.get('source') or 'Node'), 'target': str(step.get('target') or 'Node'), 'direction': step.get('direction') if step.get('direction') in ('uplink', 'downlink') else 'uplink', **({'background': True} if step.get('background') is True else {}), 'capture': safe_capture})
        elif step.get('type') == 'generic' and isinstance(step.get('operation'), dict):
            operation = step['operation']
            kind = operation.get('kind') if operation.get('kind') in ('action', 'configuration', 'wait') else 'action'
            payload = operation.get('payloadFlow')
            payload_flow = None
            if isinstance(payload, dict) and payload.get('direction') in ('UL', 'DL') and (type(payload.get('packetCount')) is int) and (payload['packetCount'] >= 0) and isinstance(payload.get('path'), list) and (len(payload['path']) >= 2) and all((isinstance(node, str) and node.strip() for node in payload['path'])):
                payload_flow = {'direction': payload['direction'], 'packetCount': payload['packetCount'], 'path': payload['path']}
            source_title = step.get('title')
            operation_id = step.get('id')
            if payload_flow and isinstance(source_title, str) and source_title.startswith('FTP ') and public_operation_text_is_safe(source_title):
                public_title = source_title
            elif payload_flow:
                public_title = f"{payload_flow['direction']} payload · {payload_flow['packetCount']:,} packets"
            else:
                public_title = {'action': 'Action', 'configuration': 'Configuration', 'wait': 'Wait'}[kind]
                if operation_id not in protected_action_ids:
                    receipt_title = _native_udp_receipt_title(step) or _continuous_udp_receipt_title(step) or _ftp_receipt_completion_title(step)
                    if receipt_title and public_operation_text_is_safe(receipt_title):
                        public_title = receipt_title
            item = {'id': str(operation_id or f'op-{public_id}-{position}'), 'kind': kind, 'title': public_title, 'position': position}
            if operation_id in protected_action_ids:
                item['hasSourceDetail'] = True
            if operation.get('target'):
                item['target'] = str(operation['target'])
            description = operation.get('description')
            if isinstance(description, str) and public_operation_text_is_safe(description):
                item['description'] = description
            children = step.get('children')
            if isinstance(children, list) and all((_valid_public_ie(node) for node in children)):
                item['children'] = children
            if payload_flow:
                item['payloadFlow'] = payload_flow
            operations.append(item)
    content = {'description': 'Captured signaling flow with the recorded message fields and application paths.', 'steps': public_steps}
    nodes = projection.get('nodes')
    if isinstance(nodes, list) and nodes and all((isinstance(node, str) and node.strip() for node in nodes)):
        content['nodes'] = list(dict.fromkeys(nodes))
    if operations:
        content['operations'] = operations
    if not public_steps:
        return None
    result = {'id': public_id, 'title': row.get('display_title') or public_id, 'content': content}
    _shared_public_projection_cache[cache_key] = result
    return result

def _native_udp_receipt_title(step):
    """Name an actual source-bound endpoint event, never a vendor operation."""
    operation = step.get('operation', {})
    if operation.get('provenance') != 'implementation':
        return None
    roots = [node for node in step.get('children', []) if isinstance(node, dict) and node.get('type') == 'container' and (node.get('label') == 'Native UDP endpoint record')]
    if len(roots) != 1:
        return None
    fields = roots[0].get('children', [])

    def unique(nodes, label, kind='leaf'):
        matches = [node for node in nodes if node.get('label') == label and node.get('type') == kind]
        return matches[0] if len(matches) == 1 else {}
    role = unique(fields, 'role').get('value')
    direction = unique(fields, 'direction').get('value')
    source_step = unique(fields, 'source_step').get('value')
    original = unique(fields, 'endpoint_record', 'container').get('children', [])
    event = unique(original, 'event').get('value')
    if not isinstance(role, str) or not re.fullmatch('(?:UE|AppServer)(?:#[1-9][0-9]*)?', role) or operation.get('target') != role or (direction not in ('uplink', 'downlink')) or (event not in ('sent', 'received')) or (not isinstance(source_step, str)) or (not re.fullmatch('[1-9][0-9]*', source_step)) or (unique(original, 'source_step').get('value') != source_step):
        return None
    return f'{role} {event} {direction} UDP'

def _ftp_receipt_completion_title(step):
    """Keep validated local FTP completion names; source operation titles stay protected."""
    operation = step.get('operation') if isinstance(step, dict) else None
    if not isinstance(operation, dict) or operation.get('provenance') != 'implementation':
        return None
    children = step.get('children')
    if not isinstance(children, list):
        return None
    receipts = [node for node in children if isinstance(node, dict) and node.get('type') == 'container' and (node.get('label') == 'FTP application receipt')]
    if len(receipts) != 1 or not isinstance(receipts[0].get('children'), list):
        return None
    leaves = [node for node in receipts[0]['children'] if isinstance(node, dict) and node.get('type') == 'leaf']
    values = {node.get('label'): node.get('value') for node in leaves}
    if len(values) != len(leaves):
        return None
    if values.get('application_type') != 'FTP' or values.get('phase') != 'completed' or values.get('operation') not in ('GET', 'PUT') or (values.get('role') != 'UE') or (not isinstance(values.get('source_step'), str)) or (not values['source_step'].isdigit()) or (not isinstance(values.get('file_path'), str)) or (not values['file_path'].strip()):
        return None
    direction = 'download' if values['operation'] == 'GET' else 'upload'
    title = f"FTP {direction} complete · {values['file_path']}"
    return title if step.get('title') == title else None

def _continuous_udp_receipt_title(step):
    """Name local continuous-UDP lifecycle records without exposing source operations."""
    operation = step.get('operation') if isinstance(step, dict) else None
    if not isinstance(operation, dict) or operation.get('provenance') != 'implementation':
        return None
    children = step.get('children')
    if not isinstance(children, list):
        return None
    receipts = [node for node in children if isinstance(node, dict) and node.get('type') == 'container' and (node.get('label') == 'UDP application receipt')]
    if len(receipts) != 1:
        return None
    fields = receipts[0].get('children')
    if not isinstance(fields, list):
        return None
    values = {node.get('label'): node.get('value') for node in fields if isinstance(node, dict) and node.get('type') == 'leaf'}
    action = values.get('action')
    if action not in ('started', 'stopped') or not isinstance(values.get('source_step'), str) or (not values['source_step'].isdigit()) or (not isinstance(values.get('source_role'), str)) or (not isinstance(values.get('destination_role'), str)) or (not any((isinstance(node, dict) and node.get('type') == 'container' and (node.get('label') == 'continuous_payload') for node in fields))):
        return None
    return f'Continuous UDP payload {action}'

def _shared_candidate_catalog_source_rows():
    """Read internal Case aliases; callers return only canonical IDs and readable titles."""
    try:
        catalog_path = current_app.config.get('SHARED_CASE_CATALOG_PATH') if has_app_context() else None
        catalog = json.loads((Path(catalog_path) if catalog_path else ROOT / 'outputs' / 'case-catalog-current.json').read_text(encoding='utf-8'))
        return [row for row in catalog.get('cases', []) if isinstance(row, dict)]
    except (OSError, ValueError, TypeError, AttributeError):
        return []

def _shared_candidate_public_catalog(query=''):
    """Return compact shared Case rows without materializing every timeline."""
    _, rows = _shared_projection_index()
    normalized = str(query or '').strip().casefold()
    alias_matches = {str(row.get('canonical_id') or '') for row in _shared_candidate_catalog_source_rows() if normalized and normalized in str(row.get('source_name') or '').casefold()} if normalized else set()
    result = []
    for public_id, row in sorted(rows.items()):
        if row.get('projection') in (None, 'not_generated'):
            continue
        title = row.get('display_title')
        if not isinstance(title, str) or not title.strip() or (normalized and normalized not in title.casefold() and (public_id not in alias_matches)):
            continue
        result.append({'id': public_id, 'title': title})
    return result

def _released_alias_public_catalog(query=''):
    """Resolve protected source aliases to public Case cards without returning the alias."""
    normalized = str(query or '').strip().casefold()
    if not normalized:
        return []
    result = {}
    for release in _published_release_rows().all():
        if not any((normalized in alias['source_name'].casefold() for alias in released_aliases(release))):
            continue
        item = reviewed_public_projection(release, summary=True)
        if item:
            result[item['id']] = {'id': item['id'], 'title': item['title']}
    return list(result.values())

def _shared_candidate_operation_detail(public_id, public_action_id):
    root, row = _shared_candidate_row(public_id)
    if root is None or row is None:
        return None
    overlay_path = (root / 'protected-operation-overlays' / f'{public_id}.json').resolve()
    if not str(overlay_path).startswith(str((root / 'protected-operation-overlays').resolve())) or not overlay_path.is_file():
        return None
    try:
        overlay = json.loads(overlay_path.read_text(encoding='utf-8'))
    except (OSError, ValueError, TypeError):
        return None
    if overlay.get('canonical_id') != public_id or overlay.get('overlay_sha256') != row.get('overlay_sha256') or (not isinstance(overlay.get('source_steps'), list)) or (_shared_digest(overlay['source_steps']) != overlay.get('overlay_sha256')) or (overlay.get('source_binding') != row.get('lineage')):
        return None
    match = re.fullmatch('op-[A-Za-z0-9_-]+-step-(\\d+)', str(public_action_id))
    if not match:
        return None
    source_step = int(match.group(1))
    detail = next((step for step in overlay.get('source_steps', []) if isinstance(step, dict) and step.get('original_step') == source_step), None)
    if not isinstance(detail, dict):
        return None
    binding = overlay.get('source_binding') if isinstance(overlay.get('source_binding'), dict) else {}
    return {'source_step': source_step, 'source_object_id': binding.get('source_object_id'), 'source_member_sha256': binding.get('source_member_sha256'), 'detail': detail}

def _shared_candidate_source_pcap(public_id, capture_id, *, frame_map=False):
    return None

def _vonr_bundle_root():
    configured = current_app.config.get('VONR_SHARED_CASE_DIR') if has_app_context() else None
    root = Path(configured).resolve() if configured else ROOT / 'outputs' / 'vonr-shared-case-current'
    return root if root.is_dir() and (root / 'index.json').is_file() else None

def _vonr_bundle_file(name_key, digest_key):
    root = _vonr_bundle_root()
    if root is None:
        return None
    try:
        index = json.loads((root / 'index.json').read_text(encoding='utf-8'))
        filename = index.get(name_key)
        if not isinstance(filename, str) or Path(filename).name != filename:
            return None
        path = root / filename
        value = json.loads(path.read_text(encoding='utf-8'))
        if not isinstance(value, dict) or _shared_digest(value) != index.get(digest_key):
            return None
        return (index, value)
    except (OSError, ValueError, TypeError, AttributeError):
        return None

def _vonr_public_case():
    bundle = _vonr_bundle_file('shared_file', 'shared_sha256')
    if bundle is None:
        return None
    index, item = bundle
    if index.get('canonical_id') != _VONR_CASE_ID or index.get('title') != _VONR_CASE_TITLE or item.get('id') != _VONR_CASE_ID or (item.get('title') != _VONR_CASE_TITLE) or (not isinstance(item.get('content'), dict)) or (not isinstance(item['content'].get('steps'), list)) or (not item['content']['steps']) or (not public_value_text_is_safe({'title': item['title'], 'content': item['content'], 'source_name': _vonr_source_name()})):
        return None
    overlay = _vonr_protected_overlay()
    action_ids = {operation.get('id') for operation in (overlay or {}).get('operation_details', []) if isinstance(operation, dict)}
    return _with_operation_detail_refs(item, action_ids)

def _vonr_capture_map():
    bundle = _vonr_bundle_file('capture_map_file', 'capture_map_sha256')
    if bundle is None:
        return None
    index, mapping = bundle
    if index.get('canonical_id') != _VONR_CASE_ID or mapping.get('canonical_id') != _VONR_CASE_ID or (not isinstance(mapping.get('captures'), dict)) or (not isinstance(mapping.get('messages'), dict)):
        return None
    return mapping

def _vonr_protected_overlay():
    root = _vonr_bundle_root()
    if root is None:
        return None
    try:
        index = json.loads((root / 'source-index.json').read_text(encoding='utf-8'))
        filename = index.get('protected_operations_file')
        if not isinstance(filename, str) or Path(filename).name != filename:
            return None
        overlay = json.loads((root / filename).read_text(encoding='utf-8'))
    except (OSError, ValueError, TypeError, AttributeError):
        return None
    expected = overlay.get('overlay_sha256')
    payload = {key: value for key, value in overlay.items() if key != 'overlay_sha256'}
    if index.get('canonical_id') != _VONR_CASE_ID or overlay.get('canonical_id') != _VONR_CASE_ID or (not isinstance(expected, str)) or (_shared_digest(payload) != expected) or (_shared_digest(overlay) != index.get('protected_operations_sha256')) or (not isinstance(overlay.get('operation_details'), list)):
        return None
    return overlay

def _vonr_source_name():
    """Read a server-side search alias without returning source metadata."""
    root = _vonr_bundle_root()
    if root is None:
        return None
    try:
        index = json.loads((root / 'source-index.json').read_text(encoding='utf-8'))
        source_name = index.get('source_case_name')
        return source_name if isinstance(source_name, str) and source_name else None
    except (OSError, ValueError, TypeError):
        return None

def _vonr_public_catalog(query=''):
    item = _vonr_public_case()
    normalized = str(query or '').strip().casefold()
    if item is None or (normalized and normalized not in item['title'].casefold() and (normalized not in str(_vonr_source_name() or '').casefold())):
        return []
    return [{'id': item['id'], 'title': item['title']}]

def _published_release_rows():
    return PublicCaseRelease.query.filter(PublicCaseRelease.public_id != _VONR_CASE_ID, PublicCaseRelease.revoked_at.is_(None))

def published_shared_cases():
    """Enumerate the same published Cases that canonical Explore links open."""
    if (item := _vonr_public_case()):
        yield item
    for release in _published_release_rows().order_by(PublicCaseRelease.public_id):
        if (item := reviewed_public_projection(release)):
            yield item

def now():
    return datetime.now(timezone.utc).replace(tzinfo=None)

def package_scope():
    """Pin grants to actual installed bytes, never a caller-supplied package ID."""
    global _package_cache
    manifest_path = Path(current_app.config.get('CONTENT_PACKAGE_MANIFEST', ROOT / 'content-package.json'))
    manifest = json.loads(manifest_path.read_text(encoding='utf-8'))
    digest = manifest['sha256']
    if not isinstance(digest, str) or not re.fullmatch('[a-f0-9]{64}', digest):
        raise ValueError('invalid_package')
    archive = (manifest_path.parent / manifest['archive']).resolve(strict=True)
    stat = archive.stat()
    key = (str(archive), stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns, digest)
    if _package_cache != key:
        with archive.open('rb') as stream:
            if hashlib.file_digest(stream, 'sha256').hexdigest() != digest:
                raise ValueError('package_changed')
        _package_cache = key
    return 'aat-predefined:sha256:' + digest

def capabilities_for(user, scope):
    if user is None or not user.is_verified:
        return frozenset()
    rows = ContentGrant.query.filter(ContentGrant.user_id == user.id, ContentGrant.package_scope == scope, ContentGrant.revoked_at.is_(None), ContentGrant.expires_at > now()).all()
    return frozenset((row.capability for row in rows if row.granted_by and row.eligibility_reference))

def material_access(user, capability=READ):
    try:
        caps = capabilities_for(user, package_scope())
        return READ in caps and capability in caps
    except (OSError, ValueError, KeyError, TypeError, SQLAlchemyError):
        db.session.rollback()
        return False

def operation_detail_access(user, public_case_id=None, public_action_id=None):
    """Authorize the protected operation overlay without changing the shared Case."""
    if user is None:
        return False
    try:
        if not material_access(user, OPERATION_DETAIL):
            return False
        if public_case_id is None and public_action_id is None:
            return True
        if public_case_id is not None:
            release = db.session.get(PublicCaseRelease, str(public_case_id))
            revision = latest_revision(str(public_case_id)) if release else None
            if revision:
                if public_action_id is None:
                    item = project_revision(release, revision)
                    return item is not None and any((op.get('hasSourceDetail') for op in item['content'].get('operations', [])))
                return revision_operation(release, revision, str(public_action_id)) is not None
        query = PublicCaseOperationDetail.query.filter_by(revoked_at=None)
        if public_case_id is not None:
            query = query.filter_by(public_case_id=str(public_case_id))
        if public_action_id is not None:
            query = query.filter_by(public_action_id=str(public_action_id))
        row = query.first()
        return row is not None and row.package_scope == package_scope()
    except (OSError, ValueError, KeyError, TypeError, SQLAlchemyError):
        db.session.rollback()
        return False

def material_job_authorized(job):
    """Queued AI work must recheck the submitting principal before processing."""
    if job.get('material_required') is False:
        return True
    try:
        if not current_app.config.get('CONTENT_AI_PROVIDER_APPROVED', False):
            return False
        if job.get('material_scope') != package_scope():
            return False
        user_id = job.get('material_user_id')
        if not isinstance(user_id, int):
            return False
        return material_access(db.session.get(User, user_id), EXTERNAL_AI)
    except (OSError, ValueError, KeyError, TypeError, SQLAlchemyError):
        db.session.rollback()
        return False

def unavailable(status=404):
    return (jsonify({'available': False, 'message': 'Content is unavailable'}), status)

def source_payload(value, resolve_captures=True):
    """Find explicit source lineage; prose and names are not provenance."""
    return _source_payload(value, set() if resolve_captures else None)

def _source_payload(value, checked_captures):
    if isinstance(value, str):
        text = value.strip()
        if text.startswith(('{', '[')):
            try:
                return _source_payload(json.loads(text), checked_captures)
            except (ValueError, TypeError):
                pass
        return False
    if isinstance(value, list):
        return any((_source_payload(item, checked_captures) for item in value))
    if not isinstance(value, dict):
        return False
    origin_keys = {'source_object_id', 'sourceObjectId', 'source_member_sha256', 'vendor_operations', 'source_case_refs', 'sourceCaseRefs', 'training_scope', 'trainingScope', 'ericsson_restricted', 'material_scope'}
    if any((value.get(key) for key in origin_keys)):
        return True
    if value.get('trainingCase'):
        return True
    capture_ids = [value[key] for key in ('captureId', 'capture_id') if value.get(key)]
    capture = value.get('capture')
    if isinstance(capture, dict) and capture.get('captureId'):
        capture_ids.append(capture['captureId'])
    for step in value.get('sequence', []) if isinstance(value.get('sequence'), list) else []:
        reference = step.get('capture') if isinstance(step, dict) else None
        if isinstance(reference, dict) and reference.get('captureId'):
            capture_ids.append(reference['captureId'])
    if checked_captures is not None:
        for identity in capture_ids:
            capture_id = str(identity)
            if capture_id not in checked_captures:
                if capture_restricted(capture_id):
                    return True
                checked_captures.add(capture_id)
    if value.get('classification') in ('ericsson_restricted', 'unreviewed'):
        return True
    for key in ('url', 'href', 'sourceUrl', 'source_url', 'downloadUrl', 'pcapUrl'):
        link = value.get(key)
        if isinstance(link, str) and link.startswith(('/api/aat/', '/api/procedures/aat-', '/api/lab/vonr/demo', '/protected/')):
            return True
    return any((_source_payload(item, checked_captures) for item in value.values()))

@lru_cache(maxsize=4)
def _training_capture_ids(trace, _signature):
    data = json.loads(trace.read_text(encoding='utf-8'))
    return frozenset((capture_id for step in data.get('steps', []) if isinstance(step, dict) and isinstance((capture := step.get('capture')), dict) and isinstance((capture_id := capture.get('captureId')), str)))

def capture_restricted(capture_id):
    if not re.fullmatch('[A-Za-z0-9_-]{1,160}', capture_id):
        return True
    if has_app_context() and restricted_resource('capture:' + capture_id):
        return True
    campaign = ROOT / 'outputs' / 'aat-ordered-campaign'
    if (campaign / 'lab-data' / 'captures' / capture_id).is_dir():
        return True
    trace = ROOT / 'lab-data' / 'vonr-demo.json'
    try:
        stat = trace.stat()
        signature = (stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns)
        if capture_id in _training_capture_ids(trace, signature):
            return True
    except FileNotFoundError:
        pass
    except (OSError, ValueError, TypeError, AttributeError, MemoryError):
        return True
    directory = ROOT / 'lab-data' / 'captures' / capture_id
    for filename in ('content-provenance.json', 'execution.json', 'procedure.json', 'flow-review.json', 'run.json', 'capture.json'):
        path = directory / filename
        if not path.exists():
            continue
        try:
            record = json.loads(path.read_text(encoding='utf-8'))
            if source_payload(record, resolve_captures=False):
                return True
        except (OSError, ValueError, TypeError):
            return True
    return False

def bind_source(resource_key):
    if not resource_key:
        return
    if not any((isinstance(row, MaterialRestriction) and row.resource_key == resource_key for row in db.session.new)) and db.session.get(MaterialRestriction, resource_key) is None:
        db.session.add(MaterialRestriction(resource_key=resource_key, package_scope=package_scope()))

def restricted_resource(resource_key, payload=None):
    try:
        bound = db.session.get(MaterialRestriction, resource_key) if resource_key else None
        pending = any((isinstance(row, MaterialRestriction) and row.resource_key == resource_key for row in db.session.new)) if resource_key else False
        return bound is not None or pending or source_payload(payload)
    except SQLAlchemyError:
        db.session.rollback()
        return source_payload(payload)

def case_restricted(case):
    return restricted_resource('case:' + str(case.id), case.content) or restricted_resource('conversation:' + str(case.user_id) + ':' + case.conversation_id)

def visible_case(case, user):
    return not case_restricted(case) or material_access(user)

@event.listens_for(Session, 'before_flush')
def preserve_material_lineage(session, flush_context, instances):
    """Bind managed derivatives in the same transaction as their content."""
    if not has_app_context() or not current_app.extensions.get('content_boundary'):
        return
    pending = session.info.setdefault('material_lineage', [])
    for row in list(session.new) + list(session.dirty):
        if not isinstance(row, (TestCase, ChatMessageLog, AIPreviewHistory, AIConversation)):
            continue
        state = inspect(row)
        fields = ('content', 'context_snapshot', 'preview_snapshot', 'message_data', 'steps', 'meta_payload', 'attachments', 'request_payload')
        payloads = [getattr(row, field, None) for field in fields]
        payloads += [old for field in fields if field in state.attrs for old in state.attrs[field].history.deleted]
        if state.persistent and state.modified:
            columns = [getattr(row.__table__.c, field) for field in fields if field in row.__table__.c]
            if columns:
                old = session.connection().execute(select(*columns).where(row.__table__.c.id == row.id)).first()
                if old:
                    payloads.extend(old)
        conversation = getattr(row, 'conversation_id', None)
        key = 'conversation:' + str(row.user_id) + ':' + str(conversation) if conversation else None
        with session.no_autoflush:
            restricted = source_payload(payloads) or (key and restricted_resource(key))
            if isinstance(row, TestCase) and row.id:
                restricted = restricted or restricted_resource('case:' + str(row.id))
            if isinstance(row, TestCase) and has_request_context():
                restricted = restricted or (request.path.startswith('/api/cases') and getattr(g, 'protected_content', False))
        if not restricted:
            continue
        if isinstance(row, TestCase) and row.is_public:
            raise ValueError('Restricted material cannot be published as an ordinary Case')
        if has_request_context() and (not material_access(resolve_optional_user())):
            raise ValueError('Content is unavailable')
        if key:
            bind_source(key)
        if isinstance(row, TestCase):
            pending.append(row)

@event.listens_for(Session, 'after_flush_postexec')
def bind_new_case_identity(session, flush_context):
    for row in session.info.pop('material_lineage', []):
        if row.id is not None:
            bind_source('case:' + str(row.id))

@event.listens_for(Session, 'after_rollback')
def discard_pending_lineage(session):
    session.info.pop('material_lineage', None)

def conversation_restricted(user, conversation_id):
    if user is None:
        return False
    conversation_id = str(conversation_id or '').strip()[:64] or 'default'
    key = 'conversation:' + str(user.id) + ':' + conversation_id
    if restricted_resource(key):
        return True
    cases = TestCase.query.filter_by(user_id=user.id, conversation_id=conversation_id).all()
    if any((case_restricted(case) for case in cases)):
        return True
    messages = ChatMessageLog.query.filter_by(user_id=user.id, conversation_id=conversation_id).all()
    previews = AIPreviewHistory.query.filter_by(user_id=user.id, conversation_id=conversation_id).all()
    fields = ('content', 'context_snapshot', 'preview_snapshot', 'message_data', 'steps', 'notes', 'meta_payload', 'attachments', 'attachment_summary', 'ie_suggestions', 'clarifying_questions', 'natural_language', 'intent', 'title', 'summary')
    return any((source_payload(getattr(row, field, None)) for row in messages + previews for field in fields))

def request_source_resource(path, payload, user):
    if path.startswith(('/api/aat/', '/api/procedures/aat-', '/lab-data/', '/demo-data/', '/outputs/', '/runtime_data/', '/design/')):
        return True
    if path.startswith('/protected/'):
        return True
    if path == '/api/lab/vonr/demo':
        return True
    match = re.match('/api/lab/(?:captures|runs)/([^/]+)', path)
    if match and capture_restricted(match[1]):
        return True
    match = re.match('/api/cases/(\\d+)(?:/|$)', path)
    if match:
        case = db.session.get(TestCase, int(match[1]))
        if case and case_restricted(case):
            return True
    if path and restricted_resource('path:' + path):
        return True
    conversation = payload.get('conversationId') or payload.get('conversation_id') if isinstance(payload, dict) else None
    conversation = conversation or request.args.get('conversationId') or request.args.get('conversation_id')
    if not conversation:
        match = re.match('/api/ai/conversations/([^/]+)', path)
        conversation = match[1] if match else None
    if not conversation and path in ('/api/ai/chat/history', '/api/ai/previews', '/api/ai/generate'):
        conversation = 'default'
    if conversation and conversation_restricted(user, str(conversation)):
        return True
    if path.startswith('/api/ai/') and request.args.get('conversationId'):
        if conversation_restricted(user, str(request.args['conversationId'])):
            return True
    if isinstance(payload, dict):
        for key, item in payload.items():
            if key in ('caseId', 'case_id') and str(item).isdecimal():
                case = db.session.get(TestCase, int(item))
                if case and case_restricted(case):
                    return True
            if isinstance(item, dict) and request_source_resource('', item, user):
                return True
            if isinstance(item, list) and any((request_source_resource('', part, user) for part in item if isinstance(part, dict))):
                return True
    return source_payload(payload)

def _legacy_capability(path):
    if request.method == 'POST' and path in ('/api/upload', '/api/ai/generate', '/api/optimize', '/api/messages/ai/enrich', '/api/messages/ai/ie-truth', '/api/admin/truth/review/jobs'):
        return EXTERNAL_AI
    if request.method == 'POST' and path.endswith('/ai-review'):
        return EXTERNAL_AI
    if path.endswith(('/pcap', '/source-pcap', '/source', '/export', '/download', '/derived', '/test-guide', '.pcap', '.pcapng', '.zip', '.tar', '.gz')) or any((part in path for part in ('/export/', '/artifacts/'))):
        return EXPORT
    return READ

def install_content_boundary(app):
    """Install once in every serving process, before caches/views are reached."""
    if app.extensions.get('content_boundary'):
        return
    app.extensions['content_boundary'] = True

    @app.before_request
    def authorize_legacy_content():
        path = request.path
        if chr(92) in path or posixpath.normpath(path) != path:
            g.protected_content = True
            return unavailable()
        if request.method == 'OPTIONS':
            return None
        if path.startswith('/api/public/') or path == '/api/content/access':
            return None
        if path.startswith('/api/auth/'):
            return None
        if path in ('/', '/index.html', '/favicon.ico', '/reset-password') or path.startswith(('/assets/', '/fonts/')):
            return None
        user = resolve_optional_user()
        payload = request.get_json(silent=True) if request.is_json else None
        if not request_source_resource(path, payload, user):
            return None
        g.protected_content = True
        if user is None:
            return unavailable(401)
        if not material_access(user, _legacy_capability(path)):
            current_app.logger.info('material_access_denied user_id=%s', user.id)
            return unavailable()
        if _legacy_capability(path) == EXTERNAL_AI and (not current_app.config.get('CONTENT_AI_PROVIDER_APPROVED', False)):
            return unavailable()
        g.content_user = user
        if isinstance(payload, dict):
            conversation = payload.get('conversationId') or payload.get('conversation_id')
            if conversation:
                bind_source('conversation:' + str(user.id) + ':' + str(conversation))
        if request.method not in ('GET', 'HEAD') and path.startswith('/api/cases'):
            data = request.get_json(silent=True)
            if isinstance(data, dict) and (data.get('is_public') is True or data.get('public') is True or data.get('visibility') == 'public'):
                return unavailable()
        return None

    @app.after_request
    def private_content(response):
        if response.is_json and response.status_code == 200 and (request.path in ('/api/lab/captures', '/api/lab/runs')):
            data = response.get_json()
            if isinstance(data, list):
                user = resolve_optional_user()
                data = [row for row in data if isinstance(row, dict) and (not capture_restricted(str(row.get('id') or row.get('capture_id') or '')) or material_access(user))]
                response.set_data(current_app.json.dumps(data))
                g.protected_content = True
        if getattr(g, 'protected_content', False) or request.path == '/api/content/access' or request.path in ('/api/cases', '/api/procedures/public', '/api/ai/conversations') or request.path.startswith('/api/public/'):
            response.headers['Cache-Control'] = 'private, no-store'
            response.vary.add('Authorization')
            response.vary.add('Cookie')
            response.headers.pop('ETag', None)
        return response

    @app.get('/api/content/access')
    def content_access_summary():
        user = resolve_optional_user()
        allowed = material_access(user) if user else False
        response = jsonify({'source_read': allowed, 'source_export': material_access(user, EXPORT) if allowed else False, 'operation_details': operation_detail_access(user) if allowed else False})
        token = request.headers.get('Authorization', '')
        if allowed and token.startswith('Bearer '):
            set_read_session(response, token.split(' ', 1)[1])
        elif not allowed:
            response.delete_cookie('callflow_session', path='/', httponly=True, samesite='Strict')
        return response

    @app.get('/api/public/cases')
    def public_cases():
        try:
            query = request.args.get('search', '').strip().casefold()
            releases = _published_release_rows().order_by(PublicCaseRelease.public_id)
            if query:
                releases = releases.options(defer(PublicCaseRelease.content))
            rows = releases.all()
            entries = [{'id': item['id'], 'title': item['title']} for row in rows if (item := reviewed_public_projection(row, summary=True)) is not None and (not query or query in item['title'].casefold())]
            entries.extend(_released_alias_public_catalog(query))
            entries.extend(_vonr_public_catalog(query))
            from utils.visio_source_cases import source_case_catalog
            recorded_ids = {item['id'] for item in entries}
            entries.extend((item for item in source_case_catalog(query) if item['id'] not in recorded_ids and db.session.get(PublicCaseRelease, item['id']) is None))
            unique_entries = {item['id']: item for item in entries}
            return jsonify({'cases': sorted(unique_entries.values(), key=lambda item: (item['title'].casefold(), item['id']))})
        except (SQLAlchemyError, ValueError, TypeError):
            db.session.rollback()
            return unavailable(503)

    @app.get('/api/cases/catalog')
    def shared_case_catalog():
        return public_cases()

    def read_shared_case(public_id):
        from utils.walkthrough_review import with_walkthrough_reviews
        if public_id == _VONR_CASE_ID:
            return with_walkthrough_reviews(_vonr_public_case())
        row = db.session.get(PublicCaseRelease, public_id)
        item = reviewed_public_projection(row) if row else None
        if row is None:
            from utils.visio_source_cases import source_case_detail
            item = source_case_detail(public_id)
            if item and 'recordedScenarios' in item:
                g.protected_content = True
        return with_walkthrough_reviews(item)
    app.extensions['read_shared_case'] = read_shared_case

    @app.get('/api/public/cases/<public_id>')
    def public_case(public_id):
        try:
            item = read_shared_case(public_id)
            if item and 'recordedScenarios' in item and (request.args.get('reading') == 'directory'):
                from utils.visio_source_cases import source_case_scene_directory
                item = source_case_scene_directory(item)
            return jsonify(item) if item else unavailable()
        except (SQLAlchemyError, ValueError, TypeError):
            db.session.rollback()
            return unavailable(503)

    @app.get('/api/cases/<public_id>')
    def shared_case(public_id):
        return public_case(public_id)

    @app.get('/api/cases/<public_id>/recordings/<recording_id>')
    def shared_case_recording(public_id, recording_id):
        from utils.visio_source_cases import source_case_recording
        item = source_case_recording(public_id, request.args.get('revision'), recording_id, authoring=request.args.get('view') == 'authoring')
        return jsonify(item) if item else unavailable()

    @app.get('/api/cases/<public_id>/actions/<public_action_id>/source-detail')
    @app.get('/api/public/cases/<public_id>/operations/<public_action_id>/source-detail')
    def public_case_operation_detail(public_id, public_action_id):
        """Load one original operation only for an explicit overlay grant."""
        g.protected_content = True
        user = resolve_optional_user()
        if not material_access(user, OPERATION_DETAIL):
            return unavailable()
        if public_id == _VONR_CASE_ID:
            shared = _vonr_public_case()
            action_ids = {operation.get('id') for operation in (shared or {}).get('content', {}).get('operations', [])}
            if public_action_id not in action_ids:
                return unavailable()
            overlay = _vonr_protected_overlay()
            detail = next((item for item in (overlay or {}).get('operation_details', []) if isinstance(item, dict) and item.get('id') == public_action_id), None)
            if detail is None:
                return unavailable()
            original = detail.get('original_step') if isinstance(detail.get('original_step'), dict) else {}
            response = jsonify({'id': public_action_id, 'detail': {'original_name': original.get('name'), 'source_step': detail.get('source_step'), 'source_parameters': original.get('original_parameters'), 'execution_result': original.get('flow_status'), 'strict_ie_status': original.get('strict_ie_status'), 'assertions': original.get('mandatory_ie_contract')}})
            response.headers['Cache-Control'] = 'private, no-store'
            response.headers['Vary'] = 'Authorization, Cookie'
            return response
        release = db.session.get(PublicCaseRelease, public_id)
        revision = latest_revision(public_id) if release else None
        if revision:
            detail = revision_operation(release, revision, public_action_id)
            if detail is None:
                return unavailable()
            response = jsonify(detail)
            response.headers['Cache-Control'] = 'private, no-store'
            response.headers['Vary'] = 'Authorization, Cookie'
            return response
        candidate = None if release is not None else _shared_candidate_public_projection(public_id)
        if candidate is not None:
            if not material_access(user, OPERATION_DETAIL):
                return unavailable()
            action_ids = {item['id'] for item in candidate.get('content', {}).get('operations', [])}
            if public_action_id not in action_ids:
                return unavailable()
            detail = _shared_candidate_operation_detail(public_id, public_action_id)
            if detail is None:
                return unavailable()
            response = jsonify({'id': public_action_id, **detail})
            response.headers['Cache-Control'] = 'private, no-store'
            response.headers['Vary'] = 'Authorization, Cookie'
            return response
        if not operation_detail_access(user, public_id, public_action_id):
            return unavailable()
        try:
            release = db.session.get(PublicCaseRelease, public_id)
            projection = reviewed_public_projection(release) if release else None
            action_ids = {item['id'] for item in (projection or {}).get('content', {}).get('operations', [])}
            if public_action_id not in action_ids:
                return unavailable()
            row = PublicCaseOperationDetail.query.filter_by(public_case_id=public_id, public_action_id=public_action_id, revoked_at=None).first()
            if not row or row.package_scope != package_scope():
                return unavailable()
            try:
                detail = json.loads(row.content)
            except (ValueError, TypeError):
                return unavailable()
            if not isinstance(detail, dict):
                return unavailable()
            payload = {'id': public_action_id, 'source_step': row.source_step_number, 'source_object_id': row.source_object_id, 'source_member_sha256': row.source_member_sha256, 'detail': detail}
            actual = hashlib.sha256(json.dumps(detail, ensure_ascii=False, sort_keys=True, separators=(',', ':')).encode('utf-8')).hexdigest()
            if actual != row.content_sha256:
                return unavailable()
            response = jsonify(payload)
            response.headers['Cache-Control'] = 'private, no-store'
            response.headers['Vary'] = 'Authorization, Cookie'
            return response
        except (SQLAlchemyError, ValueError, TypeError, KeyError):
            db.session.rollback()
            return unavailable()

    @app.get('/api/cases/<public_id>/captures/<capture_id>/messages/<message_id>')
    def shared_case_capture_message(public_id, capture_id, message_id):
        if request.args.get('revision'):
            from utils.visio_source_cases import source_case_recording_message
            item = source_case_recording_message(public_id, capture_id, message_id, request.args['revision'], request.args.get('recording'))
            return jsonify(item) if item else unavailable()
        if public_id != _VONR_CASE_ID or not re.fullmatch('recording-\\d{2}', capture_id) or (not re.fullmatch('message-\\d{4}', message_id)):
            return unavailable()
        mapping = _vonr_capture_map()
        binding = (mapping or {}).get('messages', {}).get(message_id)
        if not isinstance(binding, dict):
            return unavailable()
        capture = str(binding.get('capture') or '')
        source_message = str(binding.get('message') or '')
        if not re.fullmatch('[A-Za-z0-9_-]{1,160}', capture) or not re.fullmatch('[mr]\\d+', source_message):
            return unavailable()
        public_capture = (mapping or {}).get('captures', {}).get(capture_id)
        if not isinstance(public_capture, dict) or public_capture.get('capture') != capture:
            return unavailable()
        base = (ROOT / 'lab-data' / 'captures').resolve()
        path = (base / capture / 'messages' / f'{source_message}.json').resolve()
        if not path.is_relative_to(base) or not path.is_file():
            return unavailable()
        try:
            raw = path.read_bytes()
            if hashlib.sha256(raw).hexdigest() != binding.get('sha256'):
                return unavailable()
            message = json.loads(raw.decode('utf-8'))
            fields = message.get('fields') if isinstance(message, dict) else None
            if message.get('id') != source_message or not isinstance(fields, list):
                return unavailable()
        except (OSError, ValueError, TypeError, AttributeError):
            return unavailable()
        response = jsonify({'id': message_id, 'fields': fields})
        response.headers['Cache-Control'] = 'public, max-age=3600, immutable'
        return response

    @app.get('/api/cases/<public_id>/captures/<capture_id>/source-pcap')
    @app.get('/api/public/cases/<public_id>/captures/<capture_id>/source-pcap')
    def shared_case_source_pcap(public_id, capture_id):
        want_frame_map = request.args.get('frame-map') == '1'
        if public_id != _VONR_CASE_ID:
            release = db.session.get(PublicCaseRelease, public_id)
            revision = latest_revision(public_id) if release else None
            options = {'frame_map': True} if want_frame_map else {}
            pcap = revision_pcap(release, revision, capture_id, **options) if revision else None if release else _shared_candidate_source_pcap(public_id, capture_id, **options)
            review_capture = False
            if pcap is None and release is None:
                from utils.visio_source_cases import source_case_review_capture
                pcap = source_case_review_capture(public_id, capture_id, **options, revision=request.args.get('revision'), recording_id=request.args.get('recording'))
                review_capture = pcap is not None
            if pcap is None:
                return unavailable()
            response = jsonify(pcap) if want_frame_map else Response(pcap, mimetype='application/vnd.tcpdump.pcap')
            filename = f'{public_id}-frame-map.json' if want_frame_map else f'{public_id}.pcap'
            response.headers['Content-Disposition'] = f'attachment; filename="{filename}"'
            response.headers['Cache-Control'] = 'no-store' if release or review_capture else 'public, max-age=3600, immutable'
            return response
        if want_frame_map or not re.fullmatch('recording-\\d{2}', capture_id):
            return unavailable()
        mapping = _vonr_capture_map()
        binding = (mapping or {}).get('captures', {}).get(capture_id)
        if not isinstance(binding, dict):
            return unavailable()
        capture = str(binding.get('capture') or '')
        if not re.fullmatch('[A-Za-z0-9_-]{1,160}', capture) or binding.get('file') != 'signaling.pcap':
            return unavailable()
        base = (ROOT / 'lab-data' / 'captures').resolve()
        path = (base / capture / 'signaling.pcap').resolve()
        if not path.is_relative_to(base) or not path.is_file():
            return unavailable()
        try:
            if hashlib.sha256(path.read_bytes()).hexdigest() != binding.get('sha256'):
                return unavailable()
        except OSError:
            return unavailable()
        response = send_file(path, mimetype='application/vnd.tcpdump.pcap', as_attachment=True, download_name=f'{capture_id}.pcap')
        response.headers['Cache-Control'] = 'public, max-age=3600, immutable'
        return response

    @app.post('/api/aat/case-aliases')
    def protected_case_aliases():
        """Resolve exact source names without putting the query in access logs."""
        user = resolve_optional_user()
        if user is None:
            return unavailable(401)
        if not material_access(user):
            return unavailable()
        try:
            payload = request.get_json(silent=True)
            query = payload.get('search', '').strip().casefold() if isinstance(payload, dict) else ''
            result = {}
            for release in PublicCaseRelease.query.filter_by(revoked_at=None).all():
                if not any((not query or query in alias['source_name'].casefold() for alias in released_aliases(release))):
                    continue
                item = reviewed_public_projection(release)
                if not item:
                    continue
                result[release.public_id] = {'id': release.public_id, 'title': item['title']}
            if material_access(user) and query:
                for source_row in _shared_candidate_catalog_source_rows():
                    source_name = str(source_row.get('source_name') or '')
                    public_id = str(source_row.get('canonical_id') or '')
                    if db.session.get(PublicCaseRelease, public_id) is not None:
                        continue
                    if query and query not in source_name.casefold():
                        continue
                    item = _shared_candidate_public_projection(public_id)
                    if item:
                        result[public_id] = {'id': public_id, 'title': item['title']}
                source_name = _vonr_source_name()
                item = _vonr_public_case()
                if source_name and item and (query in source_name.casefold()):
                    result[item['id']] = {'id': item['id'], 'title': item['title']}
            response = jsonify({'aliases': list(result.values())})
            response.headers['Cache-Control'] = 'private, no-store'
            response.headers['Vary'] = 'Authorization, Cookie'
            return response
        except (SQLAlchemyError, ValueError, TypeError):
            db.session.rollback()
            return unavailable(503)

def reviewed_public_projection(row, *, summary=False):
    if not re.fullmatch('[A-Za-z0-9][A-Za-z0-9_-]{0,79}', str(row.public_id or '')) or str(row.public_id).startswith('TestCase.'):
        return None
    if row.revoked_at or not all((row.approved_by, row.approved_at, row.provenance_reference, row.release_basis)):
        return None
    revision = latest_revision(row.public_id)
    if revision:
        return project_revision(row, revision, summary=summary)
    if not isinstance(row.title, str) or not row.title.strip() or (not public_text_is_safe(row.title)):
        return None
    aliases = ProtectedCaseAlias.query.filter_by(public_case_id=row.public_id, package_scope=package_scope(), revoked_at=None).all()
    if not isinstance(row.content, str):
        return None
    cache_key = (hashlib.sha256(row.content.encode('utf-8')).hexdigest(), row.title, row.content_sha256)
    content = None
    valid = _release_validation_cache.get(cache_key)
    if valid is None:
        try:
            content = json.loads(row.content)
        except (ValueError, TypeError):
            return None
        payload = {'title': row.title, 'content': content}
        actual = hashlib.sha256(json.dumps(payload, ensure_ascii=False, sort_keys=True, separators=(',', ':')).encode('utf-8')).hexdigest()
        valid = actual == row.content_sha256 and valid_public_content(content) and public_value_text_is_safe(payload)
        if len(_release_validation_cache) >= 256:
            _release_validation_cache.pop(next(iter(_release_validation_cache)), None)
        _release_validation_cache[cache_key] = valid
    if not valid:
        return None
    if summary:
        return {'id': row.public_id, 'title': row.title}
    if content is None:
        content = json.loads(row.content)
    payload = {'title': row.title, 'content': content}
    action_ids = {operation.public_action_id for operation in PublicCaseOperationDetail.query.filter_by(public_case_id=row.public_id, package_scope=package_scope(), revoked_at=None).all()}
    return _with_operation_detail_refs({'id': row.public_id, **payload}, action_ids)

def valid_public_content(content):
    if not isinstance(content, dict) or set(content) - {'description', 'nodes', 'steps', 'operations'}:
        return False
    if not isinstance(content.get('description', ''), str):
        return False
    if not public_text_is_safe(content.get('description', '')):
        return False
    nodes = content.get('nodes')
    if nodes is not None and (not isinstance(nodes, list) or not nodes or (not all((isinstance(node, str) and node.strip() and public_text_is_safe(node) for node in nodes)))):
        return False
    steps = content.get('steps')
    if not isinstance(steps, list) or not steps:
        return False
    if not all((_valid_public_step(step) for step in steps)):
        return False
    operations = content.get('operations', [])
    if not isinstance(operations, list):
        return False
    seen = set()
    targets = {'UE', 'gNB', 'eNB', 'eNodeB', 'AMF', 'SMF', 'UPF', 'PCF', 'AUSF', 'UDM', 'UDR', 'NRF', 'NSSF', 'BSF', 'SEPP', 'SCP', 'MME', 'SGSN-MME', 'SGW', 'SGW-C', 'SGW-U', 'PGW', 'PGW-C', 'PGW-U', 'EPC', 'HSS', 'PCRF', 'RAN', 'AppServer', 'TestDriver', 'Node', 'Flow'}
    for operation in operations:
        if not isinstance(operation, dict):
            return False
        allowed_operation_keys = {'id', 'kind', 'title', 'target', 'description', 'position', 'children', 'payloadFlow'}
        if set(operation) - allowed_operation_keys:
            return False
        if 'children' in operation and (not isinstance(operation['children'], list) or not all((_valid_public_ie(node) for node in operation['children']))):
            return False
        payload = operation.get('payloadFlow')
        if payload is not None and (not isinstance(payload, dict) or set(payload) != {'direction', 'packetCount', 'path'} or payload.get('direction') not in ('UL', 'DL') or (type(payload.get('packetCount')) is not int) or (payload['packetCount'] < 0) or (not isinstance(payload.get('path'), list)) or (len(payload['path']) < 2) or (not all((isinstance(node, str) and node.strip() for node in payload['path'])))):
            return False
        if not isinstance(operation.get('id'), str) or not re.fullmatch('[A-Za-z0-9][A-Za-z0-9_-]{1,79}', operation['id']) or operation['id'] in seen or (operation.get('kind') not in ('action', 'configuration', 'wait')) or (not isinstance(operation.get('title'), str)) or (not operation['title'].strip()) or ('target' in operation and (not isinstance(operation['target'], str) or re.sub('#[1-9][0-9]*$', '', operation['target']) not in targets)) or (len(operation['title']) > 255) or (not public_operation_text_is_safe(operation['title'])) or ('description' in operation and (not isinstance(operation['description'], str) or len(operation['description']) > 500 or (not public_operation_text_is_safe(operation['description'])))) or (type(operation.get('position')) not in (int, float)) or (not math.isfinite(operation['position'])) or (not 0 <= operation['position'] <= len(steps) + len(operations)):
            return False
        seen.add(operation['id'])
    return True
_PUBLIC_CAPTURE_KEYS = {'captureId', 'messageIds', 'frames', 'relativeTime', 'fields', 'encapsulation', 'via', 'transport', 'srcIp', 'dstIp', 'srcPort', 'dstPort', 'mappingStatus', 'foldedNas', 'warnings', 'pcapSha256', 'nasPduSha256', 'readingFieldIds', 'sipDiagnostic'}
from utils.capture_reading import READING_METADATA_KEYS, valid_reading_metadata
_PUBLIC_CAPTURE_KEYS |= READING_METADATA_KEYS

def _valid_public_ie(node):
    """Validate a retained decoder tree without flattening or rewriting it."""
    if not isinstance(node, dict) or node.get('type') not in ('leaf', 'container'):
        return False
    if not isinstance(node.get('id'), str) or not node['id'].strip():
        return False
    if not isinstance(node.get('label'), str) or not node['label'].strip():
        return False
    if 'description' in node and (not isinstance(node['description'], str)):
        return False
    if node['type'] == 'leaf':
        if node.get('valueType') not in ('text', 'hex', 'enum', 'boolean', 'number'):
            return False
        if not isinstance(node.get('value'), (str, int, float, bool)) or (isinstance(node.get('value'), float) and (not math.isfinite(node['value']))):
            return False
        return True
    children = node.get('children')
    return isinstance(children, list) and all((_valid_public_ie(child) for child in children))

def _valid_public_capture(capture):
    if not isinstance(capture, dict) or set(capture) - _PUBLIC_CAPTURE_KEYS:
        return False
    if not valid_reading_metadata(capture):
        return False
    if not isinstance(capture.get('captureId'), str) or not re.fullmatch('[A-Za-z0-9][A-Za-z0-9_-]{1,159}', capture['captureId']) or (not isinstance(capture.get('messageIds'), list)) or (not capture['messageIds']) or (not all((isinstance(value, str) and re.fullmatch('m\\d+', value) for value in capture['messageIds']))) or (not isinstance(capture.get('frames'), list)) or (not all((type(value) is int and value > 0 for value in capture['frames']))) or (not isinstance(capture.get('fields'), list)) or (not capture['fields']) or (not all((_valid_public_ie(node) for node in capture['fields']))) or (not (capture.get('relativeTime') is None or (type(capture.get('relativeTime')) in (int, float) and math.isfinite(capture['relativeTime'])))) or (not all((isinstance(capture.get(key), str) for key in ('transport', 'srcIp', 'dstIp', 'srcPort', 'dstPort', 'mappingStatus')))) or (not isinstance(capture.get('warnings'), list)) or (not all((isinstance(value, str) for value in capture['warnings']))) or (not isinstance(capture.get('pcapSha256'), str)) or (capture['pcapSha256'] != '' and (not re.fullmatch('[a-f0-9]{64}', capture['pcapSha256']))):
        return False
    for key in ('encapsulation', 'via', 'nasPduSha256'):
        if key in capture and capture[key] is not None and (not isinstance(capture[key], str)):
            return False
    reading_ids = capture.get('readingFieldIds')
    if reading_ids is not None:
        from utils.capture_preview import field_nodes
        if not isinstance(reading_ids, list) or not reading_ids or (not all((isinstance(value, str) for value in reading_ids))) or (len(set(reading_ids)) != len(reading_ids)):
            return False
        wanted = set(reading_ids)
        matches = [node['id'] for _, node in field_nodes(capture['fields']) if node['id'] in wanted]
        if len(matches) != len(wanted) or set(matches) != wanted:
            return False
    folded_nas = capture.get('foldedNas')
    if folded_nas is not None and (not isinstance(folded_nas, dict) or set(folded_nas) != {'messageName', 'direction', 'nodes', 'frame', 'projectionVerified'} or (not isinstance(folded_nas.get('messageName'), str)) or (not folded_nas['messageName'].strip()) or (not public_text_is_safe(folded_nas['messageName'])) or (folded_nas.get('direction') not in ('uplink', 'downlink')) or (not isinstance(folded_nas.get('nodes'), list)) or (len(folded_nas['nodes']) != 3) or (not all((isinstance(node, str) and node.strip() and public_text_is_safe(node) for node in folded_nas['nodes']))) or (type(folded_nas.get('frame')) is not int) or (folded_nas['frame'] not in capture['frames']) or (folded_nas.get('projectionVerified') is not True)):
        return False
    if 'sipDiagnostic' in capture:
        evidence = capture['sipDiagnostic']
        if not isinstance(evidence, dict) or set(evidence) != {'protocol', 'code', 'function', 'side', 'frame', 'fieldId'} or evidence['protocol'] != 'SIP' or (not re.fullmatch('[3-6][0-9]{2}', str(evidence['code']))) or (not re.fullmatch('[A-Za-z0-9-]{1,30}', str(evidence['function']))) or (evidence['side'] not in ('calling', 'called')) or (type(evidence['frame']) is not int) or (evidence['frame'] not in capture['frames']) or (not isinstance(evidence['fieldId'], str)) or (not evidence['fieldId']) or (not capture['pcapSha256']):
            return False
    return True

def _valid_public_step(step):
    if isinstance(step, dict) and set(step) == {'from', 'to', 'message', 'description'} and all((isinstance(value, str) for value in step.values())) and all((public_text_is_safe(step[key]) for key in ('from', 'to', 'message', 'description'))):
        return True
    if not isinstance(step, dict):
        return False
    allowed = {'id', 'type', 'stepNumber', 'protocol', 'messageName', 'source', 'target', 'direction', 'messageId', 'procedureTitle', 'capture', 'background'}
    if set(step) - allowed or step.get('type', 'message') != 'message':
        return False
    if not isinstance(step.get('id'), str) or not re.fullmatch('[A-Za-z0-9][A-Za-z0-9_-]{1,159}', step['id']) or type(step.get('stepNumber')) is not int or (step['stepNumber'] < 1) or (not isinstance(step.get('protocol'), str)) or (not public_text_is_safe(step['protocol'])) or (not isinstance(step.get('messageName'), str)) or (not public_text_is_safe(step['messageName'])) or (not isinstance(step.get('source'), str)) or (not isinstance(step.get('target'), str)) or (not step['source'].strip()) or (not step['target'].strip()) or any((re.fullmatch('(?:\\d{1,3}\\.){3}\\d{1,3}', value.strip()) for value in (step['source'], step['target']))) or (not public_text_is_safe(step['source'])) or (not public_text_is_safe(step['target'])) or (step.get('direction') not in ('uplink', 'downlink') and (step.get('protocol'), step.get('direction')) != ('SIP', 'unknown')) or ('background' in step and type(step['background']) is not bool) or ('messageId' in step and step['messageId'] is not None and (not isinstance(step['messageId'], str))) or ('procedureTitle' in step and (not isinstance(step['procedureTitle'], str))) or (not _valid_public_capture(step.get('capture'))):
        return False
    if step.get('protocol') != 'SIP' and 'sipDiagnostic' in step['capture']:
        return False
    return True
_PUBLIC_OPERATION_BLOCKLIST = re.compile('(?:\\bericsson\\b|\\bappoint(?:ed|ment)?\\b|\\blinux\\b|\\bvendor[_\\s-]*operations?\\b|\\bsource[_\\s-]*(?:operations?|parameters?|assertions?)\\b|\\b(?:expected|unexpected)[_\\s-]*(?:results?|patterns?|values?|assertions?|checks?)\\b|(?<![a-z0-9])(?:itc|uetrace|v[\\s_-]?tap|ccrc|ebm)(?![a-z0-9])|\\bprobe[_\\s-]+event[_\\s-]+report[_\\s-]+broker\\b)', re.IGNORECASE)
_PUBLIC_COMMAND_BLOCKLIST = re.compile('\\b(?:gsh|kubectl|helm|sudo|systemctl|ifconfig|ip|ssh|curl|bash|sh)\\b(?:\\s|[-_/])|(?:^|\\s)(?:--?[A-Za-z][\\w-]*)\\b', re.IGNORECASE)
_RECORDED_PLATFORM_TEXT = re.compile('(?:Encapsulation type: Linux cooked-mode capture v2 \\(210\\)|Linux cooked capture v2|(?:Server: )?kamailio \\([0-9]+(?:\\.[0-9]+){2} \\([A-Za-z0-9_]+/linux\\)\\))', re.IGNORECASE)

def public_text_is_safe(value):
    """Reject obvious source-operation material from the shared public text.

    This is a publication guard for accidental command/result copies, not a
    provenance decision. Public release still requires the reviewed artifact
    and its independent release basis; the protected overlay keeps the full
    source fields for authorized readers.
    """
    return isinstance(value, str) and (not _PUBLIC_OPERATION_BLOCKLIST.search(value) or _RECORDED_PLATFORM_TEXT.fullmatch(value) is not None)

def public_value_text_is_safe(value):
    """Quarantine a whole public Case when any visible nested text is vendor-only."""
    if isinstance(value, str):
        return public_text_is_safe(value)
    if isinstance(value, dict):
        return all((isinstance(key, str) and public_text_is_safe(key) and public_value_text_is_safe(item) for key, item in value.items()))
    if isinstance(value, list):
        return all((public_value_text_is_safe(item) for item in value))
    return True

def public_operation_text_is_safe(value):
    return public_text_is_safe(value) and (not _PUBLIC_COMMAND_BLOCKLIST.search(value))

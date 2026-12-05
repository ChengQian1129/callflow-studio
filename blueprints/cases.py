"""Cases and Procedures blueprint."""
import json
import os
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple
import uuid

from flask import Blueprint, request, jsonify
from sqlalchemy import func
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm.exc import StaleDataError

from database import db, TestCase, User, CaptureDescriptionDecisionRevision
from utils.auth_helpers import token_required, ensure_admin, utcnow
from utils.case_persistence import WriteOperation, case_response, check_revision, conflict

cases_bp = Blueprint("cases", __name__)


@cases_bp.route('/api/cases', methods=['GET'])
@token_required
def get_cases(current_user):
    from utils.content_access import visible_case
    owned_cases = [case for case in TestCase.query.filter_by(user_id=current_user.id)
                   .order_by(TestCase.updated_at.desc()).all()
                   if visible_case(case, current_user)]
    public_cases = (
        TestCase.query.filter(TestCase.is_public.is_(True), TestCase.user_id != current_user.id)
        .order_by(TestCase.updated_at.desc())
        .all()
    )
    public_cases = [case for case in public_cases if visible_case(case, current_user)]

    def serialize(case: TestCase, include_owner: bool = False) -> Dict[str, Any]:
        data = {
            'id': case.id,
            'name': case.name,
            'is_public': case.is_public,
            'conversation_id': case.conversation_id,
            'created_at': case.created_at.isoformat(),
            'updated_at': case.updated_at.isoformat(),
            'revision': case.revision,
        }
        data['is_owner'] = case.user_id == current_user.id
        if include_owner and case.owner:
            data['owner'] = {'id': case.owner.id, 'email': case.owner.email}
        return data

    return jsonify({
        'owned': [serialize(c) for c in owned_cases],
        'public': [serialize(c, True) for c in public_cases],
    }), 200

@cases_bp.route('/api/cases', methods=['POST'])
@token_required
def create_case(current_user):
    import server
    data = request.get_json() or {}
    if not isinstance(data, dict):
        return case_response({'message': 'A Case object is required'}, 400)
    try:
        operation = WriteOperation(current_user.id, data)
    except ValueError as exc:
        return case_response({'message': str(exc)}, 400)
    replay = operation.replay()
    if replay is not None:
        return replay
    name = data.get('name').strip() if isinstance(data.get('name'), str) else ''
    if not name or len(name) > 100 or 'content' not in data:
        return jsonify({'message': 'Case name must contain 1 to 100 characters, and content is required'}), 400

    is_public = server.normalize_visibility(data)
    # Private capture assets have their own owner-scoped lifecycle. Validate
    # before persistence, independently of library/Truth and release checks.
    from blueprints.capture_imports import capture_store
    from utils.capture_import import CaptureImportError, validate_case_assets
    try:
        validate_case_assets(capture_store(), current_user.id, data.get('content'), is_public)
    except (CaptureImportError, FileNotFoundError) as exc:
        return jsonify({'message': str(exc) or 'Capture asset unavailable.'}), 400
    if not is_public:
        duplicate = TestCase.query.filter(
            TestCase.user_id == current_user.id,
            func.lower(TestCase.name) == name.lower(),
            TestCase.is_public.is_(False),
        ).first()
        if duplicate:
            return jsonify({'message': 'You already have a private case with this name'}), 409

    conversation_id = (
        data.get('conversationId')
        or data.get('conversation_id')
        or (data.get('content') or {}).get('conversationId')
        or server.generate_conversation_id()
    )
    while TestCase.query.filter_by(conversation_id=conversation_id).first():
        conversation_id = server.generate_conversation_id()

    content_payload = data.get('content')
    if isinstance(content_payload, dict):
        content_payload['conversationId'] = conversation_id
        content_str = json.dumps(content_payload)
    elif isinstance(content_payload, str):
        try:
            parsed = json.loads(content_payload)
        except (TypeError, ValueError):
            parsed = None
        if isinstance(parsed, dict):
            parsed['conversationId'] = conversation_id
            content_str = json.dumps(parsed)
        else:
            content_str = content_payload
    else:
        content_str = json.dumps({'conversationId': conversation_id})

    # Procedure templates require approval before they can be public (admin override allowed).
    try:
        content_obj = server.json_loads_safe(content_str, {}) or {}
        if isinstance(content_obj, dict):
            stub_issues = server._case_content_has_non_truth_message_refs(content_obj)
            if stub_issues:
                return jsonify({
                    'error': 'case_contains_stub_messages',
                    'message': 'Cannot save: case/procedure contains pending or unknown stub messages. Enrich/review them into truth first.',
                    'issues': stub_issues,
                }), 400
            meta = content_obj.get('meta') if isinstance(content_obj.get('meta'), dict) else {}
            meta = meta if isinstance(meta, dict) else {}
            kind = meta.get('kind')
            review_status = meta.get('reviewStatus')
            if is_public and kind == 'procedure' and getattr(current_user, 'role', None) != 'admin' and review_status != 'approved':
                return jsonify({'message': 'Procedure templates must be approved before they can be public.'}), 403
    except Exception:
        pass

    new_case = TestCase(
        user_id=current_user.id,
        name=name,
        content=content_str,
        is_public=is_public,
        conversation_id=conversation_id,
    )

    try:
        db.session.add(new_case)
        result = operation.record(new_case, 201)
        db.session.commit()
        return case_response(result, 201)
    except IntegrityError:
        db.session.rollback()
        replay = operation.replay()
        if replay is not None:
            return replay
        return case_response({'message': 'This save conflicts with an existing record. Your draft is kept.'}, 409)
    except Exception as exc:
        db.session.rollback()
        return jsonify({'message': 'Error saving case', 'error': 'An internal error occurred'}), 500

@cases_bp.route('/api/cases/<int:id>', methods=['GET'])
@token_required
def get_case(current_user, id):
    from utils.content_access import visible_case
    case = TestCase.query.filter_by(id=id).first()
    if not case:
        return jsonify({'message': 'Case not found'}), 404
    if not visible_case(case, current_user):
        return jsonify({'message': 'Case not found'}), 404
    if case.user_id != current_user.id and not case.is_public:
        return jsonify({'message': 'Case not found'}), 404
    data = case.to_dict()
    if request.args.get('metadata') == '1':
        data.pop('content', None)
    data['is_owner'] = case.user_id == current_user.id
    if case.user_id != current_user.id and case.owner:
        data['owner'] = {'id': case.owner.id, 'email': case.owner.email}
    return case_response(data)

@cases_bp.route('/api/cases/<int:id>', methods=['PUT'])
@token_required
def update_case(current_user, id):
    with db.session.no_autoflush:
        import server
        normalize_conversation_id = server.normalize_conversation_id
        case = TestCase.query.filter_by(id=id, user_id=current_user.id).first()
        if not case:
            return jsonify({'message': 'Case not found'}), 404
        
        data = request.get_json()
        if not data or not isinstance(data, dict):
            return jsonify({'message': 'No changes supplied'}), 400
        try:
            operation = WriteOperation(current_user.id, data)
        except ValueError as exc:
            return case_response({'message': str(exc)}, 400)
        replay = operation.replay()
        if replay is not None:
            return replay
        precondition = check_revision(case)
        if precondition is not None:
            return precondition

        visibility_provided = any(k in data for k in ('visibility', 'is_public', 'public'))
        next_visibility = server.normalize_visibility(data) if visibility_provided else case.is_public
        from blueprints.capture_imports import capture_store
        from utils.capture_import import CaptureImportError, validate_case_assets
        try:
            validate_case_assets(capture_store(), current_user.id, data.get('content', case.content), next_visibility)
        except (CaptureImportError, FileNotFoundError) as exc:
            return jsonify({'message': str(exc) or 'Capture asset unavailable.'}), 400
        from utils.capture_description_replay import archive_case_decisions
        previous_revision = case.revision
        previous_decisions = archive_case_decisions(capture_store(), current_user, case)
        if 'name' in data:
            next_name = data['name'].strip() if isinstance(data['name'], str) else ''
            if not next_name or len(next_name) > 100:
                return jsonify({'message': 'Case name must contain 1 to 100 characters'}), 400
            if not next_visibility:
                duplicate = TestCase.query.filter(
                    TestCase.user_id == current_user.id,
                    func.lower(TestCase.name) == next_name.lower(),
                    TestCase.is_public.is_(False),
                    TestCase.id != case.id,
                ).first()
                if duplicate:
                    return jsonify({'message': 'You already have a private case with this name'}), 409
            case.name = next_name

        next_conversation_id = case.conversation_id
        incoming_conversation_id = (
            data.get('conversationId')
            or data.get('conversation_id')
            or (data.get('content') or {}).get('conversationId')
        )
        if incoming_conversation_id:
            normalized_incoming = normalize_conversation_id(incoming_conversation_id)
            if normalized_incoming != case.conversation_id:
                clash = TestCase.query.filter(
                    TestCase.conversation_id == normalized_incoming,
                    TestCase.id != case.id,
                ).first()
                if clash:
                    normalized_incoming = server.generate_conversation_id()
                    while TestCase.query.filter_by(conversation_id=normalized_incoming).first():
                        normalized_incoming = server.generate_conversation_id()
            next_conversation_id = normalized_incoming

        if 'content' in data:
            content_payload = data['content']
            if isinstance(content_payload, dict):
                content_payload['conversationId'] = next_conversation_id
                case.content = json.dumps(content_payload)
            elif isinstance(content_payload, str):
                try:
                    parsed = json.loads(content_payload)
                except (TypeError, ValueError):
                    parsed = None
                if isinstance(parsed, dict):
                    parsed['conversationId'] = next_conversation_id
                    case.content = json.dumps(parsed)
                else:
                    case.content = content_payload
            else:
                case.content = case.content
        else:
            existing_content = server.json_loads_safe(case.content, {}) or {}
            if isinstance(existing_content, dict):
                existing_content['conversationId'] = next_conversation_id
                case.content = json.dumps(existing_content)

        # Procedure templates require approval before they can be public (admin override allowed).
        try:
            if next_visibility:
                content_obj = server.json_loads_safe(case.content, None)
                if isinstance(content_obj, dict):
                    stub_issues = server._case_content_has_non_truth_message_refs(content_obj)
                    if stub_issues:
                        return jsonify({
                            'error': 'case_contains_stub_messages',
                            'message': 'Cannot save: case/procedure contains pending or unknown stub messages. Enrich/review them into truth first.',
                            'issues': stub_issues,
                        }), 400
                    meta = content_obj.get('meta') if isinstance(content_obj.get('meta'), dict) else {}
                    meta = meta if isinstance(meta, dict) else {}
                    kind = meta.get('kind')
                    review_status = meta.get('reviewStatus')
                    if kind == 'procedure' and getattr(current_user, 'role', None) != 'admin' and review_status != 'approved':
                        return jsonify({'message': 'Procedure templates must be approved before they can be public.'}), 403
        except Exception:
            pass

        # Always block persistence when content references pending/unknown stubs (even for private cases).
        try:
            content_obj = server.json_loads_safe(case.content, None)
            if isinstance(content_obj, dict):
                stub_issues = server._case_content_has_non_truth_message_refs(content_obj)
                if stub_issues:
                    return jsonify({
                        'error': 'case_contains_stub_messages',
                        'message': 'Cannot save: case/procedure contains pending or unknown stub messages. Enrich/review them into truth first.',
                        'issues': stub_issues,
                    }), 400
        except Exception:
            pass

        if case.is_public != next_visibility:
            if not next_visibility:
                duplicate = TestCase.query.filter(
                    TestCase.user_id == current_user.id,
                    func.lower(TestCase.name) == case.name.lower(),
                    TestCase.is_public.is_(False),
                    TestCase.id != case.id,
                ).first()
                if duplicate:
                    return jsonify({'message': 'You already have a private case with this name'}), 409
            case.is_public = next_visibility
        case.conversation_id = next_conversation_id
        try:
            result = operation.record(case, 200)
            if result['revision'] > previous_revision:
                db.session.add_all(previous_decisions)
            db.session.commit()
            return case_response(result)
        except (StaleDataError, IntegrityError):
            db.session.rollback()
            replay = operation.replay()
            if replay is not None:
                return replay
            return conflict(id)
        except Exception as e:
            db.session.rollback()
            return jsonify({'message': 'Error updating case', 'error': str(e)}), 500

@cases_bp.route('/api/cases/<int:id>/submit-review', methods=['POST'])
@token_required
def submit_case_for_review(current_user, id):
    import server
    case = TestCase.query.filter_by(id=id, user_id=current_user.id).first()
    if not case:
        return jsonify({'message': 'Case not found'}), 404

    content_obj = server.json_loads_safe(case.content, {}) or {}
    if not isinstance(content_obj, dict):
        return jsonify({'message': 'Invalid case content'}), 400

    meta = content_obj.get('meta') if isinstance(content_obj.get('meta'), dict) else {}
    meta = meta if isinstance(meta, dict) else {}
    if meta.get('kind') != 'procedure':
        return jsonify({'message': "Only procedure templates can be submitted for review (content.meta.kind='procedure')."}), 400

    stub_issues = server._case_content_has_non_truth_message_refs(content_obj)
    if stub_issues:
        return jsonify({
            'error': 'case_contains_stub_messages',
            'message': 'Cannot submit for review: procedure contains pending or unknown stub messages. Enrich/review them into truth first.',
            'issues': stub_issues,
        }), 400

    data = request.get_json(silent=True) or {}
    requested_visibility = (data.get('requestedVisibility') or data.get('requested_visibility') or 'public')
    requested_visibility = str(requested_visibility).strip().lower()
    if requested_visibility not in ('public', 'private'):
        requested_visibility = 'public'

    meta['reviewStatus'] = 'submitted'
    meta['submittedAt'] = utcnow().isoformat() + 'Z'
    meta['requestedVisibility'] = requested_visibility
    content_obj['meta'] = meta
    case.content = json.dumps(content_obj, ensure_ascii=False)
    # Always keep private until approved/published by admin.
    case.is_public = False
    try:
        db.session.commit()
        return jsonify(case.to_dict()), 200
    except Exception as exc:
        db.session.rollback()
        return jsonify({'message': 'Error submitting for review', 'error': 'An internal error occurred'}), 500


@cases_bp.route('/api/admin/procedures/review-queue', methods=['GET'])
@token_required
def admin_procedure_review_queue(current_user):
    import server
    from utils.content_access import visible_case
    resp = ensure_admin(current_user)
    if resp:
        return resp
    status = (request.args.get('status') or 'submitted').strip().lower()
    limit = request.args.get('limit', type=int) or 100
    include_content = str(request.args.get('includeContent') or '').strip().lower() in ('1', 'true', 'yes')
    limit = max(1, min(int(limit), 500))

    # Content is stored as JSON text; filter in Python for this MVP.
    candidates = TestCase.query.order_by(TestCase.updated_at.desc()).limit(limit * 10).all()
    items: List[Dict[str, Any]] = []
    for case in candidates:
        if not visible_case(case, current_user):
            continue
        content_obj = server.json_loads_safe(case.content, None)
        if not isinstance(content_obj, dict):
            continue
        meta = content_obj.get('meta') if isinstance(content_obj.get('meta'), dict) else {}
        if not isinstance(meta, dict):
            continue
        if meta.get('kind') != 'procedure':
            continue
        review_status = str(meta.get('reviewStatus') or '').strip().lower()
        if status and review_status != status:
            continue
        seq = content_obj.get('sequence')
        step_count = len(seq) if isinstance(seq, list) else 0
        entry: Dict[str, Any] = {
            'id': case.id,
            'name': case.name,
            'is_public': bool(case.is_public),
            'updated_at': case.updated_at.isoformat() if case.updated_at else None,
            'created_at': case.created_at.isoformat() if case.created_at else None,
            'owner': {'id': case.owner.id, 'email': case.owner.email} if case.owner else None,
            'meta': meta,
            'step_count': step_count,
        }
        if include_content:
            entry['content'] = case.content
        items.append(entry)
        if len(items) >= limit:
            break

    return jsonify({'items': items, 'status': status, 'count': len(items)}), 200


@cases_bp.route('/api/admin/truth/review/jobs', methods=['POST'])
@token_required
def admin_truth_review_enqueue(current_user):
    import server
    resp = ensure_admin(current_user)
    if resp:
        return resp
    payload = request.get_json(silent=True) or {}
    from utils.content_access import material_job_authorized, package_scope
    from flask import g
    # Only source-bearing jobs need the extra material egress entitlement.
    # This stamp is constructed here, never trusted from the caller.
    material_identity = {'material_required': bool(getattr(g, 'protected_content', False))}
    if material_identity['material_required']:
        material_identity.update(material_user_id=current_user.id, material_scope=package_scope())
        if not material_job_authorized(material_identity):
            return jsonify({'message': 'Content is unavailable'}), 404
    message_ids = payload.get('message_ids') or payload.get('messageIds') or payload.get('ids') or []
    if isinstance(message_ids, str):
        message_ids = [message_ids]
    if not isinstance(message_ids, list):
        return jsonify({'ok': False, 'error': 'invalid_message_ids', 'message': 'message_ids must be a list'}), 400
    ids = [str(x).strip() for x in message_ids if x is not None and str(x).strip()]
    if not ids:
        return jsonify({'ok': False, 'error': 'message_ids_required', 'message': 'message_ids required'}), 400
    if len(ids) > 50:
        return jsonify({'ok': False, 'error': 'too_many_targets', 'message': 'max 50 message_ids per job'}), 400
    allow_structural = bool(payload.get('allow_structural') or payload.get('allowStructural') or False)
    max_rounds_raw = payload.get('max_rounds') if 'max_rounds' in payload else payload.get('maxRounds')
    max_rounds = None
    if max_rounds_raw is not None:
        try:
            max_rounds = int(max_rounds_raw)
        except Exception:
            return jsonify({'ok': False, 'error': 'invalid_max_rounds', 'message': 'max_rounds must be an integer'}), 400
        max_rounds = max(1, min(8, int(max_rounds)))
    job_id = uuid.uuid4().hex
    job = {
        **material_identity,
        'job_id': job_id,
        'status': 'queued',
        'created_at': utcnow().isoformat() + 'Z',
        'updated_at': utcnow().isoformat() + 'Z',
        'allow_structural': bool(allow_structural),
        'max_rounds': max_rounds,
        'targets': [{'message_id': mid} for mid in ids],
        'results': [],
    }
    with server.TRUTH_REVIEW_LOCK:
        # Keep in-memory state bounded (disk artifacts are preserved).
        try:
            if len(server.TRUTH_REVIEW_JOBS) > 200:
                completed = [
                    (str(v.get('created_at') or ''), k)
                    for k, v in server.TRUTH_REVIEW_JOBS.items()
                    if isinstance(v, dict) and str(v.get('status') or '') in ('done', 'error')
                ]
                completed.sort()
                for _, old_id in completed[: max(0, len(server.TRUTH_REVIEW_JOBS) - 180)]:
                    server.TRUTH_REVIEW_JOBS.pop(old_id, None)
        except Exception:
            pass
        server.TRUTH_REVIEW_JOBS[job_id] = job
        server.TRUTH_REVIEW_QUEUE.append(job_id)
    server._truth_review_write_job_snapshot(job_id, job)
    server.log_audit_event(
        'truth_review_enqueue',
        current_user.email,
        current_user,
        status='success',
        message=f'job_id={job_id} targets={len(ids)} structural={allow_structural}',
    )
    return jsonify({'ok': True, 'job_id': job_id, 'status': 'queued', 'targets': len(ids)})


@cases_bp.route('/api/admin/truth/review/jobs/<string:job_id>', methods=['GET'])
@token_required
def admin_truth_review_status(current_user, job_id):
    import server
    resp = ensure_admin(current_user)
    if resp:
        return resp
    jid = str(job_id or '').strip()
    if not jid:
        return jsonify({'ok': False, 'error': 'job_id_required'}), 400
    with server.TRUTH_REVIEW_LOCK:
        job = server.TRUTH_REVIEW_JOBS.get(jid)
        snapshot = json.loads(json.dumps(job, ensure_ascii=False)) if isinstance(job, dict) else None
    if not snapshot:
        # Fallback to disk snapshots after restart (best-effort; does not imply the job is currently running).
        try:
            job_root = server._truth_review_job_root(jid)
            path = job_root / 'job.json'
            if path.exists():
                snapshot = json.loads(path.read_text(encoding='utf-8', errors='replace'))
        except Exception:
            snapshot = None
    if not snapshot:
        return jsonify({'ok': False, 'error': 'not_found'}), 404
    include_proposals = str(request.args.get('includeProposals') or request.args.get('include_proposals') or '').strip().lower() in (
        '1',
        'true',
        'yes',
        'on',
    )
    if not include_proposals:
        for rec in snapshot.get('results') or []:
            if isinstance(rec, dict) and 'proposal' in rec:
                rec.pop('proposal', None)
    return jsonify({'ok': True, 'job': snapshot})


@cases_bp.route('/api/admin/truth/review/jobs', methods=['GET'])
@token_required
def admin_truth_review_list_jobs(current_user):
    import server
    resp = ensure_admin(current_user)
    if resp:
        return resp
    limit = request.args.get('limit', type=int) or 50
    limit = max(1, min(int(limit), 200))
    with server.TRUTH_REVIEW_LOCK:
        jobs = list(server.TRUTH_REVIEW_JOBS.values())
        snapshot = json.loads(json.dumps(jobs, ensure_ascii=False))
    # Merge best-effort disk snapshots (survives restart).
    try:
        jobs_dir = Path(__file__).resolve().parent / 'logs' / 'truth_review_jobs'
        if jobs_dir.exists():
            for job_json in sorted(jobs_dir.glob('*/job.json'), key=lambda p: p.stat().st_mtime, reverse=True)[: max(200, limit * 3)]:
                try:
                    obj = json.loads(job_json.read_text(encoding='utf-8', errors='replace'))
                except Exception:
                    continue
                if not isinstance(obj, dict) or not obj.get('job_id'):
                    continue
                jid = str(obj.get('job_id')).strip()
                if not jid:
                    continue
                if any(str(j.get('job_id')) == jid for j in snapshot if isinstance(j, dict)):
                    continue
                snapshot.append(obj)
    except Exception:
        pass
    def sort_key(job: Dict[str, Any]) -> str:
        return str(job.get('created_at') or job.get('updated_at') or '')
    snapshot.sort(key=sort_key, reverse=True)
    # Do not include proposals; only return summary.
    for j in snapshot:
        for rec in j.get('results') or []:
            if isinstance(rec, dict):
                rec.pop('proposal', None)
    return jsonify({'ok': True, 'jobs': snapshot[:limit], 'count': min(limit, len(snapshot))})


@cases_bp.route('/api/admin/truth/review/jobs/<string:job_id>/proposal', methods=['GET'])
@token_required
def admin_truth_review_get_proposal(current_user, job_id):
    import server
    resp = ensure_admin(current_user)
    if resp:
        return resp
    jid = str(job_id or '').strip()
    if not jid:
        return jsonify({'ok': False, 'error': 'job_id_required'}), 400
    message_id = str(request.args.get('messageId') or request.args.get('message_id') or '').strip()
    if not message_id:
        return jsonify({'ok': False, 'error': 'message_id_required'}), 400
    with server.TRUTH_REVIEW_LOCK:
        job = server.TRUTH_REVIEW_JOBS.get(jid)
        if not isinstance(job, dict):
            job = None
    if not job:
        return jsonify({'ok': False, 'error': 'not_found'}), 404
    job_root = server._truth_review_job_root(jid)
    record_name = server._truth_review_safe_name(message_id)
    proposal_path = job_root / f'{record_name}.proposal.json'
    review_path = job_root / f'{record_name}.review.json'
    if not proposal_path.exists():
        return jsonify({'ok': False, 'error': 'proposal_not_found'}), 404
    try:
        proposal = json.loads(proposal_path.read_text(encoding='utf-8', errors='replace'))
    except Exception as exc:
        return jsonify({'ok': False, 'error': 'proposal_read_failed', 'message': 'An internal error occurred'}), 500
    include_review = str(request.args.get('includeReview') or request.args.get('include_review') or '').strip().lower() in ('1', 'true', 'yes', 'on')
    review = None
    if include_review and review_path.exists():
        try:
            review = json.loads(review_path.read_text(encoding='utf-8', errors='replace'))
        except Exception:
            review = None
    return jsonify(
        {
            'ok': True,
            'job_id': jid,
            'message_id': message_id,
            'proposal': proposal,
            'review': review,
            'proposal_path': f'{server._truth_review_job_root_rel(jid)}/{record_name}.proposal.json',
            'review_path': f'{server._truth_review_job_root_rel(jid)}/{record_name}.review.json',
        }
    )


def _rewrite_jsonl_record_atomic(path: str, *, record_id: str, updated: Dict[str, Any]) -> Tuple[bool, str]:
    os.makedirs(os.path.dirname(path), exist_ok=True)
    try:
        with open(path, 'r', encoding='utf-8-sig') as f:
            lines = f.readlines()
    except FileNotFoundError:
        lines = []
    except Exception as exc:  # pylint: disable=broad-except
        return False, f'storage_unavailable: {exc}'

    replaced = False
    rewritten: List[str] = []
    for line in lines:
        if not line.strip():
            rewritten.append(line)
            continue
        try:
            obj = json.loads(line)
        except Exception:  # pylint: disable=broad-except
            rewritten.append(line if line.endswith("\n") else (line + "\n"))
            continue
        if isinstance(obj, dict) and str(obj.get('id') or '').strip() == record_id:
            rewritten.append(json.dumps(updated, ensure_ascii=False) + "\n")
            replaced = True
        else:
            rewritten.append(line if line.endswith("\n") else (line + "\n"))

    if not replaced:
        rewritten.append(json.dumps(updated, ensure_ascii=False) + "\n")

    tmp_path = path + '.tmp'
    try:
        with open(tmp_path, 'w', encoding='utf-8') as f:
            f.writelines(rewritten)
        os.replace(tmp_path, path)
    except Exception as exc:  # pylint: disable=broad-except
        try:
            if os.path.exists(tmp_path):
                os.remove(tmp_path)
        except Exception:
            pass
        return False, f'write_failed: {exc}'
    return True, 'ok'

def _append_jsonl_atomic(path: str, record: Dict[str, Any]) -> Tuple[bool, str]:
    """
    Append one JSONL record. Best-effort atomic with a file lock at the process level.
    """
    try:
        os.makedirs(os.path.dirname(path), exist_ok=True)
    except Exception:
        pass
    line = json.dumps(record, ensure_ascii=False) + "\n"
    try:
        with open(path, 'a', encoding='utf-8') as f:
            f.write(line)
        return True, 'ok'
    except Exception as exc:  # pylint: disable=broad-except
        return False, f'write_failed: {exc}'


def _remove_jsonl_records_atomic(
    path: str,
    *,
    record_id: str,
    doc_status: Optional[str] = None,
) -> Tuple[int, str]:
    """
    Remove matching JSONL records by id, optionally filtering by doc.status.
    Returns (removed_count, message).
    """
    try:
        with open(path, 'r', encoding='utf-8-sig') as f:
            lines = f.readlines()
    except FileNotFoundError:
        return 0, 'not_found'
    except Exception as exc:  # pylint: disable=broad-except
        return 0, f'storage_unavailable: {exc}'

    normalized_id = str(record_id or '').strip()
    if not normalized_id:
        return 0, 'id_required'

    desired_status = str(doc_status).strip().lower() if doc_status is not None else None
    kept: List[str] = []
    removed = 0
    for line in lines:
        if not line.strip():
            kept.append(line)
            continue
        try:
            obj = json.loads(line)
        except Exception:  # pylint: disable=broad-except
            kept.append(line if line.endswith("\n") else (line + "\n"))
            continue
        if not isinstance(obj, dict) or str(obj.get('id') or '').strip() != normalized_id:
            kept.append(line if line.endswith("\n") else (line + "\n"))
            continue
        if desired_status is not None:
            doc = obj.get('doc') if isinstance(obj.get('doc'), dict) else {}
            status = str((doc or {}).get('status') or obj.get('doc_status') or '').strip().lower()
            if status != desired_status:
                kept.append(line if line.endswith("\n") else (line + "\n"))
                continue
        removed += 1
        # drop line

    if removed <= 0:
        return 0, 'noop'

    tmp_path = path + '.tmp'
    try:
        with open(tmp_path, 'w', encoding='utf-8') as f:
            f.writelines(kept)
        os.replace(tmp_path, path)
    except Exception as exc:  # pylint: disable=broad-except
        try:
            if os.path.exists(tmp_path):
                os.remove(tmp_path)
        except Exception:
            pass
        return 0, f'write_failed: {exc}'
    return removed, 'ok'


@cases_bp.route('/api/admin/truth/review/jobs/<string:job_id>/apply', methods=['POST'])
@token_required
def admin_truth_review_apply(current_user, job_id):
    import server
    resp = ensure_admin(current_user)
    if resp:
        return resp
    jid = str(job_id or '').strip()
    if not jid:
        return jsonify({'ok': False, 'error': 'job_id_required'}), 400
    payload = request.get_json(silent=True) or {}
    message_ids = payload.get('message_ids') or payload.get('messageIds') or payload.get('ids') or []
    if isinstance(message_ids, str):
        message_ids = [message_ids]
    if message_ids and not isinstance(message_ids, list):
        return jsonify({'ok': False, 'error': 'invalid_message_ids', 'message': 'message_ids must be a list'}), 400
    ids = [str(x).strip() for x in (message_ids or []) if x is not None and str(x).strip()]
    force = bool(payload.get('force') or payload.get('forceApply') or False)

    with server.TRUTH_REVIEW_LOCK:
        job = server.TRUTH_REVIEW_JOBS.get(jid)
        job_snapshot = json.loads(json.dumps(job, ensure_ascii=False)) if isinstance(job, dict) else None
    if not job_snapshot:
        return jsonify({'ok': False, 'error': 'not_found'}), 404
    if str(job_snapshot.get('status') or '') not in ('done',):
        return jsonify({'ok': False, 'error': 'job_not_done', 'status': job_snapshot.get('status')}), 400

    allow_structural = bool(job_snapshot.get('allow_structural'))
    job_root = server._truth_review_job_root(jid)
    results = job_snapshot.get('results') if isinstance(job_snapshot.get('results'), list) else []
    selectable = [r for r in results if isinstance(r, dict)]

    to_apply: List[Dict[str, Any]] = []
    for r in selectable:
        mid = str(r.get('message_id') or '').strip()
        if not mid:
            continue
        if ids and mid not in ids:
            continue
        if (not force) and str(r.get('status') or '') != 'ok':
            continue
        to_apply.append(r)

    if not to_apply:
        return jsonify({'ok': False, 'error': 'nothing_to_apply'}), 400

    applied: List[Dict[str, Any]] = []
    errors: List[Dict[str, Any]] = []

    with server.AI_ENGINE_MUTEX:
        for r in to_apply:
            mid = str(r.get('message_id') or '').strip()
            entry = server.ai_engine.get_message(mid)
            if not isinstance(entry, dict):
                errors.append({'message_id': mid, 'error': 'not_found'})
                continue
            if (entry.get('source') or '').lower() == 'core':
                errors.append({'message_id': mid, 'error': 'forbidden_core'})
                continue
            canonical_id = str(entry.get('id') or mid).strip() or mid
            record_name = server._truth_review_safe_name(mid)
            proposal_path = job_root / f'{record_name}.proposal.json'
            if not proposal_path.exists():
                errors.append({'message_id': mid, 'error': 'proposal_not_found'})
                continue
            try:
                proposal = json.loads(proposal_path.read_text(encoding='utf-8', errors='replace'))
            except Exception as exc:
                errors.append({'message_id': mid, 'error': 'proposal_read_failed', 'message': str(exc)})
                continue
            if not isinstance(proposal, dict):
                errors.append({'message_id': mid, 'error': 'proposal_invalid'})
                continue
            if str(proposal.get('id') or '').strip() != canonical_id:
                errors.append({'message_id': mid, 'error': 'id_mismatch', 'expected': canonical_id, 'got': proposal.get('id')})
                continue
            # Safety: never allow apply if proposal introduces P0 issues.
            p0 = [i for i in server._truth_quality_issues(proposal, mode='strict') if str((i or {}).get('severity') or '').upper() == 'P0']
            if p0:
                errors.append({'message_id': mid, 'error': 'proposal_has_p0', 'p0': p0[:5]})
                continue
            ok, msg = _rewrite_jsonl_record_atomic(server.AI_DATA_PATH, record_id=canonical_id, updated=proposal)
            if not ok:
                errors.append({'message_id': mid, 'error': 'write_failed', 'message': msg})
                continue
            applied.append({'message_id': mid, 'id': canonical_id, 'allow_structural': bool(allow_structural)})

        if applied:
            server.reload_ai_engine_locked()

    server.log_audit_event(
        'truth_review_apply',
        current_user.email,
        current_user,
        status='success' if applied and not errors else ('partial' if applied else 'error'),
        message=f'job_id={jid} applied={len(applied)} errors={len(errors)} force={force} structural={allow_structural}',
    )
    return jsonify({'ok': True, 'job_id': jid, 'applied': applied, 'errors': errors})


@cases_bp.route('/api/admin/procedures/<int:id>/review', methods=['POST'])
@token_required
def admin_review_procedure(current_user, id):
    import server
    resp = ensure_admin(current_user)
    if resp:
        return resp
    case = TestCase.query.filter_by(id=id).first()
    if not case:
        return jsonify({'message': 'Case not found'}), 404

    content_obj = server.json_loads_safe(case.content, {}) or {}
    if not isinstance(content_obj, dict):
        return jsonify({'message': 'Invalid case content'}), 400
    meta = content_obj.get('meta') if isinstance(content_obj.get('meta'), dict) else {}
    meta = meta if isinstance(meta, dict) else {}
    if meta.get('kind') != 'procedure':
        return jsonify({'message': 'Only procedure templates can be reviewed with this endpoint.'}), 400

    data = request.get_json(silent=True) or {}
    decision = (data.get('decision') or '').strip().lower()
    if decision not in ('approve', 'reject'):
        return jsonify({'message': "decision must be 'approve' or 'reject'"}), 400

    if decision == 'approve':
        stub_issues = server._case_content_has_non_truth_message_refs(content_obj)
        if stub_issues:
            return jsonify({
                'error': 'case_contains_stub_messages',
                'message': 'Cannot approve/publish: procedure contains pending or unknown stub messages. Enrich/review them into truth first.',
                'issues': stub_issues,
            }), 400

    publish = data.get('publish')
    if publish is None:
        requested_visibility = str(meta.get('requestedVisibility') or '').strip().lower()
        publish = requested_visibility == 'public'
    publish = bool(publish)
    if decision == 'approve' and publish:
        from blueprints.capture_imports import capture_store
        from utils.capture_import import CaptureImportError, validate_case_assets
        try:
            validate_case_assets(capture_store(), case.user_id, content_obj, True)
        except (CaptureImportError, FileNotFoundError) as exc:
            return jsonify({'message': str(exc) or 'Capture asset unavailable.'}), 400
    note = data.get('note')
    note = str(note).strip() if isinstance(note, str) else None

    meta['reviewStatus'] = 'approved' if decision == 'approve' else 'rejected'
    meta['reviewedAt'] = utcnow().isoformat() + 'Z'
    meta['reviewedBy'] = {'id': getattr(current_user, 'id', None), 'email': getattr(current_user, 'email', None)}
    if note:
        meta['reviewNote'] = note
    content_obj['meta'] = meta
    case.content = json.dumps(content_obj, ensure_ascii=False)

    if decision == 'approve' and publish:
        case.is_public = True
    if decision == 'reject' and case.is_public:
        duplicate = TestCase.query.filter(
            TestCase.user_id == case.user_id,
            func.lower(TestCase.name) == case.name.lower(),
            TestCase.is_public.is_(False),
            TestCase.id != case.id,
        ).first()
        if duplicate:
            return jsonify({'message': 'Cannot mark rejected procedure as private due to a private-name conflict. Rename first.'}), 409
        case.is_public = False

    try:
        db.session.commit()
        payload = case.to_dict()
        payload['owner'] = {'id': case.owner.id, 'email': case.owner.email} if case.owner else None
        return jsonify({'case': payload, 'decision': decision, 'publish': publish}), 200
    except Exception as exc:
        db.session.rollback()
        return jsonify({'message': 'Error reviewing procedure', 'error': 'An internal error occurred'}), 500

@cases_bp.route('/api/procedures/public', methods=['GET'])
def list_public_procedures():
    """
    Public listing of approved procedure templates.
    Note: content is stored as JSON text; filtering is performed in Python for this MVP.
    """
    import server
    q = (request.args.get('q') or '').strip().lower()
    tag = (request.args.get('tag') or '').strip().lower()
    sort_key = (request.args.get('sort') or 'updated_at').strip().lower()
    sort_order = (request.args.get('order') or 'desc').strip().lower()
    limit = request.args.get('limit', type=int) or 200
    offset = request.args.get('offset', type=int) or 0
    include_steps = str(request.args.get('includeSteps') or '').strip().lower() in ('1', 'true', 'yes')

    limit = max(1, min(int(limit), 500))
    offset = max(0, int(offset))

    from utils.content_access import visible_case
    viewer = None
    try:
        from utils.auth_helpers import resolve_optional_user
        viewer = resolve_optional_user()
    except Exception:
        pass
    cases = [case for case in TestCase.query.filter(TestCase.is_public.is_(True))
             .order_by(TestCase.updated_at.desc()).all() if visible_case(case, viewer)]
    items_with_sort: List[Tuple[Tuple[Any, ...], Dict[str, Any]]] = []
    for case in cases:
        content_obj = server.json_loads_safe(case.content, None)
        if not isinstance(content_obj, dict):
            continue
        meta = content_obj.get('meta') if isinstance(content_obj.get('meta'), dict) else {}
        if not isinstance(meta, dict) or meta.get('kind') != 'procedure':
            continue
        # Prefer only approved procedures in the public list.
        review_status = str(meta.get('reviewStatus') or '').strip().lower()
        if review_status and review_status not in ('approved',):
            continue

        owner_email = case.owner.email if case.owner else None
        if q:
            hay = f"{case.name or ''} {owner_email or ''}".lower()
            if q not in hay:
                continue

        seq = content_obj.get('sequence')
        step_count = len(seq) if isinstance(seq, list) else 0
        ai_review = meta.get('aiReview') if isinstance(meta.get('aiReview'), dict) else None
        ai_score = None
        tags: List[str] = []
        if isinstance(ai_review, dict):
            score_val = ai_review.get('score')
            if isinstance(score_val, (int, float)):
                try:
                    ai_score = float(score_val)
                except Exception:
                    ai_score = None
            raw_tags = ai_review.get('suggested_tags')
            if isinstance(raw_tags, list):
                tags = [str(t).strip() for t in raw_tags if str(t).strip()]

        if tag:
            if not tags:
                continue
            tag_hit = any(tag == t.lower() for t in tags)
            if not tag_hit:
                continue

        entry: Dict[str, Any] = {
            'id': case.id,
            'name': case.name,
            'is_public': True,
            'updated_at': case.updated_at.isoformat() if case.updated_at else None,
            'created_at': case.created_at.isoformat() if case.created_at else None,
            'owner': {'id': case.owner.id, 'email': owner_email} if case.owner else None,
            'step_count': step_count,
            'meta': {
                'kind': 'procedure',
                'reviewStatus': meta.get('reviewStatus'),
                'reviewedAt': meta.get('reviewedAt'),
                'aiReview': meta.get('aiReview'),
                'aiReviewAt': meta.get('aiReviewAt'),
                'suggested_tags': tags or None,
            },
        }
        if include_steps and isinstance(seq, list):
            entry['steps'] = seq
        # Sorting keys (always deterministic).
        updated_at = case.updated_at or case.created_at
        created_at = case.created_at
        safe_score = ai_score if ai_score is not None else -1.0
        if sort_key == 'score':
            sort_tuple: Tuple[Any, ...] = (safe_score, updated_at, created_at, case.id)
        elif sort_key in ('steps', 'step_count'):
            sort_tuple = (step_count, updated_at, created_at, case.id)
        else:
            # default: updated_at
            sort_tuple = (updated_at, created_at, case.id)
        items_with_sort.append((sort_tuple, entry))

    reverse = sort_order != 'asc'
    items_with_sort.sort(key=lambda pair: pair[0], reverse=reverse)
    all_items = [entry for _, entry in items_with_sort]
    sliced = all_items[offset: offset + limit]
    return jsonify({'items': sliced, 'count': len(sliced), 'total': len(all_items), 'offset': offset, 'limit': limit}), 200

@cases_bp.route('/api/cases/<int:id>/ai-review', methods=['POST'])
@token_required
def ai_review_case_procedure(current_user, id):
    import server
    data = request.get_json(silent=True) or {}
    overrides = data.get('settings')
    if not isinstance(overrides, dict):
        overrides = None

    slot_acquired = False
    active_info = None
    custom_slot_acquired = False
    custom_active_info = None
    try:
        is_admin = getattr(current_user, 'role', None) == 'admin'
        case_query = TestCase.query.filter_by(id=id)
        if not is_admin:
            case_query = case_query.filter_by(user_id=current_user.id)
        case = case_query.first()
        if not case:
            return jsonify({'message': 'Case not found'}), 404

        content_obj = server.json_loads_safe(case.content, {}) or {}
        if not isinstance(content_obj, dict):
            return jsonify({'message': 'Invalid case content'}), 400
        meta = content_obj.get('meta') if isinstance(content_obj.get('meta'), dict) else {}
        if not isinstance(meta, dict):
            meta = {}
        if meta.get('kind') != 'procedure':
            return jsonify({'message': "AI review is only available for procedure templates (content.meta.kind='procedure')."}), 400
        raw_sequence = content_obj.get('sequence')
        if not isinstance(raw_sequence, list):
            return jsonify({'message': 'Procedure template has no sequence steps'}), 400

        steps_view: List[Dict[str, Any]] = []
        for step in raw_sequence:
            if not isinstance(step, dict):
                continue
            steps_view.append({
                'id': step.get('id'),
                'type': step.get('type'),
                'stepNumber': step.get('stepNumber'),
                'protocol': step.get('protocol'),
                'messageName': step.get('messageName'),
                'direction': step.get('direction'),
                'source': step.get('source'),
                'target': step.get('target'),
                'messageId': step.get('messageId') or step.get('message_id'),
                'messageKey': step.get('messageKey') or step.get('message_key'),
                'procedureTitle': step.get('procedureTitle'),
                'procedureSource': step.get('procedureSource'),
                'docStatus': step.get('docStatus'),
                'librarySource': step.get('librarySource'),
            })

        input_payload = {
            'caseId': case.id,
            'title': case.name,
            'isPublic': bool(case.is_public),
            'visibility': 'public' if case.is_public else 'private',
            'procedureMeta': {k: meta.get(k) for k in ('kind', 'reviewStatus', 'aiReviewAt') if k in meta},
            'steps': steps_view,
        }

        user_block = server.append_block_if_missing('', 'PROCEDURE_TEMPLATE', json.dumps(input_payload, ensure_ascii=False), replace=True)
        messages = [
            {'role': 'system', 'content': server.PROCEDURE_REVIEW_SYSTEM_PROMPT},
            {'role': 'user', 'content': user_block},
        ]

        # Apply rate limiting and concurrency gating only after cheap validation succeeds.
        if not server.consume_default_ai_rate_limit(overrides, client_id=str(getattr(current_user, 'id', '') or ''), bucket_suffix='case_ai_review'):
            return server.rate_limit_response()
        if server.is_shared_default_ai_quota(overrides):
            slot_acquired, active_info = server.acquire_ai_generation_slot(current_user)
            if not slot_acquired:
                return (
                    jsonify({
                        'error': 'ai_busy',
                        'message': server._default_ai_busy_message(active_info),
                    }),
                    429,
                )
        else:
            custom_slot_acquired, custom_active_info = server.acquire_custom_ai_generation_slot(current_user)
            if not custom_slot_acquired:
                limit = int((custom_active_info or {}).get('limit') or server.AI_CUSTOM_MAX_IN_FLIGHT or 0)
                in_flight = int((custom_active_info or {}).get('in_flight') or limit or 0)
                return (
                    jsonify({
                        'error': 'ai_busy',
                        'message': f'Custom upstream AI busy ({in_flight}/{limit}). Please try again shortly.',
                    }),
                    429,
                )

        review_json = server.call_llm_json(messages, overrides)
        if not isinstance(review_json, dict):
            return jsonify({'error': 'invalid_upstream', 'message': 'Unable to parse upstream AI review response'}), 502

        dry_run = bool(data.get('dryRun') or data.get('dry_run'))
        reviewed_at = utcnow().isoformat() + 'Z'
        if not dry_run:
            meta['aiReview'] = review_json
            meta['aiReviewAt'] = reviewed_at
            meta['reviewStatus'] = meta.get('reviewStatus') or 'ai_reviewed'
            content_obj['meta'] = meta
            case.content = json.dumps(content_obj, ensure_ascii=False)
            db.session.commit()

        return jsonify({
            'ok': True,
            'dryRun': dry_run,
            'caseId': case.id,
            'aiReviewAt': reviewed_at,
            'review': review_json,
        }), 200
    except Exception as exc:
        db.session.rollback()
        return jsonify({'message': 'Error running AI review', 'error': 'An internal error occurred'}), 500
    finally:
        if slot_acquired:
            server.release_ai_generation_slot()
        if custom_slot_acquired:
            server.release_custom_ai_generation_slot()

@cases_bp.route('/api/cases/<int:id>', methods=['DELETE'])
@token_required
def delete_case(current_user, id):
    case = TestCase.query.filter_by(id=id, user_id=current_user.id).first()
    if not case:
        return jsonify({'message': 'Case not found'}), 404
    precondition = check_revision(case)
    if precondition is not None:
        return precondition
        
    try:
        CaptureDescriptionDecisionRevision.query.filter_by(case_id=case.id).delete()
        db.session.delete(case)
        db.session.commit()
        return jsonify({'message': 'Case deleted successfully'}), 200
    except StaleDataError:
        return conflict(id)
    except Exception as e:
        db.session.rollback()
        return jsonify({'message': 'Error deleting case', 'error': str(e)}), 500


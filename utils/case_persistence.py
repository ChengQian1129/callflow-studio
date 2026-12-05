"""Case write preconditions and transactional, account-bound retry receipts."""
import hashlib
import json
import re

from flask import jsonify, request
from sqlalchemy import inspect, text

from database import db, TestCase, CaseWriteOperation, CaptureDescriptionDecisionRevision


def ensure_case_persistence_schema(engine):
    """Idempotent additive upgrade; caller owns the deployment/startup boundary."""
    if 'test_case' in inspect(engine).get_table_names():
        columns = {column['name'] for column in inspect(engine).get_columns('test_case')}
        if 'revision' not in columns:
            with engine.begin() as connection:
                connection.execute(text('ALTER TABLE test_case ADD COLUMN revision INTEGER NOT NULL DEFAULT 1'))
    CaseWriteOperation.__table__.create(engine, checkfirst=True)
    CaptureDescriptionDecisionRevision.__table__.create(engine, checkfirst=True)


def case_response(payload, status=200):
    response = jsonify(payload)
    if isinstance(payload, dict) and isinstance(payload.get('revision'), int):
        response.set_etag(str(payload['revision']))
    response.headers['Cache-Control'] = 'private, no-store'
    return response, status


def check_revision(case):
    value = request.headers.get('If-Match', '')
    if not value:
        return case_response({'error': 'case_revision_required',
            'message': 'Reload this case before saving or deleting it.'}, 428)
    if not re.fullmatch(r'"[1-9][0-9]{0,18}"', value):
        return case_response({'error': 'invalid_case_revision', 'message': 'A valid Case revision is required.'}, 400)
    if int(value[1:-1]) != case.revision:
        return conflict(case.id)
    return None


def conflict(case_id):
    # Roll back pending ORM edits before inspecting/returning the current version.
    db.session.rollback()
    current = db.session.get(TestCase, case_id)
    return case_response({'error': 'case_revision_conflict',
        'message': 'This case changed elsewhere. Your draft is kept. Open the latest version from My Cases or save your work as a new private case.',
        'current_revision': current.revision if current else None}, 409)


class WriteOperation:
    def __init__(self, user_id, data):
        self.user_id = user_id
        self.key = request.headers.get('Idempotency-Key')
        if self.key is not None and not re.fullmatch(r'[A-Za-z0-9_-]{16,80}', self.key):
            raise ValueError('A valid save operation ID is required.')
        self.digest = hashlib.sha256(json.dumps({'method': request.method,
            'path': request.path, 'if_match': request.headers.get('If-Match'), 'data': data},
            sort_keys=True, separators=(',', ':'), ensure_ascii=False).encode()).hexdigest()

    def replay(self):
        if not self.key:
            return None
        receipt = db.session.get(CaseWriteOperation, (self.user_id, self.key))
        if receipt is None:
            return None
        if receipt.request_sha256 != self.digest:
            return case_response({'error': 'save_operation_reused',
                'message': 'This save operation belongs to a different draft. Keep your work and start a new save.'}, 409)
        case = db.session.get(TestCase, receipt.case_id)
        from utils.content_access import visible_case
        from database import User
        if case is None or case.user_id != self.user_id or not visible_case(case, db.session.get(User, self.user_id)):
            return case_response({'error': 'saved_case_unavailable',
                'message': 'The original save completed, but that case is no longer available. Your draft is kept.'}, 409)
        result = json.loads(receipt.result_json)
        if result.get('created_at') != (case.created_at.isoformat() if case.created_at else None):
            return case_response({'error': 'saved_case_unavailable',
                'message': 'The original saved Case is no longer available. Your draft is kept.'}, 409)
        result['replayed'] = True
        return case_response(result, receipt.status_code)

    def record(self, case, status):
        db.session.flush()  # Assign ID/version and detect concurrent ORM writes.
        # Existing consumers may use content on ordinary writes. Receipts only
        # retain metadata; retries need acknowledgement, not a historical reader.
        result = case.to_dict()
        if self.key:
            metadata = {key: value for key, value in result.items() if key != 'content'}
            db.session.add(CaseWriteOperation(user_id=self.user_id, operation_id=self.key,
                request_sha256=self.digest, case_id=case.id,
                result_json=json.dumps(metadata), status_code=status))
        return result

"""Ordinary signed-in Build ingestion; unrelated to lab execution and releases."""
import gzip
import hashlib
from pathlib import Path
import re
import threading

from flask import Blueprint, Response, current_app, jsonify, request, send_file
from itsdangerous import BadData, URLSafeTimedSerializer

from database import db, User
from utils.auth_helpers import token_required
from utils.capture_analysis_profiles import available_analysis_profiles
from utils.capture_description_case_reference import compare_reference, reference_options as case_reference_options
from utils.capture_description_focus import (
    DRAFT_STYLES, available as focus_available, draft_description, draft_signal_flow, flow_draft_available, focus_descriptions, replay_digest,
)
from utils.capture_description_pfcp import assess_downlink_reports
from utils.capture_description_registration import assess_registration_outcomes
from utils.capture_description_replay import record_focus, replay_focus, revalidate_comparison
from utils.capture_description_visio import (
    paging_radio_comparison, preserve_visio_candidate_ids, reference_options,
    reviewed_registration_comparisons, visio_candidate,
)
from utils.capture_descriptions import MAX_SCOPE, describe_aka_sequence, describe_selection, selected_observations
from utils.capture_import import CaptureImportError, CaptureImportStore, MESSAGE_ID, SESSION_ID
from utils.capture_analysis_export import analysis_export
from utils.capture_rotation import MAX_ROTATION_PARTS, mergecap_path
from utils.capture_preview import CaptureRead, CaptureReadError, HASH, exact_args, int_arg, text_arg


capture_imports_bp = Blueprint('capture_imports', __name__)
_store_lock = threading.Lock()
READ_ACCESS_SECONDS = 3600


def capture_store():
    store = current_app.extensions.get('capture_import_store')
    if store is None:
        with _store_lock:
            store = current_app.extensions.get('capture_import_store')
            if store is None:
                store = CaptureImportStore(
                    current_app.config.get('CAPTURE_IMPORT_ROOT', Path(current_app.instance_path) / 'capture-imports'),
                    current_app.config.get('CAPTURE_IMPORT_TSHARK'),
                    timeout=current_app.config.get('CAPTURE_IMPORT_TIMEOUT', 120))
                current_app.extensions['capture_import_store'] = store
    return store


@capture_imports_bp.after_request
def private_response(response):
    response.headers['Cache-Control'] = 'private, no-store'
    response.headers['X-Content-Type-Options'] = 'nosniff'
    return response


@capture_imports_bp.errorhandler(FileNotFoundError)
def not_found(_error):
    return jsonify(message='Capture import not found.'), 404


@capture_imports_bp.errorhandler(CaptureImportError)
def invalid_import(error):
    return jsonify(message=str(error)), 400


@capture_imports_bp.errorhandler(CaptureReadError)
def capture_read_error(error):
    return jsonify(message=str(error)), error.status


def read_access_serializer():
    return URLSafeTimedSerializer(current_app.config['SECRET_KEY'], salt='callflow.capture-read.v1',
                                  signer_kwargs={'digest_method': hashlib.sha256})


def password_revision(user):
    return user.password_changed_at and user.password_changed_at.isoformat()


@capture_imports_bp.post('/api/capture-imports/<identity>/read-access')
@token_required
def issue_read_access(current_user, identity):
    args = exact_args(request.get_json(silent=True), {'caseId'})
    case_id = int_arg(args['caseId'], 1) if 'caseId' in args else None
    reading = CaptureRead(capture_store(), current_user, identity, case_id)
    credential = read_access_serializer().dumps({
        'owner': current_user.id, 'passwordRevision': password_revision(current_user),
        'resource': reading.resource,
    })
    return jsonify(credential=credential, expiresIn=READ_ACCESS_SECONDS, resource=reading.resource)


@capture_imports_bp.post('/api/capture-imports/mcp/read')
def delegated_read():
    header = request.headers.get('Authorization', '')
    invalid = {'message': 'Capture read access is invalid or has expired.'}
    if not header.startswith('Bearer ') or len(header) > 2048:
        return jsonify(invalid), 401
    try:
        grant = read_access_serializer().loads(header[7:], max_age=READ_ACCESS_SECONDS)
    except BadData:
        return jsonify(invalid), 401
    user = db.session.get(User, grant['owner'])
    if not user or password_revision(user) != grant['passwordRevision']:
        return jsonify(invalid), 401
    body = exact_args(request.get_json(silent=True), {'tool', 'arguments'})
    tool = text_arg(body.get('tool'), 50)
    resource = grant['resource']
    reading = CaptureRead(capture_store(), user, resource['assetId'], resource.get('caseId'), expected=resource)
    operations = {'list_capture_messages': reading.list, 'read_capture_observation': reading.read,
                  'resolve_capture_preview': reading.preview}
    if tool not in operations:
        raise CaptureReadError('Unknown capture read tool.')
    return jsonify(operations[tool](body.get('arguments', {})))


@capture_imports_bp.post('/api/capture-imports/preview-link')
@token_required
def open_preview_link(current_user):
    body = exact_args(request.get_json(silent=True), {'assetId', 'pcapSha256', 'decodeRevision',
                                                      'caseId', 'caseRevision', 'stepId', 'messageId', 'fieldId'})
    focus = {key: body[key] for key in ('stepId', 'messageId') if key in body}
    resource = {key: value for key, value in body.items() if key not in focus and key != 'fieldId'}
    asset_id = text_arg(resource.get('assetId'), 32)
    if ('caseId' in resource) != ('caseRevision' in resource):
        raise CaptureReadError('Invalid Preview link.')
    if 'caseRevision' in resource:
        int_arg(resource['caseRevision'], 1)
    for key in ('pcapSha256', 'decodeRevision'):
        if not HASH.fullmatch(text_arg(resource.get(key), 64)):
            raise CaptureReadError('Invalid Preview link.')
    reading = CaptureRead(capture_store(), current_user, asset_id, resource.get('caseId'), expected=resource)
    result = reading.preview(focus, browser=True)
    if 'fieldId' in body:
        step = next(step for step in result['steps'] if step['id'] == result['focusId'])
        result['fieldPath'] = reading.field_path(step['capture']['messageIds'][0], text_arg(body['fieldId'], 1024))
    return jsonify(result)


@capture_imports_bp.route('/api/capture-imports/capabilities', methods=['GET'])
@token_required
def capabilities(current_user):
    return jsonify(**capture_store().preflight(), formats=['pcap', 'pcapng'], analysisProfiles=available_analysis_profiles(),
                   maxParts=MAX_ROTATION_PARTS if mergecap_path(capture_store().executable) else 1,
                   descriptionScopeLimit=MAX_SCOPE,
                   maxBytes=current_app.config.get('MAX_CONTENT_LENGTH') or 50 * 1024 * 1024)


@capture_imports_bp.route('/api/capture-imports', methods=['POST'])
@token_required
def upload(current_user):
    store = capture_store()
    if not store.preflight()['available']:
        return jsonify(message=store.preflight()['reason']), 503
    files = request.files.getlist('file')
    max_bytes = current_app.config.get('MAX_CONTENT_LENGTH') or 50 * 1024 * 1024
    if 2 <= len(files) <= MAX_ROTATION_PARTS and request.form.get('importId'):
        job = store.create_rotation(current_user.id, request.form['importId'],
                                    [(file.filename or '', file.stream) for file in files], max_bytes)
        return jsonify(job), 202
    if len(files) != 1:
        raise CaptureImportError('Select a PCAP or PCAPNG file, or reserve an ordered set of capture parts.')
    job = store.create(current_user.id, files[0].stream, files[0].filename or '',
                       max_bytes,
                       request.form.get('decoderProfile', 'auto'), import_id=request.form.get('importId'))
    return jsonify(job), 202


@capture_imports_bp.route('/api/capture-imports/intent', methods=['POST'])
@token_required
def intent(current_user):
    data = request.get_json(silent=True)
    if not isinstance(data, dict) or not isinstance(data.get('decoderProfile', 'auto'), str):
        raise CaptureImportError('Invalid capture import request.')
    job = capture_store().reserve(current_user.id, data.get('id'), data.get('filename'), data.get('size'),
                                  current_app.config.get('MAX_CONTENT_LENGTH') or 50 * 1024 * 1024,
                                  data.get('decoderProfile', 'auto'), data.get('nodeConfig'), fxt=data.get('fxt'),
                                  analysis_profile=data.get('analysisProfile'), parts=data.get('parts'),
                                  ftp_control_port=data.get('ftpControlPort'))
    return jsonify(job), 202


@capture_imports_bp.route('/api/capture-imports/<identity>/retry', methods=['POST'])
@token_required
def retry(current_user, identity):
    data = request.get_json(silent=True)
    profile = data.get('decoderProfile', 'auto') if isinstance(data, dict) else 'auto'
    return jsonify(capture_store().retry(current_user.id, identity, profile)), 202


@capture_imports_bp.route('/api/capture-imports/<identity>', methods=['GET', 'DELETE'])
@token_required
def job(current_user, identity):
    store = capture_store()
    return jsonify(store.cancel(current_user.id, identity) if request.method == 'DELETE'
                   else store.public_job(current_user.id, identity))


@capture_imports_bp.route('/api/capture-imports/<identity>/messages', methods=['GET'])
@token_required
def messages(current_user, identity):
    return jsonify(capture_store().list_messages(current_user.id, identity, _page(), *_message_filters()))


def _page():
    try:
        page = int(request.args.get('page', '0'))
    except ValueError:
        raise CaptureImportError('Invalid message page.') from None
    if not 0 <= page <= 250_000:
        raise CaptureImportError('Invalid message page.')
    return page


@capture_imports_bp.get('/api/capture-imports/<identity>/sessions')
@token_required
def sessions(current_user, identity):
    query = request.args.get('q', '').strip()
    outcome = request.args.get('outcome', '')
    focus = request.args.get('focus')
    case_id = request.args.get('caseId')
    case_revision = request.args.get('caseRevision')
    decode_revision = request.args.get('decodeRevision')
    kind = request.args.get('kind', 'sip')
    outcomes = ('success', 'failure', 'late', 'timeout', 'incomplete') if kind == 'fxt' else (
        'connected', 'released', 'rejected', 'cancelled', 'challenged', 'partial')
    if (len(query) > 512 or kind not in ('sip', 'fxt') or (outcome and outcome not in outcomes)
            or focus is not None and not MESSAGE_ID.fullmatch(focus)
            or any(value is not None and (not value.isascii() or not value.isdecimal() or len(value) > 15)
                   for value in (case_id, case_revision))
            or decode_revision is not None and not HASH.fullmatch(decode_revision)):
        raise CaptureImportError('Invalid session filter.')
    store = capture_store()
    reading = CaptureRead(store, current_user, identity, int(case_id) if case_id is not None else None)
    if (case_revision is not None and int(case_revision) != reading.resource.get('caseRevision')
            or decode_revision is not None and decode_revision != reading.resource['decodeRevision']):
        raise CaptureReadError('This capture or Case revision has changed.', 409)
    if reading.case and focus not in reading.case_messages:
        focus = next(iter(reading.case_messages))
    return jsonify(resource=reading.resource, **store.list_sessions(
        current_user.id, identity, _page(), query, outcome, focus, kind, request.args.get('templateFilter') == '1'))


@capture_imports_bp.post('/api/capture-imports/<identity>/similar-cases')
@token_required
def similar_cases(current_user, identity):
    from utils.capture_diagnostics import find_similar_cases
    data = exact_args(request.get_json(silent=True), {'messageId', 'pcapSha256', 'caseId', 'decodeRevision', 'caseRevision'})
    message_id = text_arg(data.get('messageId'), 50)
    digest = text_arg(data.get('pcapSha256'), 64)
    if not MESSAGE_ID.fullmatch(message_id) or not HASH.fullmatch(digest):
        raise CaptureImportError('Invalid capture observation.')
    case_id = int_arg(data['caseId'], 1) if 'caseId' in data else None
    reading = CaptureRead(capture_store(), current_user, identity, case_id)
    if reading.resource['pcapSha256'] != digest or any(
        key in data and data[key] != reading.resource.get(key) for key in ('decodeRevision', 'caseRevision')
    ):
        raise CaptureReadError('This capture or Case revision has changed.', 409)
    return jsonify(find_similar_cases(reading, current_user, message_id))


def _message_filters():
    query = request.args.get('q', '').strip()
    protocol = request.args.get('protocol', '').strip()
    context = {key: request.args.get(key, '').strip() for key in ('ranUeId', 'amfUeId', 'sctpScope', 'sessionId',
               'radioUeId', 'radioDirection', 'radioBearerType', 'radioBearerId', 'radioScope', 'template', 'ftpStream')}
    if len(query) > 512 or len(protocol) > 32 or any(len(value) > 48 for value in context.values()):
        raise CaptureImportError('The message filter is too long.')
    if context['sessionId'] and not SESSION_ID.fullmatch(context['sessionId']):
        raise CaptureImportError('Invalid session filter.')
    if context['template'] not in ('', 'visible', 'bookmarks', 'all'):
        raise CaptureImportError('Invalid FXT match filter.')
    if context['ftpStream'] and not re.fullmatch(r'[0-9]{1,10}', context['ftpStream']):
        raise CaptureImportError('Invalid FTP connection filter.')
    return query, protocol, context


@capture_imports_bp.post('/api/capture-imports/<identity>/analysis-export')
@token_required
def export_analysis(current_user, identity):
    body = exact_args(request.get_json(silent=True), {'messageIds', 'caseId', 'caseRevision', 'pcapSha256', 'decodeRevision'})
    if 'caseId' in body or 'caseRevision' in body:
        reading = _description_read(current_user, identity, body)
    else:
        if 'pcapSha256' in body or 'decodeRevision' in body:
            raise CaptureReadError('Supply the revision with a saved Case.')
        reading = CaptureRead(capture_store(), current_user, identity)
    query, protocol, context = _message_filters()
    file = analysis_export(reading, body.get('messageIds'), query, protocol, context)
    size = file.seek(0, 2)
    file.seek(0)
    response = send_file(file, mimetype='application/x-ndjson', as_attachment=True,
                         download_name='capture-analysis.ndjson', conditional=False)
    response.headers['Content-Length'] = str(size)
    return response


@capture_imports_bp.route('/api/capture-imports/<identity>/message-ids', methods=['GET'])
@token_required
def message_ids(current_user, identity):
    return jsonify(messageIds=capture_store().list_message_ids(current_user.id, identity, *_message_filters()))


@capture_imports_bp.route('/api/capture-imports/<identity>/preview', methods=['POST'])
@token_required
def preview(current_user, identity):
    data = request.get_json(silent=True)
    selected = data.get('messageIds') if isinstance(data, dict) else None
    focus = data.get('focusMessageId') if isinstance(data, dict) else None
    return jsonify(capture_store().project(current_user.id, identity, selected, review=True, focus_message=focus))


@capture_imports_bp.route('/api/capture-imports/<identity>/draft', methods=['POST'])
@token_required
def draft(current_user, identity):
    data = request.get_json(silent=True)
    selected = data.get('messageIds') if isinstance(data, dict) else None
    return jsonify(capture_store().project(current_user.id, identity, selected))


_DESCRIPTION_RESOURCE = {'pcapSha256', 'decodeRevision', 'caseId', 'caseRevision'}


def _description_read(current_user, identity, body):
    expected = {'assetId': identity}
    for key in ('pcapSha256', 'decodeRevision'):
        value = text_arg(body.get(key), 64)
        if not HASH.fullmatch(value):
            raise CaptureReadError('A valid capture hash and decode revision are required.')
        expected[key] = value
    if 'caseId' in body or 'caseRevision' in body:
        expected.update(caseId=int_arg(body.get('caseId'), 1),
                        caseRevision=int_arg(body.get('caseRevision'), 1))
    return CaptureRead(capture_store(), current_user, identity, expected.get('caseId'), expected=expected)


@capture_imports_bp.post('/api/capture-imports/<identity>/description-scope')
@token_required
def description_scope(current_user, identity):
    body = exact_args(request.get_json(silent=True), _DESCRIPTION_RESOURCE)
    reading = _description_read(current_user, identity, body)
    return jsonify(resource=reading.resource, limit=MAX_SCOPE,
                   savedMessageIds=list(reading.case_messages) if reading.case else None)


@capture_imports_bp.post('/api/capture-imports/<identity>/description-focus-replay')
@token_required
def description_focus_replay(current_user, identity):
    body = exact_args(request.get_json(silent=True), _DESCRIPTION_RESOURCE | {'receiptId', 'decisionRevision'})
    reading = _description_read(current_user, identity, body)
    revision = None
    if 'decisionRevision' in body:
        if reading.case is None:
            raise CaptureReadError('A current private Case revision is required.')
        revision = int_arg(body['decisionRevision'], 1, reading.case.revision)
    return jsonify(replay_focus(reading, text_arg(body.get('receiptId'), 64), decision_revision=revision))


@capture_imports_bp.post('/api/capture-imports/<identity>/description-candidates')
@token_required
def description_candidates(current_user, identity):
    body = exact_args(request.get_json(silent=True), _DESCRIPTION_RESOURCE | {
        'messageIds', 'question', 'visioReference', 'caseReference', 'comparisonReceiptId', 'draftRequest', 'draftFlow'})
    if 'caseReference' in body and 'visioReference' in body:
        raise CaptureReadError('Choose one reference for this comparison.')
    reading = _description_read(current_user, identity, body)
    question = text_arg(body.get('question', ''), 500).strip()
    comparison_id = text_arg(body['comparisonReceiptId'], 64) if 'comparisonReceiptId' in body else None
    draft_flow = 'draftFlow' in body
    if draft_flow and (body['draftFlow'] is not True or 'draftRequest' in body or question or comparison_id is not None):
        raise CaptureReadError('Draft the verified flow without a separate question or draft request.')
    draft = None
    if 'draftRequest' in body:
        draft = exact_args(body['draftRequest'], {'candidateId', 'style'})
        draft = {key: text_arg(draft.get(key), limit) for key, limit in (('candidateId', 150), ('style', 12))}
        if not draft['candidateId'] or draft['style'] not in DRAFT_STYLES:
            raise CaptureReadError('Choose a valid note style and evidence candidate.')
    if comparison_id is not None and (question or draft or not HASH.fullmatch(comparison_id)):
        raise CaptureReadError('A comparison recheck requires a valid receipt without a new question.')
    records = [] if question or comparison_id or 'caseReference' in body else None
    rows = selected_observations(reading, body.get('messageIds'))
    verified_paths = {} if 'visioReference' in body or 'caseReference' in body else None
    aka_assessments = {}
    registration = assess_registration_outcomes(reading, rows)
    pfcp_report = assess_downlink_reports(reading, rows)
    batch = describe_selection(reading, rows, registration=registration, focus_records=records,
                               pfcp_report=pfcp_report, verified_paths=verified_paths, aka_assessments=aka_assessments)
    aka_sequence = describe_aka_sequence(reading, rows, aka_assessments, batch)
    if 'visioReference' in body:
        batch['visio'], candidate = visio_candidate(reading, rows, body['visioReference'],
                                                   batch['candidates'], verified_paths, pfcp_report=pfcp_report)
        if candidate:
            batch['candidates'] = [item for item in batch['candidates'] if item['id'] != candidate['id']]
            batch['candidates'].append(candidate)
        radio_comparison = paging_radio_comparison(reading, body['visioReference'], batch['candidates'])
        if radio_comparison:
            batch.setdefault('visioComparisons', []).append(radio_comparison)
    reference = body.get('visioReference')
    if reference:
        for comparison in reviewed_registration_comparisons(reading, rows, registration, reference,
                                                            batch['candidates'], aka_assessments, aka_sequence):
            batch.setdefault('visioComparisons', []).append(comparison)
    preserve_visio_candidate_ids(batch['candidates'])
    case_reference = body.get('caseReference')
    if 'caseReference' in body:
        batch['caseComparison'] = compare_reference(current_user, reading, case_reference,
                                                     batch['candidates'], records, verified_paths)
    if question or draft or draft_flow:
        def retain(exchange):
            return record_focus(reading, body['messageIds'], reference, batch, exchange, case_reference=case_reference)

    if draft_flow:
        batch['focus'] = draft_signal_flow(batch, rows, reading, record_result=retain)
    elif draft:
        batch['focus'] = draft_description(batch, draft['candidateId'], draft['style'], question, reading,
                                           record_result=retain)
    elif question:
        by_id = {record['id']: record for record in records}
        for candidate in batch['candidates']:
            if candidate.get('source') and candidate['status'] == 'supported_match':
                record = by_id.setdefault(candidate['id'], {'id': candidate['id']})
                record.update(sourceReference=candidate['source']['reference'], title=candidate['title'],
                              witnessFrames=[witness['fieldFrame'] for witness in candidate['witnesses']])
        batch['focus'] = focus_descriptions(batch, list(by_id.values()), question, reading, record_result=retain)
    if question or draft or draft_flow:
        if derived := batch['focus'].pop('derivedCandidate', None):
            batch['comparisonCandidate'] = derived
        if drafts := batch['focus'].pop('derivedCandidates', None):
            batch['draftCandidates'] = drafts
    else:
        batch['focusAvailable'] = focus_available(reading)
        batch['flowDraftAvailable'] = flow_draft_available(reading)
    if comparison_id:
        replayed = revalidate_comparison(reading, comparison_id, body['messageIds'], reference, case_reference,
                                         batch, records, rows=rows)
        if isinstance(replayed, list):
            batch['draftCandidates'] = replayed
        else:
            batch['comparisonCandidate'] = replayed
    if options := reference_options():
        batch['visioReferences'] = options
    # Keep author decisions stable across scopes without changing historical AI receipt hashes.
    def bind_proposal(candidate):
        return {**candidate, 'proposalSha256': replay_digest({
            'producer': candidate.get('producer', batch['producer']),
            'proposal': {k: v for k, v in candidate.items()
                         if k not in ('id', 'previousIds', 'producer', 'defaultSelected')},
        })}
    batch['candidates'] = [bind_proposal(candidate) for candidate in batch['candidates']]
    if 'comparisonCandidate' in batch:
        batch['comparisonCandidate'] = bind_proposal(batch['comparisonCandidate'])
    if 'draftCandidates' in batch:
        batch['draftCandidates'] = [bind_proposal(candidate) for candidate in batch['draftCandidates']]
    return jsonify(batch)


@capture_imports_bp.post('/api/capture-imports/<identity>/description-case-references')
@token_required
def description_case_references(current_user, identity):
    body = exact_args(request.get_json(silent=True), _DESCRIPTION_RESOURCE)
    reading = _description_read(current_user, identity, body)
    return jsonify(references=case_reference_options(current_user, reading))


@capture_imports_bp.route('/api/capture-imports/<identity>/messages/<message_id>', methods=['GET'])
@token_required
def detail(current_user, identity, message_id):
    path = capture_store().detail_file(current_user.id, identity, message_id)
    if path.suffix == '.json':
        return send_file(path, mimetype='application/json', conditional=False)

    def stream_fields():
        with gzip.open(path, 'rb') as fields:
            while chunk := fields.read(64 * 1024):
                yield chunk

    return Response(stream_fields(), mimetype='application/json')


@capture_imports_bp.route('/api/capture-imports/<identity>/original', methods=['GET'])
@token_required
def original(current_user, identity):
    store = capture_store()
    data = store.read(current_user.id, identity)
    if data['state'] != 'ready':
        raise FileNotFoundError
    return send_file(store.directory(current_user.id, identity) / 'original',
                     mimetype='application/octet-stream', as_attachment=True,
                     download_name=Path(data['filename']).stem + '.' + data['format'], conditional=False)


@capture_imports_bp.get('/api/capture-imports/<identity>/parts/<int:ordinal>')
@token_required
def original_part(current_user, identity, ordinal):
    path, name = capture_store().original_part(current_user.id, identity, ordinal)
    return send_file(path, mimetype='application/octet-stream', as_attachment=True,
                     download_name=name, conditional=False)

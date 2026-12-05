"""Attach a curated Visio note only when its reviewed observation resolves in the upload."""
import json
from pathlib import Path
import re

from utils.capture_description_pfcp import REPORT_TEXT, report_candidate, unique_downlink_report
from utils.capture_description_radio import PRODUCER as RADIO_PAGING_PRODUCER
from utils.capture_description_recovery import assess_reviewed_registration, reviewed_http_matches
from utils.capture_descriptions import (
    AKA_CONFIRMATION_URI, AKA_RESULT_PRODUCER, AKA_SUBMISSION_PRODUCER, NAS_SECURITY_PRODUCER, UnboundHeader, exchange_header,
    field_witness, owned_json_string, same_capture_interface,
)
from utils.capture_description_registration import (
    registration_entrance, registration_identity,
    registration_identity_request_comparison, registration_nr_location, registration_sms_comparison, registration_suci_comparison,
)
from utils.capture_description_subscription import PRODUCER as SUBSCRIPTION_PRODUCER
from utils.capture_preview import CaptureReadError, HASH, exact_args, field_nodes, text_arg
from utils.capture_registration_review import decoded_field_name
from utils.content_access import public_operation_text_is_safe
from utils.visio_description_rules import pfcp_downlink_report_range
from utils.visio_source_cases import load_source_cases, source_case_recording_review, source_case_recording_reviews


CASE_ID = 'visio-initial-nr-registration-embb'
NOTE_ID = 'visio-31-2006'
SMS_NOTE_ID = 'visio-31-3123'
NR_LOCATION_NOTE_ID = 'visio-31-3104'
SUCI_NOTE_ID = 'visio-31-1562'
IDENTITY_REQUEST_NOTE_ID = 'visio-31-1353'
SUBSCRIPTION_NOTE_ID = 'visio-31-1564'
RECOVERY_NOTE_ID = 'visio-31-1751'
ACTIVATION_NOTE_ID = 'visio-31-1736'
ALLOWED_NSSAI_NOTE_ID = 'visio-31-1626'
SMSF_DISCOVERY_NOTES = {
    '1693': ('AMF discovery of SMSF service', 'AMF → NRF requests the SMSF service and receives HTTP 200.'),
    '1715': ('Discovery for SMSF registration in UDM', 'SMSF → NRF requests the UDM context management service and receives HTTP 200.'),
    '1719': ('Discovery for SMS subscription retrieval', 'SMSF → NRF requests the UDM subscription data service and receives HTTP 200.'),
}
AUTHENTICATION_NOTES = {
    '1391': ('Sends RES* to AUSF', 'The reviewed UE authentication response precedes the captured 5G AKA confirmation request. '
             'The drawing describes the AMF checking HRES* against HXRES* before submitting RES*.'),
    '1392': ('Confirms 5G AKA success', 'The captured 5G AKA confirmation request and response match the reviewed exchange. '
             'The reviewed response reports AUTHENTICATION_SUCCESS. The drawing describes the AUSF comparing RES* with XRES*.'),
    '1393': ('Starts NAS security', 'After the successful 5G AKA confirmation, the recording shows NAS Security Mode Command '
             'and Security Mode Complete. The linked observations identify their NGAP carriers.'),
}
PAGE_AUTHENTICATION_PRODUCERS = {
    '1391': AKA_SUBMISSION_PRODUCER,
    '1392': AKA_RESULT_PRODUCER,
    '1393': NAS_SECURITY_PRODUCER,
}
PAGING_CASE_ID = 'visio-network-triggered-service-request'
PAGING_REPORT_NOTE_ID = 'vsdx:83:1748'
PAGING_RADIO_NOTE_ID = 'vsdx:83:1737'
PAGING_RULE_PATH = Path(__file__).resolve().parents[1] / 'lab-data/visio-source-cases/network-triggered-service-request.migration.json'
PRODUCER = 'visio-registration-callback/1'
PAGE_COMPARISON = 'compare-current-capture'
COMPARISON_PRODUCER = 'visio-registration-callback-comparison/1'
CORRELATED_PRODUCER = 'visio-registration-callback-comparison/2'
_REGISTRATION_URI = re.compile(r'/nudm-uecm/v[0-9]+/(imsi-[0-9]+)/registrations/amf-3gpp-access')
_CALLBACK_FIELDS = {'json.value.string', 'json.3gpp.deregCallbackUri'}
_SUPI_FIELDS = {'json.value.string', 'json.3gpp.supi'}


def reference_options():
    options = []
    pages = {CASE_ID: '4', PAGING_CASE_ID: '18'}
    for (bundle, _), (revision, _) in source_case_recording_reviews():
        case = bundle['case']
        case_id = case['id']
        if case_id not in pages:
            continue
        choices = [(PAGE_COMPARISON, 'Compare with current capture')]
        choices.extend((item['id'], item['label']) for item in case['recordedScenarios']['items'])
        options.extend({'caseId': case_id, 'revision': revision, 'recordingId': identity,
                        'label': f"{case['title']} / page {pages[case_id]} / {label}"} for identity, label in choices)
    return options


def _confirmed_subscriber(reading, rows, callback, witness, exchanges, verified_paths):
    """Use only request/response pairs already verified in this same selection."""
    subscriber = _REGISTRATION_URI.fullmatch(callback['http']['path'])[1]
    matches = []
    for pair in exchanges:
        if not AKA_CONFIRMATION_URI.fullmatch(verified_paths.get(pair['id'], '') or ''):
            continue
        request_header, response_header = pair['witnesses']
        request = rows[request_header['messageId']]
        response = rows[response_header['messageId']]
        if (request['http']['method'] != 'PUT' or response['http']['status'] != '200'
                or request['src'] != callback['src']
                or not same_capture_interface(response_header, witness)):
            continue
        roots = reading._field_roots(response['id'], response)
        identifier = owned_json_string(roots, response, '/supi', _SUPI_FIELDS)
        result = owned_json_string(roots, response, '/authResult', {'json.value.string'})
        if not identifier or not result or identifier[0] != subscriber or result[0] != 'AUTHENTICATION_SUCCESS':
            continue
        if identifier[1][0] != result[1][0]:
            continue
        frame = re.match(r'frame-([0-9]+)\.', identifier[1][0])
        if not frame or not response_header['fieldFrame'] <= int(frame[1]) < witness['fieldFrame']:
            continue
        evidence = field_witness(response, int(frame[1]), identifier[1])
        if evidence and same_capture_interface(evidence, witness):
            matches.append([request_header, evidence])
    return matches[0] if len(matches) == 1 else []


def _is_registration_request(message):
    http = message.get('http', {})
    return (message['protocol'] == 'HTTP2' and http.get('kind') == 'request'
            and http.get('method') == 'PUT' and _REGISTRATION_URI.fullmatch(http.get('path') or ''))


def _compare_aka_confirmation(assessments):
    """Shape 1392 requires a unique confirmation and an authentication success."""
    if len(assessments) > 1:
        return 'ambiguous', 'More than one verified 5G AKA confirmation is selected. Narrow the capture scope.', []
    if not assessments:
        return 'insufficient_coverage', 'Select a verified 5G AKA confirmation request and its final response.', []
    (value, reason, witnesses), = assessments.values()
    if value is None:
        return 'unresolved', reason, witnesses
    if value == 'AUTHENTICATION_FAILURE':
        return 'supported_not_applicable', 'The selected confirmation reports authentication failure.', witnesses
    return ('supported_match', 'The selected 5G AKA confirmation response reports AUTHENTICATION_SUCCESS. '
            'The drawing describes the AUSF comparing RES* with XRES*.', witnesses)


def registration_comparisons(reading, rows, registration, reference, *, reviewed_sms=None):
    # The page reference has already passed the revision and access checks.
    entry = next(item for item in load_source_cases() if item['case']['id'] == CASE_ID)
    entrance = registration_entrance(reading, rows)
    identity = registration_identity(entrance)
    rules = (
        (SMS_NOTE_ID, 'SMS over NAS', 'SMS over NAS in Registration Accept', 'visio-registration-sms-result/1',
         lambda: reviewed_sms if reviewed_sms is not None else registration_sms_comparison(registration)),
        (NR_LOCATION_NOTE_ID, 'NR user location', 'NR user location in the Initial UE Message',
         'visio-registration-nr-location/1', lambda: registration_nr_location(reading, entrance)),
        (SUCI_NOTE_ID, 'SUCI protection scheme example', 'SUCI protection in the initial Registration Request',
         'visio-initial-registration-suci-comparison/2', lambda: registration_suci_comparison(entrance, identity)),
        (IDENTITY_REQUEST_NOTE_ID, 'Identity request when SUCI is absent', None, None,
         lambda: registration_identity_request_comparison(identity)),
    )
    for note_id, label, title, producer, assess in rules:
        original = next((note for note in entry['case']['notes'] if note['id'] == note_id), None)
        if original and all(public_operation_text_is_safe(original[key]) for key in ('title', 'text', 'reference')):
            yield _registration_comparison(entry, original, reference, label, title, producer, assess(),
                                           reviewed_sms=note_id == SMS_NOTE_ID and reviewed_sms is not None)


def _registration_comparison(entry, original, reference, label, title, producer, assessment, *, reviewed_sms=False):
    note_id = original['id']
    source = {**reference, 'sourceSha256': entry['sha256'], 'noteId': note_id,
              'reference': original['reference'], 'originalText': original['text']}
    status, reason, witnesses = assessment
    disposition = {'source': source, 'label': label, 'status': status, 'reason': reason, 'witnesses': witnesses}
    if status != 'supported_match':
        if reviewed_sms and witnesses and status in ('not_reached', 'unresolved'):
            return disposition, _reviewable_case_note(source, 'SMS over NAS context', 'visio-registration-sms-context/1',
                                                       status, reason, witnesses)
        return disposition, None
    target = witnesses[0]
    candidate = {'id': f'visio-{note_id}-{target["messageId"]}', 'producer': producer,
                 'status': status, 'title': title, 'text': reason,
                 'targetMessageId': target['messageId'], 'fieldPath': target['fieldPath'],
                 'evidenceMessageIds': [item['messageId'] for item in witnesses], 'witnesses': witnesses,
                 'source': source}
    return disposition, candidate


def _reviewable_case_note(source, title, producer, status, reason, witnesses):
    evidence = [witness['messageId'] for witness in witnesses]
    return {'id': f'visio-{source["noteId"]}-case-note', 'producer': producer,
            'status': 'needs_review', 'caseNoteStatus': status, 'title': title, 'text': reason,
            'targetMessageId': evidence[0], 'evidenceMessageIds': evidence, 'witnesses': witnesses, 'source': source}


def visio_candidate(reading, rows, reference, exchanges, verified_paths, *, pfcp_report):
    ref = exact_args(reference, {'caseId', 'revision', 'recordingId'})
    case_id = text_arg(ref.get('caseId'), 100)
    revision = text_arg(ref.get('revision'), 64)
    recording_id = text_arg(ref.get('recordingId'), 100)
    if case_id not in (CASE_ID, PAGING_CASE_ID) or not HASH.fullmatch(revision):
        raise CaptureReadError('This Visio reference is unavailable.', 404)
    installed = source_case_recording_review(case_id)
    comparison = recording_id == PAGE_COMPARISON
    if not installed or installed[1][0] != revision or (not comparison and recording_id not in installed[1][1]):
        raise CaptureReadError('The Visio reference changed or is unavailable. Open a new review.', 409)
    (bundle, _), index = installed
    reviewed_id = bundle['case']['recordedScenarios']['defaultId'] if comparison else recording_id
    _, content, reviewed_steps = index[1][reviewed_id]
    source_case = next((entry for entry in load_source_cases() if entry['case']['id'] == case_id), None)
    if case_id == PAGING_CASE_ID:
        return _paging_candidate(reading, rows, ref, source_case, content, reviewed_steps, pfcp_report)
    original = next((n for n in source_case['case']['notes'] if n['id'] == NOTE_ID), None) if source_case else None
    notes = [n for n in content.get('descriptions', []) if original and n['annotation'].get('source') == original['reference']]
    if (not original or len(notes) != 1 or not all(public_operation_text_is_safe(original[key])
                                                 for key in ('title', 'text', 'reference'))):
        raise CaptureReadError('The reviewed Visio note is unavailable.', 409)
    annotation = notes[0]['annotation']
    targets = annotation.get('targetStepIds', [])
    target = reviewed_steps.get(targets[0]) if len(targets) == 1 else None
    source = {**ref, 'sourceSha256': source_case['sha256'], 'noteId': NOTE_ID,
              'reference': original['reference'], 'originalText': original['text']}

    def pending(status, reason):
        return {'source': source, 'status': status, 'reason': reason}, None

    if not target or not annotation.get('fieldPath'):
        return pending('unresolved', 'The reference recording has no verified field binding for this note.')
    reviewed = target['capture']
    matches = [message for message in rows.values() if _is_registration_request(message)]
    if not comparison:
        if reading.resource['pcapSha256'] != reviewed['pcapSha256']:
            return pending('insufficient_coverage', 'This upload is a different recording. The Visio note has no verified binding in it.')
        if len(reviewed['frames']) != 1:
            return pending('unresolved', 'The reference does not identify a unique request frame.')
        frame, = reviewed['frames']
        matches = reviewed_http_matches(reading, target, matches)
    if len(matches) > 1:
        return pending('ambiguous', 'More than one selected UE context registration request could match this note.')
    if not matches:
        reason = ('No UE context registration request was found in the selected observations.' if comparison
                  else 'The reviewed request is unavailable in the selected observations.')
        return pending('insufficient_coverage', reason)
    message, = matches
    identity = message['id']
    if reading.case and len(reading.case_messages[identity]) != 1:
        return pending('ambiguous', 'The request has more than one step in the saved Case.')
    roots = reading._field_roots(identity, message)
    if comparison:
        try:
            method, _, _, paths, header = exchange_header(reading, message, 'request', roots=roots)
        except UnboundHeader as issue:
            return pending(issue.status, str(issue))
        if method != 'PUT' or paths != [message['http']['path']]:
            return pending('conflicting_evidence', 'The request method or path does not agree with the decoded headers.')
        if len(message['frames']) != 1:
            return pending('unresolved', 'The header and callback body could not be bound in a single captured frame.')
        frame, = message['frames']
        if header['fieldFrame'] != frame:
            return pending('conflicting_evidence', 'The request header and field frame do not agree.')
    field = owned_json_string(roots, message, '/deregCallbackUri', _CALLBACK_FIELDS, frame=frame)
    witness = field_witness(message, frame, field[1]) if field else None
    if not witness:
        return pending('unresolved', 'The current decode cannot uniquely locate the callback field.')
    related = _confirmed_subscriber(reading, rows, message, witness, exchanges, verified_paths) if comparison else []
    text = 'The recorded UE context registration request carries a deregistration callback URL.'
    producer = PRODUCER
    if comparison:
        producer = COMPARISON_PRODUCER
        if related:
            producer = CORRELATED_PRODUCER
            text += ' An earlier successful 5G AKA confirmation in the selected capture identifies the same subscriber.'
        text += ' This matches the field identified by the drawing. The initial registration phase and branch are unverified.'
    evidence = [witness, *related]
    candidate = {'id': f'visio-{NOTE_ID}-{identity}', 'producer': producer,
                 'status': 'supported_match', 'title': original['title'], 'text': text,
                 'targetMessageId': identity, 'evidenceMessageIds': [item['messageId'] for item in evidence],
                 'fieldPath': witness['fieldPath'], 'witnesses': evidence, 'source': source}
    return {'source': source, 'status': 'supported_match'}, candidate


def _paging_candidate(reading, rows, ref, source_case, content, reviewed_steps, pfcp_report):
    rules = json.loads(PAGING_RULE_PATH.read_bytes())
    rule, = (entry for entry in rules['rules'] if entry['event'] == 'pfcp-downlink-data-report')
    note_id = f"vsdx:{rules['page_id']}:{rule['shape']}"
    original = next((note for note in source_case['case']['notes'] if note['id'] == note_id), None)
    if (note_id != PAGING_REPORT_NOTE_ID or rules['case_id'] != PAGING_CASE_ID or rules['schema_version'] != 1
            or (rule['event'], rule['target']) != ('pfcp-downlink-data-report', 'range')
            or original != {'id': note_id, 'title': rule['title'], 'text': rule['sourceText'], 'reference': rule['reference']}
            or not all(public_operation_text_is_safe(text) for text in
                       (rule['title'], rule['text'], rule['sourceText'], rule['reference']))):
        raise CaptureReadError('The reviewed Visio note is unavailable.', 409)
    source = {**ref, 'sourceSha256': source_case['sha256'], 'noteId': note_id,
              'reference': rule['reference'], 'originalText': rule['sourceText']}

    def pending(status, reason):
        return {'source': source, 'status': status, 'reason': reason}, None

    decision = pfcp_downlink_report_range(content['steps'])
    if decision['status'] != 'bound':
        return pending('unresolved', 'The reviewed recording has no verified downlink data report range.')
    if ref['recordingId'] == PAGE_COMPARISON:
        status, reason, witnesses = unique_downlink_report(pfcp_report)
        if status != 'supported_match':
            return pending(status, reason)
        return _paging_range_candidate(rule, source, witnesses,
            REPORT_TEXT + ' Its relationship to paging remains unverified.', 'visio-pfcp-downlink-data-report-comparison/1')
    targets = [reviewed_steps[identity] for identity in decision['targetStepIds']]
    if any(target['capture']['pcapSha256'] != reading.resource['pcapSha256'] for target in targets):
        return pending('insufficient_coverage', 'This upload is a different recording. The paging phase has no verified binding in it.')
    selected, witnesses = [], []
    keys = (('src', 'srcIp'), ('dst', 'dstIp'), ('src_port', 'srcPort'), ('dst_port', 'dstPort'))
    for target, field in zip(targets, ('pfcp.report_type.dldr', 'pfcp.cause'), strict=True):
        capture = target['capture']
        matches = [row for row in rows.values() if row['protocol'] == 'PFCP' and row['transport'] == 'UDP'
                   and row['messageName'] == target['messageName'] and row['frames'] == capture['frames']
                   and all(row[key] == capture[old] for key, old in keys)]
        if not matches:
            return pending('insufficient_coverage', 'Select both the reviewed PFCP request and response.')
        if len(matches) != 1 or (reading.case and len(reading.case_messages[matches[0]['id']]) != 1):
            return pending('ambiguous', 'A PFCP message has more than one possible occurrence or draft step.')
        row, = matches
        frame, = row['frames']
        roots = reading._field_roots(row['id'], row)
        scope = [node for _, node in field_nodes(roots) if node['id'] in row['readingFieldIds']
                 and decoded_field_name(node) == 'pfcp']
        if len(scope) != 1:
            return pending('unresolved', 'The current decode has no unique PFCP field root.')
        paths, values = {}, []
        for parent, node in field_nodes(scope):
            paths[node['id']] = [*paths.get(parent, ()), node['id']]
            if decoded_field_name(node) == field:
                values.append(paths[node['id']])
        witness = field_witness(row, frame, values[0]) if len(values) == 1 else None
        if not witness:
            return pending('unresolved', 'The current decode has no unique report or response field.')
        selected.append({**target, 'id': row['id'], 'capture': {**capture, 'fields': scope,
                         'readingFieldIds': row['readingFieldIds']}})
        witnesses.append(witness)
    checks = pfcp_downlink_report_range(selected)
    if (checks['status'] != 'bound'
            or not same_capture_interface(witnesses[0], witnesses[1])):
        return pending('unresolved', 'The selected decode does not confirm the accepted PFCP report exchange.')
    identities = checks['targetStepIds']
    ordered = sorted(rows.values(), key=lambda row: row['order'])
    index = next(i for i, row in enumerate(ordered) if row['id'] == identities[0])
    if [row['id'] for row in ordered[index:index + 2]] != identities:
        return pending('insufficient_coverage', 'The reviewed PFCP exchange is not consecutive in the selected observations.')
    return _paging_range_candidate(rule, source, witnesses, rule['text'], 'visio-pfcp-downlink-data-report/1')


def _paging_range_candidate(rule, source, witnesses, text, producer):
    return {'source': source, 'status': 'supported_match'}, {
        **report_candidate(witnesses), 'producer': producer,
        'title': rule['title'], 'text': text, 'source': source,
    }


def preserve_visio_candidate_ids(candidates):
    authentication_shapes = {producer: shape for shape, producer in PAGE_AUTHENTICATION_PRODUCERS.items()}
    for candidate in candidates:
        if candidate['id'].startswith('pfcp-downlink-report-'):
            request, response = candidate['targetMessageIds']
            candidate['previousIds'] = [f'visio-{PAGING_REPORT_NOTE_ID}-{request}-{response}']
        elif shape := authentication_shapes.get(candidate.get('producer')):
            legacy = f'visio-visio-31-{shape}-{candidate["targetMessageId"]}'
            candidate['previousIds'] = [legacy + '-case-note' if shape == '1393' else legacy]


def reviewed_registration_comparisons(reading, rows, registration, reference, candidates, aka_assessments, aka_sequence):
    if reference['caseId'] != CASE_ID:
        return
    installed = source_case_recording_review(CASE_ID)
    if not installed or installed[1][0] != reference['revision']:
        raise CaptureReadError('The Visio reference changed or is unavailable. Open a new review.', 409)
    entry = next((item for item in load_source_cases() if item['case']['id'] == CASE_ID), None)
    if not entry:
        return
    index = installed[1][1]
    page = reference['recordingId'] == PAGE_COMPARISON
    if not page and reference['recordingId'] not in index:
        raise CaptureReadError('The Visio reference changed or is unavailable. Open a new review.', 409)
    recordings = index.values() if page else (index[reference['recordingId']],)
    matching = [(content, steps) for _, content, steps in recordings if any(
        step.get('capture', {}).get('pcapSha256') == reading.resource['pcapSha256'] for step in steps.values())]
    sms = None
    subscription_termination = None
    live_subscriptions = []
    discovery = {}
    activation = None
    delivery = None
    authentication = {}
    if len(matching) == 1:
        content, steps = matching[0]
        sms, recovery, subscription_termination, discovery, activation, delivery = assess_reviewed_registration(
            reading, rows, registration, content, steps, candidates, entry['sha256'], authentication=authentication,
            subscription_matches=live_subscriptions)
    elif len(matching) > 1:
        sms = 'ambiguous', 'More than one reviewed recording shares this capture.', []
    elif not page:
        sms = 'insufficient_coverage', 'The reviewed SMS over NAS result belongs to a different capture.', []
    if page:
        for comparison, candidate in registration_comparisons(reading, rows, registration, reference, reviewed_sms=sms):
            if candidate:
                candidates.append(candidate)
            yield comparison
    elif sms is not None:
        original = next((note for note in entry['case']['notes'] if note['id'] == SMS_NOTE_ID), None)
        if original and all(public_operation_text_is_safe(original[key]) for key in ('title', 'text', 'reference')):
            comparison, candidate = _registration_comparison(entry, original, reference, 'SMS over NAS',
                'SMS over NAS in Registration Accept', 'visio-registration-sms-result/1', sms, reviewed_sms=True)
            if candidate:
                candidates.append(candidate)
            yield comparison
    notes = {note['id']: note for note in entry['case']['notes']}
    live_authentication = {}
    if page and not matching:
        result = _compare_aka_confirmation(aka_assessments)
        submission, security = next(iter(aka_sequence.values())) if len(aka_sequence) == 1 else (result, result)
        live_authentication = {'1391': submission, '1392': result, '1393': security}
    for shape, (title, text) in AUTHENTICATION_NOTES.items():
        original = notes.get(f'visio-31-{shape}')
        if not original or not all(public_operation_text_is_safe(original[key]) for key in ('title', 'text', 'reference')):
            continue
        source = {**reference, 'sourceSha256': entry['sha256'], 'noteId': original['id'],
                  'reference': original['reference'], 'originalText': original['text']}
        placement = authentication.get(shape)
        status, reason, witnesses = 'insufficient_coverage', 'Select the reviewed AKA exchange and the required NAS carriers.', []
        if len(matching) > 1:
            status, reason = 'ambiguous', 'More than one reviewed recording shares this capture.'
        if shape in live_authentication:
            status, reason, witnesses = live_authentication[shape]
            if status == 'supported_match' or (shape == '1393' and status == 'unresolved' and witnesses):
                producer = PAGE_AUTHENTICATION_PRODUCERS[shape]
                target = witnesses[0]['messageId']
                candidate = next(item for item in candidates if item.get('producer') == producer and item['targetMessageId'] == target)
                candidate['source'] = source
                if shape == '1391':
                    reason += ' The drawing describes the AMF comparing HRES* with HXRES*.'
        if placement:
            after, before, participant, witnesses = placement
            if participant:
                status, reason = 'supported_match', text
                candidates.append({'id': f'visio-{original["id"]}-{after}', 'producer': 'visio-aka-confirmation/1',
                    'status': status, 'source': source, 'title': title, 'text': text, 'targetMessageId': after,
                    'nodePlacement': {'beforeMessageId': before, 'participantId': participant},
                    'evidenceMessageIds': [witness['messageId'] for witness in witnesses], 'witnesses': witnesses})
            else:
                status = 'unresolved'
                reason = text + ' The two boundaries do not resolve to one participant in this draft. '
                reason += 'A capture-bound Node mapping can associate the verified endpoints during import.'
                candidates.append(_reviewable_case_note(source, title, 'visio-aka-confirmation/1', status, reason, witnesses))
        yield {'source': source, 'label': title, 'status': status, 'reason': reason, 'witnesses': witnesses}
    for shape, (title, observed) in SMSF_DISCOVERY_NOTES.items():
        original = notes.get(f'visio-31-{shape}')
        if not original or not all(public_operation_text_is_safe(original[key]) for key in ('title', 'text', 'reference')):
            continue
        source = {**reference, 'sourceSha256': entry['sha256'], 'noteId': original['id'],
                  'reference': original['reference'], 'originalText': original['text']}
        if len(matching) > 1:
            status, reason, witnesses = 'ambiguous', 'More than one reviewed recording shares this capture.', []
        else:
            status, reason, witnesses = discovery.get(shape, (
                'insufficient_coverage', 'This selection has no verified discovery stage for the source note.', []))
        if status == 'supported_match':
            request_id = witnesses[0]['messageId']
            candidates.append({'id': f'visio-{original["id"]}-{request_id}', 'producer': 'visio-smsf-discovery/1',
                'status': status, 'source': source, 'title': title,
                'text': f'{observed} The drawing calls for discovery when the target service is not already available. '
                        'The exchange does not establish whether the requester already had a usable endpoint.',
                'targetMessageId': request_id, 'nodePlacement': {'beforeMessageId': request_id, 'participantId': rows[request_id]['source']},
                'evidenceMessageIds': [witness['messageId'] for witness in witnesses], 'witnesses': witnesses})
        yield {'source': source, 'label': title, 'status': status, 'reason': reason, 'witnesses': witnesses}
    for note_id in (SUBSCRIPTION_NOTE_ID, RECOVERY_NOTE_ID, ACTIVATION_NOTE_ID, ALLOWED_NSSAI_NOTE_ID):
        original = notes.get(note_id)
        if not original or not all(public_operation_text_is_safe(original[key]) for key in ('title', 'text', 'reference')):
            continue
        source = {**reference, 'sourceSha256': entry['sha256'], 'noteId': note_id,
                  'reference': original['reference'], 'originalText': original['text']}
        if note_id == ALLOWED_NSSAI_NOTE_ID:
            status, reason, witnesses = delivery or (
                ('ambiguous', 'More than one reviewed recording shares this capture.', []) if len(matching) > 1 else
                ('insufficient_coverage', 'This selection has no verified Allowed NSSAI delivery for the source note.', []))
            if witnesses and status in ('not_reached', 'unresolved'):
                candidates.append(_reviewable_case_note(source, 'Allowed NSSAI delivery', 'visio-allowed-nssai-context/1',
                                                       status, reason, witnesses))
            yield {'source': source, 'label': original['title'], 'status': status, 'reason': reason, 'witnesses': witnesses}
            continue
        if note_id == ACTIVATION_NOTE_ID:
            status, reason, witnesses, members = activation or (
                ('ambiguous', 'More than one reviewed recording shares this capture.', [], []) if len(matching) > 1 else
                ('insufficient_coverage', 'This selection has no verified first SMSF activation range.', [], []))
            if status == 'supported_match':
                candidates.append({'id': f'visio-{note_id}-{members[0]}', 'producer': 'visio-smsf-activation/1',
                    'status': status, 'title': 'First SMSF activation', 'text': reason, 'source': source,
                    'targetMessageId': members[0], 'targetMessageIds': members,
                    'evidenceMessageIds': [witness['messageId'] for witness in witnesses], 'witnesses': witnesses})
            elif witnesses and status in ('not_reached', 'unresolved'):
                candidates.append(_reviewable_case_note(source, 'SMSF activation context', 'visio-smsf-activation-context/1',
                                                       status, reason, witnesses))
            yield {'source': source, 'label': original['title'], 'status': status, 'reason': reason, 'witnesses': witnesses}
            continue
        if note_id == SUBSCRIPTION_NOTE_ID:
            comparison = subscription_comparison(reading, rows, matching, original, source, candidates,
                                                 subscription_termination, live_subscriptions)
            if comparison:
                if comparison['status'] == 'not_reached' and comparison['witnesses']:
                    candidates.append(_reviewable_case_note(source, 'AMF subscription context', 'visio-amf-subscription-context/1',
                        comparison['status'], comparison['reason'], comparison['witnesses']))
                yield comparison
            continue
        if len(matching) > 1:
            status, reason, witnesses = 'ambiguous', 'More than one reviewed recording shares this capture.', []
        elif not matching:
            status, reason, witnesses = 'insufficient_coverage', 'This upload has no reviewed SMSF recovery phase for this source note.', []
        else:
            status, reason, witnesses = recovery
        if witnesses and status in ('not_reached', 'supported_not_applicable', 'insufficient_coverage'):
            candidates.append(_reviewable_case_note(source, 'SMSF recovery context', 'visio-smsf-recovery-context/1',
                                                   status, reason, witnesses))
        yield {'source': source, 'label': original['title'], 'status': status, 'reason': reason, 'witnesses': witnesses}


def subscription_comparison(reading, rows, recordings, original, source, candidates, termination, live_subscriptions):
    """Apply the original wording to a verified subscription range."""
    scopes = []
    for content, steps in recordings:
        for note in content.get('descriptions', []):
            annotation = note['annotation']
            targets = annotation.get('targetStepIds', ())
            if annotation.get('source') != original['reference'] or len(targets) != 4:
                continue
            scope = [steps.get(identity, {}) for identity in targets]
            if all(step.get('capture', {}).get('pcapSha256') == reading.resource['pcapSha256'] for step in scope):
                scopes.append(scope)
    paired = [candidate for candidate in candidates if candidate.get('producer') == SUBSCRIPTION_PRODUCER]
    matched = [candidate for candidate in paired if any(
        all(reviewed_http_matches(reading, step, [rows[identity]])
            for identity, step in zip(candidate['targetMessageIds'], scope, strict=True))
        for scope in scopes)]
    if not scopes:
        matched = live_subscriptions
    if len(matched) == 1 and len(scopes) <= 1:
        matched[0].update(source=source, text=original['text'])
        return
    witnesses = []
    if len(matched) > 1 or len(scopes) > 1:
        status, reason = 'ambiguous', 'More than one reviewed subscription range could match this selection.'
    elif not recordings:
        status, reason = 'insufficient_coverage', 'This upload has no reviewed registration scope for the Visio subscription note.'
    elif not scopes:
        status, reason, witnesses = termination or (
            'unresolved', 'The reviewed recording has no evidence-bound subscription range for this note.', [])
    else:
        status, reason = 'insufficient_coverage', 'Select all four verified subscription observations from the reviewed recording.'
    return {'source': source, 'label': original['title'], 'status': status, 'reason': reason, 'witnesses': witnesses}


def paging_radio_comparison(reading, reference, candidates):
    """Resolve a single source note while keeping unrelated capture candidates."""
    if reference['caseId'] != PAGING_CASE_ID:
        return
    radio = [candidate for candidate in candidates if candidate.get('producer') == RADIO_PAGING_PRODUCER]
    installed = source_case_recording_review(PAGING_CASE_ID)
    if not installed or installed[1][0] != reference['revision']:
        raise CaptureReadError('The Visio reference changed or is unavailable. Open a new review.', 409)
    _, index = installed
    entry = next((item for item in load_source_cases() if item['case']['id'] == PAGING_CASE_ID), None)
    original = next((note for note in entry['case']['notes'] if note['id'] == PAGING_RADIO_NOTE_ID), None) if entry else None
    if not original or not all(public_operation_text_is_safe(original[key]) for key in ('title', 'text', 'reference')):
        return
    source = {**reference, 'sourceSha256': entry['sha256'], 'noteId': original['id'],
              'reference': original['reference'], 'originalText': original['text']}

    def unresolved(status, reason, witnesses=()):
        return {'source': source, 'status': status, 'reason': reason, 'witnesses': list(witnesses)}

    if reference['recordingId'] != PAGE_COMPARISON:
        if reference['recordingId'] not in index[1]:
            raise CaptureReadError('The Visio reference changed or is unavailable. Open a new review.', 409)
        _, content, steps = index[1][reference['recordingId']]
        notes = [note['annotation'].get('placement', {}) for note in content.get('descriptions', [])
                 if note['annotation'].get('source') == original['reference']]
        if len(notes) != 1 or notes[0].get('kind') != 'node':
            return unresolved('unresolved', 'The reviewed recording has no unique radio note placement.')
        bounds = [steps.get(notes[0].get(key)) for key in ('afterStepId', 'beforeStepId')]
        if any(step is None or step['capture']['pcapSha256'] != reading.resource['pcapSha256'] for step in bounds):
            return unresolved('insufficient_coverage', 'This upload does not contain the reviewed radio recording.')
        frames = [step['capture']['frames'] for step in bounds]
        radio = [candidate for candidate in radio
                 if [witness['frames'] for witness in candidate['witnesses'][:2]] == frames]
    if not radio:
        return unresolved('insufficient_coverage', 'The selected observations do not contain the radio paging and access setup evidence.')
    if len(radio) != 1:
        return unresolved('ambiguous', 'Select one verified radio paging exchange for this Visio note.',
                          (candidate['witnesses'][0] for candidate in radio))
    radio[0]['source'] = source

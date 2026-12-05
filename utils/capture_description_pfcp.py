"""Verify downlink-data report ranges from the selected upload observations."""

from collections import Counter, defaultdict
from dataclasses import dataclass

from utils.capture_import_pfcp import SESSION_PAIRS
from utils.capture_preview import field_nodes
from utils.capture_registration_review import decoded_field_name


_REQUEST_TYPE = '56'
_RESPONSE_TYPE, *_ = SESSION_PAIRS[_REQUEST_TYPE]
_REQUEST = 'PFCP Session Report Request'
_RESPONSE = 'PFCP Session Report Response'
REPORT_MESSAGES = frozenset({_REQUEST, _RESPONSE})
REPORT_TITLE = 'Downlink data report'
REPORT_TEXT = ('The PFCP Session Report Request carries a Downlink Data Report. '
               'The paired response accepts the report.')
MODIFICATION_RESPONSE = 'PFCP Session Modification Response'
MODIFICATION_PRODUCER = 'pfcp-modification-acceptance/1'


@dataclass
class ReportAssessment:
    request_ids: list
    ranges: list
    issues: dict


def _pfcp_fields(reading, row, required, pointer=None):
    frames = row['frames']
    if len(frames) != 1 or row['transport'] != 'UDP':
        return None
    frame, = frames
    locations = [item for item in row['packetLocations'] if item['frame'] == frame]
    owned = set(row['readingFieldIds'])
    roots = [node for _, node in field_nodes(reading._field_roots(row['id'], row))
             if node['id'] in owned and decoded_field_name(node) == 'pfcp']
    if len(locations) != 1 or len(roots) != 1 or len(owned) != 1:
        return None
    paths, fields = {}, {}
    for parent, node in field_nodes(roots):
        if node['id'] in paths:
            return None
        paths[node['id']] = [*paths.get(parent, ()), node['id']]
        name = decoded_field_name(node)
        if name in required or name == pointer:
            if name in fields or node.get('type') != 'leaf':
                return None
            fields[name] = (node.get('value'), paths[node['id']])
    if not required <= fields.keys():
        return None
    return fields, locations


def assess_downlink_reports(reading, rows):
    order = {row['id']: i for i, row in enumerate(sorted(rows.values(), key=lambda row: row['order']))}
    requests, responses = [], defaultdict(list)
    issues = {}
    common = {'pfcp.msg_type', 'pfcp.version', 'pfcp.seqno'}
    for row in rows.values():
        if row['protocol'] != 'PFCP' or row['messageName'] not in REPORT_MESSAGES:
            continue
        identity = row['id']
        request = row['messageName'] == _REQUEST
        field = 'pfcp.report_type.dldr' if request else 'pfcp.cause'
        pointer = 'pfcp.response_in' if request else 'pfcp.response_to'
        decoded = _pfcp_fields(reading, row, common | {field}, pointer)
        if (decoded is None or decoded[0]['pfcp.msg_type'][0] != (_REQUEST_TYPE if request else _RESPONSE_TYPE)
                or decoded[0]['pfcp.version'][0] != '1'):
            issues[identity] = ('unresolved', 'The selected PFCP report fields do not resolve uniquely.')
            continue
        fields, locations = decoded
        value, path = fields[field]
        if request and value not in ('True', '1'):
            issues[identity] = ('supported_not_applicable', 'The request does not indicate a downlink data report.')
            continue
        frame, = row['frames']
        witness = {'messageId': row['id'], 'decoderOccurrence': row['decoderOccurrence'], 'frames': [frame],
                   'fieldFrame': frame, 'packetLocations': locations, 'fieldPath': path}
        item = (row, fields['pfcp.seqno'][0], fields.get(pointer, (None,))[0], value, witness)
        if request:
            requests.append(item)
        else:
            responses[str(frame)].append(item)
            issues[identity] = ('insufficient_coverage', 'No verified request is paired with this PFCP report response.')

    forward_refs = Counter(item[2] for item in requests if item[2] is not None)
    back_refs = Counter(item[2] for group in responses.values() for item in group if item[2] is not None)
    ranges = []
    for request in sorted(requests, key=lambda item: order[item[0]['id']]):
        row, _, response_frame, _, witness = request
        matches = responses.get(response_frame, ())
        if not matches:
            issues[row['id']] = ('insufficient_coverage', 'The selected PFCP report response is unavailable.')
            continue
        if (len(matches) != 1 or forward_refs[response_frame] != 1
                or back_refs[str(witness['fieldFrame'])] > 1):
            issues[row['id']] = ('ambiguous', 'The PFCP report does not have a unique request and response.')
            continue
        reply, = matches
        status, reason, pair = _verify_report_pair(reading, order, request, reply)
        if pair:
            ranges.append(pair)
            issues.pop(reply[0]['id'], None)
        else:
            issues[row['id']] = status, reason
    return ReportAssessment([item[0]['id'] for item in requests], ranges, issues)


def _verify_report_pair(reading, order, request_item, response_item):
    request, sequence, _, _, first = request_item
    response, reply_sequence, request_frame, cause, last = response_item
    source, destination = (request['src'], request['src_port']), (request['dst'], request['dst_port'])
    a, = first['packetLocations']
    b, = last['packetLocations']
    if (not isinstance(sequence, str) or not sequence.isascii() or not sequence.isdecimal()
            or not 0 <= int(sequence) < 2**24 or reply_sequence != sequence
            or request_frame != str(first['fieldFrame']) or first['fieldFrame'] >= last['fieldFrame']
            or not all(source + destination) or source == destination
            or source != (response['dst'], response['dst_port']) or destination != (response['src'], response['src_port'])
            or any(a.get(key) != b.get(key) for key in ('sectionNumber', 'interfaceId'))):
        return 'conflicting_evidence', 'The selected PFCP report endpoints, sequence or packet references disagree.', []
    if cause != '1':
        return 'supported_not_applicable', 'The PFCP report response does not indicate acceptance.', []
    if reading.case and any(len(reading.case_messages[witness['messageId']]) != 1 for witness in (first, last)):
        return 'ambiguous', 'A PFCP report occurrence has more than one saved draft step.', []
    if order[response['id']] != order[request['id']] + 1:
        return 'insufficient_coverage', 'The PFCP report request and response do not form a consecutive range.', []
    return 'supported_match', 'One accepted PFCP downlink data report is verified.', [first, last]


def unique_downlink_report(assessment):
    if len(assessment.request_ids) > 1:
        return 'ambiguous', 'Select one PFCP downlink data report and its response for this Visio note.', []
    if not assessment.request_ids:
        return 'insufficient_coverage', 'No verified PFCP downlink data report pair is available in the selection.', []
    if assessment.ranges:
        return 'supported_match', 'One accepted PFCP downlink data report is verified.', assessment.ranges[0]
    status, reason = assessment.issues[assessment.request_ids[0]]
    return status, reason, []


def report_candidate(witnesses):
    request, response = identities = [witness['messageId'] for witness in witnesses]
    return {'id': f'pfcp-downlink-report-{request}-{response}', 'producer': 'pfcp-downlink-report/1',
            'status': 'supported_match', 'title': REPORT_TITLE, 'text': REPORT_TEXT,
            'targetMessageId': request, 'targetMessageIds': identities,
            'evidenceMessageIds': identities, 'witnesses': witnesses}


def describe_modification_response(reading, row):
    identity = row['id']
    if reading.case and len(reading.case_messages[identity]) != 1:
        return None, ('ambiguous', 'The PFCP response has more than one saved Case step.')
    decoded = _pfcp_fields(reading, row, {'pfcp.msg_type', 'pfcp.version', 'pfcp.cause'})
    if decoded is None:
        return None, ('unresolved', 'The PFCP response Cause does not resolve uniquely.')
    fields, locations = decoded
    if fields['pfcp.msg_type'][0] != SESSION_PAIRS['52'][0] or fields['pfcp.version'][0] != '1':
        return None, ('conflicting_evidence', 'The decoded PFCP type or version disagrees with the response.')
    cause, path = fields['pfcp.cause']
    if cause != '1':
        return None, ('supported_not_applicable', 'The PFCP response does not carry Request accepted.')
    frame, = row['frames']
    return {
        'id': f'pfcp-modification-accepted-{identity}', 'producer': MODIFICATION_PRODUCER,
        'status': 'supported_match', 'title': 'PFCP session modification accepted',
        'text': 'The response carries PFCP Cause 1 (Request accepted). User-plane delivery requires separate evidence.',
        'targetMessageId': identity, 'evidenceMessageIds': [identity], 'fieldPath': path,
        'witnesses': [{'messageId': identity, 'decoderOccurrence': row['decoderOccurrence'],
                       'frames': [frame], 'fieldFrame': frame, 'packetLocations': locations, 'fieldPath': path}],
    }, None

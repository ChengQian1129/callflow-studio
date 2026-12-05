"""Verify SIP transaction descriptions against the selected decoded messages."""

from collections import defaultdict
import re

from utils.capture_preview import field_nodes
from utils.capture_registration_review import decoded_field_name


_METHODS = frozenset({'BYE', 'CANCEL', 'INFO', 'INVITE', 'MESSAGE', 'NOTIFY',
                      'OPTIONS', 'PRACK', 'PUBLISH', 'REFER', 'REGISTER', 'SUBSCRIBE', 'UPDATE'})
_IDENTITY_FIELDS = ('sip.Call-ID', 'sip.CSeq.seq', 'sip.CSeq.method', 'sip.from.tag')
_VIA_FIELDS = ('sip.Via.branch', 'sip.Via.sent-by.address', 'sip.Via.sent-by.port')


def _evidence(reading, row, field):
    frames = row['frames']
    owned = row.get('readingFieldIds', [])
    if len(frames) != 1 or len(owned) != 1:
        return None
    frame, = frames
    locations = [item for item in row['packetLocations'] if item['frame'] == frame]
    roots = [node for _, node in field_nodes(reading._field_roots(row['id'], row))
             if node['id'] == owned[0]]
    if len(locations) != 1 or len(roots) != 1 or decoded_field_name(roots[0]) != 'sip':
        return None

    paths, values = {}, defaultdict(list)
    top_via = None
    for parent, node in field_nodes(roots):
        identity = node['id']
        if identity in paths:
            return None
        paths[identity] = [*paths.get(parent, ()), identity]
        name = decoded_field_name(node)
        if top_via is None and name == 'sip.Via':
            top_via = node
        if node.get('type') == 'leaf' and name in (*_IDENTITY_FIELDS, field):
            values[name].append((node.get('value'), paths[identity]))
    if top_via is None or any(len(values[name]) != 1 or not values[name][0][0] for name in (*_IDENTITY_FIELDS, field)):
        return None
    hop = defaultdict(list)
    for node in top_via.get('children', []):
        name = decoded_field_name(node)
        if name == 'sip.Via.transport' and hop:
            break
        if name in _VIA_FIELDS:
            hop[name].append(node.get('value') or '')
    branch, host, port = [hop[name] for name in _VIA_FIELDS]
    if len(branch) != 1 or not branch[0].startswith('z9hG4bK') or len(host) != 1 or not host[0] or len(port) > 1:
        return None
    transaction = tuple(values[name][0][0] for name in _IDENTITY_FIELDS)
    value, path = values[field][0]
    witness = dict(messageId=row['id'], decoderOccurrence=row['decoderOccurrence'], frames=frames,
                   fieldFrame=frame, packetLocations=locations, fieldPath=path)
    return transaction, (branch[0], host[0].lower(), *port), value, witness


def _candidate(reading, request, response):
    sent = _evidence(reading, request, 'sip.Method')
    received = _evidence(reading, response, 'sip.Status-Code')
    if not sent or not received:
        return None
    sent_key, sent_via, method, first = sent
    received_key, received_via, status, last = received
    a, = first['packetLocations']
    b, = last['packetLocations']
    if (sent_key != received_key or sent_via != received_via
            or sent_key[:3] != (request['sip'].get('callId'), request['sip']['cseq'], request['sip']['method'])
            or received_key[:3] != (response['sip'].get('callId'), response['sip']['cseq'], response['sip']['method'])
            or method != sent_key[2] or status != response['sip']['status']
            or first['fieldFrame'] >= last['fieldFrame']
            or any(a.get(key) != b.get(key) for key in ('sectionNumber', 'interfaceId'))
            or request['transport'] not in ('UDP', 'TCP') or request['transport'] != response['transport']
            or not all(request[key] for key in ('src', 'src_port', 'dst', 'dst_port'))
            or (request['src'], request['src_port'], request['dst'], request['dst_port']) != (
                response['dst'], response['dst_port'], response['src'], response['src_port'])
            or (request['transport'] == 'TCP'
                and (request.get('tcp_stream') in ('', None) or request['tcp_stream'] != response.get('tcp_stream')))):
        return None
    return dict(id=f'sip-final-{request["id"]}-{response["id"]}', producer='sip-final-response/1',
                status='supported_match', title=f'{method} received SIP {status}',
                text=f'The captured SIP {method} request received final response {status}.',
                targetMessageId=response['id'], evidenceMessageIds=[request['id'], response['id']],
                fieldPath=last['fieldPath'], witnesses=[first, last])


def assess_sip_exchanges(reading, rows):
    finals = defaultdict(list)
    requests = {}
    observed, issues, candidates = set(), {}, []
    for identity, row in rows.items():
        sip = row.get('sip', {})
        if row['protocol'] != 'SIP' or sip.get('method') not in _METHODS:
            continue
        observed.add(identity)
        transaction = sip.get('transactionId')
        if not transaction:
            issues[identity] = ('unresolved', 'No verified SIP transaction links this observation.')
        elif re.fullmatch(r'[2-6][0-9]{2}', sip.get('status', '')):
            finals[transaction].append(row)
        elif identity == transaction and 'status' not in sip:
            requests[identity] = row

    unmatched = 0
    for identity in requests.keys() | finals.keys():
        request, responses = requests.get(identity), finals[identity]
        if request is None:
            issue = ('insufficient_coverage', 'The SIP request is outside the selected observations.')
        elif not responses:
            issue = ('insufficient_coverage', 'No final SIP response is available in the selected observations.')
            unmatched += 1
        elif len(responses) != 1:
            issue = ('ambiguous', 'Multiple final SIP responses appear in this selected transaction.')
        elif reading.case and any(len(reading.case_messages[row['id']]) != 1 for row in [request, *responses]):
            issue = ('ambiguous', 'A SIP occurrence has more than one saved Case step.')
        else:
            candidate = _candidate(reading, request, responses[0])
            if candidate:
                candidates.append(candidate)
                continue
            issue = ('unresolved', 'The selected SIP transaction fields or peer evidence could not be confirmed.')
        issues.update((response['id'], issue) for response in responses)
        if request:
            issues[identity] = issue
    candidates.sort(key=lambda item: rows[item['evidenceMessageIds'][0]]['order'])
    return candidates, observed, issues, unmatched


_RESULT_PHASES = {
    'connected': ('Call answered', 'SIP {status} confirms that this INVITE was accepted at the signaling level. The response alone does not establish whether media flowed.'),
    'rejected': ('Call rejected', 'SIP {status} is the final rejection received on the caller side. The origin of the rejection remains unconfirmed.'),
    'challenged': ('Authentication challenge', 'SIP {status} ends this INVITE attempt with a challenge. It does not establish the result of any later authenticated attempt.'),
}
_IMS_ORIGIN_ROLES = frozenset({'UE', 'P-CSCF', 'I-CSCF', 'S-CSCF', 'TAS', 'AS', 'MGCF', 'BGCF', 'IBCF', 'SBC'})


def sip_session_phases(reading, rows, exchanges):
    if not exchanges or any(row['protocol'] != 'SIP' for row in rows.values()):
        return None
    first = min(rows.values(), key=lambda row: row['order'])
    sip = first.get('sip', {})
    if sip.get('method') != 'INVITE' or 'status' in sip or sip.get('transactionId') != first['id']:
        return None
    session = reading.store.matching_sip_session(reading.owner, reading.asset_id, rows, first['id'])
    if not session:
        return None
    by_result = {item['targetMessageId']: item for item in exchanges}
    phases = []
    for kind, result in session['results'].items():
        exchange = by_result.get(result['messageId'])
        if exchange is None or kind not in _RESULT_PHASES:
            continue
        title, text = _RESULT_PHASES[kind]
        phase = {**exchange, 'id': f'ims-phase-{kind}-{exchange["id"]}', 'producer': 'ims-session-phase/1',
                 'title': title, 'text': text.format(status=result['status'])}
        if kind == 'rejected':
            origin = result.get('errorOrigin', {})
            origin_id = origin.get('messageId')
            role = origin.get('function')
            if origin_id in rows and origin_id not in phase['evidenceMessageIds'] and role in _IMS_ORIGIN_ROLES:
                observed = _evidence(reading, rows[origin_id], 'sip.Status-Code')
                if observed and observed[2] == result['status'] and observed[3]['fieldFrame'] == origin.get('frame'):
                    phase['evidenceMessageIds'] = [*phase['evidenceMessageIds'], origin_id]
                    phase['witnesses'] = [*phase['witnesses'], observed[3]]
                    phase['text'] = (f'The rejection was traced to the {role}: it sent SIP {result["status"]} before '
                                     'the same rejection was relayed to the caller. The status code does not establish the internal reason.')
        phases.append(phase)
    return phases

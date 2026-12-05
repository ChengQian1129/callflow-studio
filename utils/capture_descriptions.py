"""Private Build description proposals for observed signaling."""
from collections import Counter, defaultdict
import re

from utils.capture_description_map import MAP_MT_RESULT, describe_map_mt_result
from utils.capture_description_pfcp import MODIFICATION_RESPONSE, REPORT_MESSAGES, describe_modification_response, report_candidate
from utils.capture_description_radio import describe_radio_paging
from utils.capture_description_registration import (
    REGISTRATION_NAMES, aka_response_observations, nas_security_prefix, registration_candidate,
)
from utils.capture_description_sip import assess_sip_exchanges, sip_session_phases
from utils.capture_description_subscription import subscription_candidates
from utils.capture_import import MESSAGE_ID
from utils.capture_preview import CaptureReadError, field_nodes
from utils.capture_registration_review import decoded_field_name


PRODUCER = 'http2-exchange/1'
SBI_OPERATION_PRODUCER = 'sbi-operation/1'
MAX_SCOPE = 1000
AKA_CONFIRMATION_URI = re.compile(r'/nausf-auth/v[0-9]+/ue-authentications/[^/?#]+/5g-aka-confirmation')
AKA_RESULT_PRODUCER = 'aka-confirmation-result/1'
AKA_SUBMISSION_PRODUCER = 'aka-response-submission/1'
NAS_SECURITY_PRODUCER = 'nas-security-after-aka/1'
_RES_STAR = re.compile(r'(?:[a-fA-F0-9]{32}|[a-fA-F0-9]{2}(?::[a-fA-F0-9]{2}){15})')
_SERVICE_ROOT = re.compile(r'^/(nnrf-nfm|nnrf-disc|nausf-auth|nudm-uecm|nudm-sdm|nudm-ueau|npcf-am-policy-control|nsmf-pdusession)/v[0-9]+(?:/|$)')
_SUBSCRIBER = r'(?:imsi-[0-9]{5,15}|nai-[A-Za-z0-9._@%-]+)'
_NF_INSTANCE = r'[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}'
# TS 29.503 v18.9.0 (UECM) and v18.12.0 (SDM), TS 29.540 v18.4.0 (SMSF),
# and TS 29.510 v18.11.0 (NRF). Each outcome applies to that service operation.
_SBI_OPERATIONS = (
    ('PUT', re.compile(rf'/nudm-uecm/v1/{_SUBSCRIBER}/registrations/amf-3gpp-access'), {
        '201': ('Serving AMF registered in UDM',
                'Nudm_UECM created the serving-AMF registration for the UE’s 3GPP access. '
                'This records which AMF serves that access. The UE-facing registration outcome is in NAS.'),
        '200': ('Serving AMF registration accepted',
                'Nudm_UECM accepted the serving-AMF registration for the UE’s 3GPP access. '
                'This records which AMF serves that access. The UE-facing registration outcome is in NAS.'),
        '204': ('Serving AMF registration accepted',
                'Nudm_UECM accepted the serving-AMF registration for the UE’s 3GPP access. '
                'This records which AMF serves that access. The UE-facing registration outcome is in NAS.'),
    }),
    ('POST', re.compile(rf'/nudm-sdm/v2/{_SUBSCRIBER}/sdm-subscriptions'), {
        '201': ('Subscriber-data change subscription created',
                'Nudm_SDM created a subscription for notifications when the monitored subscriber data changes. '
                'The request identifies the resources to monitor. Notification delivery is a separate exchange.'),
    }),
    ('PUT', re.compile(rf'/nsmsf-sms/v2/ue-contexts/{_SUBSCRIBER}'), {
        '201': ('SMSF created the UE’s SMS context',
                'The SMS service activation request created the UE context used by SMSF to handle SMS. '
                'This exchange covers context activation. SMS delivery is a separate procedure.'),
        '204': ('SMSF updated the UE’s SMS context',
                'The SMS service activation request updated the UE context SMSF uses to handle SMS. '
                'A subsequent delivery attempt has its own result.'),
    }),
    ('PUT', re.compile(rf'/nnrf-nfm/v1/nf-instances/{_NF_INSTANCE}'), {
        '201': ('NRF registered a network function',
                'Nnrf_NFManagement created the NF instance profile in the repository. '
                'This makes the profile available for NF discovery. Registration is separate from the UE procedure.'),
        '200': ('NRF replaced an NF profile',
                'Nnrf_NFManagement replaced the registered NF instance profile. '
                'The updated repository profile supplies information for subsequent NF discovery.'),
    }),
)
_HTTP2_HEADER_FIELDS = frozenset({'http2.streamid', 'http2.type', 'http2.request_in',
                                 'http2.headers.method', 'http2.headers.status', 'http2.headers.path'})
_DECODED_PATH_BYTES = re.compile(r'; raw hex=((?:[0-9a-fA-F]{2})+)$')


class UnboundHeader(Exception):
    def __init__(self, status, reason):
        super().__init__(reason)
        self.status = status


def decoded_http2_path(node):
    value = node.get('value')
    if isinstance(value, str):
        return value
    # TShark makes a :path with URI/query children a container. Recover
    # its full value from that same field. Decoder display labels can truncate.
    if node.get('type') == 'container' and (raw := _DECODED_PATH_BYTES.search(node.get('description', ''))):
        try:
            return bytes.fromhex(raw[1]).decode('ascii')
        except UnicodeDecodeError:
            return ''
    return ''


def exchange_header(reading, message, role, *, roots=None):
    # The complete detail file can contain sibling streams and nested protocols.
    # Only roots assigned by the importer to this occurrence can supply evidence.
    root_ids = message.get('readingFieldIds', [])
    if roots is None:
        roots = reading._field_roots(message['id'], message)
    allowed = set(root_ids)
    owned = [node for _, node in field_nodes(roots) if node['id'] in allowed]
    if len(owned) != len(allowed) or {node['id'] for node in owned} != allowed or len(allowed) != len(root_ids):
        raise UnboundHeader('ambiguous', 'The decoded field roots do not resolve uniquely.')
    name = 'method' if role == 'request' else 'status'
    headers = []
    for root in owned:
        if decoded_field_name(root) != 'http2.stream':
            continue
        gathered = {}
        parents = {}
        for parent, node in field_nodes([root]):
            parents[node['id']] = parent
            field = decoded_field_name(node)
            if field in _HTTP2_HEADER_FIELDS:
                gathered.setdefault(field, []).append(node)
        def values(key):
            return [node.get('value', '') for node in gathered.get(key, [])]

        frame_types = values('http2.type')
        if frame_types != ['1']:
            continue
        for leaf in gathered.get('http2.headers.' + name, []):
            value = leaf.get('value', '')
            if name == 'status' and re.fullmatch(r'1[0-9]{2}', value):
                continue
            path = [leaf['id']]
            while parents[path[-1]] is not None:
                path.append(parents[path[-1]])
            frame_id = re.match(r'frame-(\d+)\.', root['id'])
            frame = int(frame_id.group(1)) if frame_id else None
            locations = [p for p in message['packetLocations'] if p['frame'] == frame]
            stream_ids = values('http2.streamid')
            if len(stream_ids) != 1 or not stream_ids[0].isdigit() or len(locations) != 1 or frame not in message['frames']:
                raise UnboundHeader('unresolved', 'The header has no unique stream or packet location.')
            location, = locations
            witness = {'messageId': message['id'], 'decoderOccurrence': message['decoderOccurrence'],
                       'fieldFrame': frame, 'frames': [frame], 'packetLocations': [location],
                       'fieldPath': list(reversed(path))}
            paths = [decoded_http2_path(node) for node in gathered.get('http2.headers.path', ())]
            headers.append((value, stream_ids[0], values('http2.request_in'), paths, witness))
    if len(headers) != 1:
        status = 'ambiguous' if headers else 'unresolved'
        raise UnboundHeader(status, 'A unique decoded HTTP/2 ' + name + ' header is required.')
    return headers[0]


def _candidate(reading, req, res, focus_records, verified_paths):
    method, stream, _, paths, request_witness = exchange_header(reading, req, 'request')
    status, reply_stream, references, _, response_witness = exchange_header(reading, res, 'response')
    request_location, = request_witness['packetLocations']
    reply_location, = response_witness['packetLocations']
    if (not re.fullmatch(r"[!#$%&'*+\-.^_A-Za-z0-9|~\x60]{1,40}", method)
            or not re.fullmatch(r'[2-5][0-9]{2}', status)
            or method != req['http'].get('method') or status != res['http'].get('status')
            or req.get('tcp_stream') in ('', None) or req.get('tcp_stream') != res.get('tcp_stream')
            or req.get('transport') != 'TCP' or res.get('transport') != 'TCP'
            or not all(req.get(k) for k in ('src', 'dst', 'src_port', 'dst_port'))
            or (req['src'], req['src_port'], req['dst'], req['dst_port']) != (
                res.get('dst'), res.get('dst_port'), res.get('src'), res.get('src_port'))
            or any(request_location.get(k) != reply_location.get(k) for k in ('sectionNumber', 'interfaceId'))
            or stream != reply_stream or references != [str(request_witness['fieldFrame'])]
            or request_witness['fieldFrame'] >= response_witness['fieldFrame']):
        raise UnboundHeader('conflicting_evidence', 'The scoped request, stream or final response evidence disagrees.')
    identity = f'http2-final-{req["id"]}-{res["id"]}'
    verified_path = paths[0] if paths and paths == [req['http'].get('path')] else None
    if verified_paths is not None and verified_path is not None:
        verified_paths[identity] = verified_path
    operation = None
    if verified_path:
        operation_path = verified_path.partition('?')[0]
        operation = next((outcomes[status] for verb, pattern, outcomes in _SBI_OPERATIONS
                          if method == verb and status in outcomes and pattern.fullmatch(operation_path)), None)
    title, text = operation or (f'{method} received HTTP {status}', f'The captured {method} request received HTTP {status}.')
    if focus_records is not None:
        record = {'id': identity, 'method': method, 'status': status,
                  'requestFrame': request_witness['fieldFrame'], 'responseFrame': response_witness['fieldFrame']}
        service = _SERVICE_ROOT.match(paths[0]) if len(paths) == 1 and isinstance(paths[0], str) else None
        if service:
            record['observedServicePrefix'] = service[1]
        if operation:
            record['verifiedCoreOperation'] = title
        focus_records.append(record)
    return {'id': identity, 'status': 'supported_match',
            'title': title, 'text': text,
            **({'producer': SBI_OPERATION_PRODUCER} if operation else {}),
            **({'defaultSelected': False} if not operation or operation_path.startswith('/nnrf-nfm/') else {}),
            'targetMessageId': res['id'], 'evidenceMessageIds': [req['id'], res['id']],
            'fieldPath': response_witness['fieldPath'], 'witnesses': [request_witness, response_witness]}


def owned_json_string(roots, message, key, value_fields, *, frame=None):
    scoped_ids = message['readingFieldIds']
    allowed = set(scoped_ids)
    scoped = [node for _, node in field_nodes(roots) if node['id'] in allowed]
    if len(scoped) != len(scoped_ids) or len(allowed) != len(scoped_ids) or {n['id'] for n in scoped} != allowed:
        return None
    bodies = [root for root in scoped if decoded_field_name(root) == 'json'
              and (frame is None or root['id'].startswith(f'frame-{frame}.'))]
    observations = []
    for body in bodies:
        parents = {}
        for parent, node in field_nodes([body]):
            parents[node['id']] = parent
            if decoded_field_name(node) != 'json.member' or not any(
                    decoded_field_name(child) == 'json.path' and child.get('value') == key
                    for child in node.get('children', [])):
                continue
            values = [child for child in node['children'] if decoded_field_name(child) in value_fields
                      and isinstance(child.get('value'), str) and child['value']]
            if len(values) != 1:
                return None
            path = [values[0]['id'], node['id']]
            while parents[path[-1]] is not None:
                path.append(parents[path[-1]])
            observations.append((values[0]['value'], list(reversed(path))))
    return observations[0] if len(observations) == 1 else None


def field_witness(message, frame, path):
    locations = [p for p in message['packetLocations'] if p['frame'] == frame]
    if frame not in message['frames'] or len(locations) != 1:
        return None
    return {'messageId': message['id'], 'decoderOccurrence': message['decoderOccurrence'], 'frames': [frame],
            'fieldFrame': frame, 'packetLocations': locations, 'fieldPath': path}


def same_capture_interface(left, right):
    return _capture_interface(left) == _capture_interface(right)


def _capture_interface(witness):
    location, = witness['packetLocations']
    return location.get('sectionNumber'), location.get('interfaceId')


def assess_aka_confirmation(reading, reply, exchange):
    """Read authResult from the owned body of a verified confirmation exchange."""
    request, response = exchange['witnesses']
    if reply['http'].get('status') != '200':
        return None, 'The selected confirmation did not receive HTTP 200.', [response, request]
    roots = reading._field_roots(reply['id'], reply)
    result = owned_json_string(roots, reply, '/authResult', {'json.value.string', 'json.3gpp.authResult'})
    coordinate = re.match(r'^frame-([0-9]+)\.', result[1][0]) if result else None
    frame = int(coordinate[1]) if coordinate else 0
    body = field_witness(reply, frame, result[1]) if frame >= response['fieldFrame'] else None
    if not body or not same_capture_interface(response, body):
        return None, 'The selected response does not resolve to one owned authentication result field.', [response, request]
    value, _ = result
    if value not in ('AUTHENTICATION_SUCCESS', 'AUTHENTICATION_FAILURE'):
        return None, 'The selected confirmation does not resolve to an authentication success or failure.', [body, request]
    return value, '', [body, request]


def aka_confirmation_candidate(exchange_id, value, witnesses):
    result, _ = witnesses
    return {'id': 'aka-result-' + exchange_id.removeprefix('http2-final-'),
            'producer': AKA_RESULT_PRODUCER, 'status': 'supported_match',
            'title': '5G AKA confirmation result',
            'text': f'The captured 5G AKA confirmation response reports {value}.',
            'targetMessageId': result['messageId'], 'fieldPath': result['fieldPath'],
            'evidenceMessageIds': [item['messageId'] for item in witnesses], 'witnesses': witnesses}


def _normalized_res_star(value):
    return value.replace(':', '').lower() if isinstance(value, str) and _RES_STAR.fullmatch(value) else None


def _aka_submission_evidence(reading, rows, request, responses, *, roots=None):
    message = rows[request['messageId']]
    if roots is None:
        roots = reading._field_roots(message['id'], message)
    body = owned_json_string(roots, message, '/resStar',
                             {'json.value.string', 'json.3gpp.resStar'}, frame=request['fieldFrame'])
    value = _normalized_res_star(body[0]) if body else None
    if not value:
        return None, []
    matches = [witness for witness in responses.get((_capture_interface(request), value), ())
               if witness['fieldFrame'] < request['fieldFrame']]
    return {**request, 'fieldPath': body[1]}, matches


def _assess_aka_submission(request, request_field, matches, claims):
    if request_field is None:
        return 'unresolved', 'The confirmation request does not resolve to one owned RES* field.', [request]
    if len(matches) != 1:
        return ('ambiguous' if matches else 'insufficient_coverage',
                'Select the unique earlier NAS Authentication Response carrying the submitted RES*.', [request_field])
    response, = matches
    if claims[response['messageId']] > 1:
        return 'ambiguous', 'Multiple 5G AKA confirmation requests could use the same NAS Authentication Response.', [request_field]
    return ('supported_match', 'The selected 5G AKA confirmation request carries the same RES* as the earlier '
            'NAS Authentication Response.', [request_field, response])


def assess_aka_security(reading, rows, result, submission):
    if result[0] != 'supported_match':
        return result[0], result[1], []
    if submission[0] != 'supported_match':
        return submission[0], submission[1], []
    confirmed, _ = result[2]
    submitted, response = submission[2]
    if not all(item['messageId'] in rows for item in (confirmed, submitted, response)):
        return 'insufficient_coverage', 'The verified 5G AKA confirmation chain is incomplete.', []
    if (not same_capture_interface(response, confirmed)
            or not response['fieldFrame'] < submitted['fieldFrame'] < confirmed['fieldFrame']):
        return 'insufficient_coverage', 'The NAS response and confirmed AKA result lack comparable capture coordinates.', []
    status, reason, witnesses = nas_security_prefix(reading, rows, response, confirmed['fieldFrame'])
    return status, reason, [*witnesses, confirmed, submitted, response] if witnesses else []


def _aka_sequence_candidates(submission, security):
    for assessment, producer, title, prefix in (
        (submission, AKA_SUBMISSION_PRODUCER, '5G AKA response submission', 'aka-submission'),
        (security, NAS_SECURITY_PRODUCER, 'NAS security after 5G AKA', 'nas-security-after-aka'),
    ):
        status, text, evidence = assessment
        if producer == NAS_SECURITY_PRODUCER and status == 'unresolved' and evidence:
            placement = {'status': 'needs_review', 'caseNoteStatus': 'unresolved'}
        elif status == 'supported_match':
            placement = {'status': status, 'fieldPath': evidence[0]['fieldPath']}
        else:
            continue
        target = evidence[0]['messageId']
        yield {'id': f'{prefix}-{target}', 'producer': producer, 'title': title, 'text': text,
            'targetMessageId': target, 'evidenceMessageIds': [item['messageId'] for item in evidence],
            'witnesses': evidence, **placement}


def describe_aka_sequence(reading, rows, assessments, batch):
    """Evaluate each confirmation, rejecting a shared NAS witness across requests."""
    if not assessments:
        return {}
    responses = defaultdict(list)
    for observed, witness in aka_response_observations(reading, rows):
        if value := _normalized_res_star(observed):
            responses[_capture_interface(witness), value].append(witness)
    evidence = {identity: _aka_submission_evidence(reading, rows, witnesses[1], responses)
                for identity, (_, _, witnesses) in assessments.items()}
    claims = Counter(witness['messageId'] for _, matches in evidence.values() for witness in matches)
    known_requests = {witnesses[1]['messageId'] for _, _, witnesses in assessments.values()}
    for message in rows.values():
        http = message.get('http', {})
        if (message['id'] in known_requests or http.get('kind') != 'request' or http.get('method') != 'PUT'
                or not AKA_CONFIRMATION_URI.fullmatch(http.get('path') or '')):
            continue
        roots = reading._field_roots(message['id'], message)
        try:
            method, _, _, paths, request = exchange_header(reading, message, 'request', roots=roots)
        except UnboundHeader:
            continue
        if method == 'PUT' and paths == [http['path']]:
            _, matches = _aka_submission_evidence(reading, rows, request, responses, roots=roots)
            claims.update(witness['messageId'] for witness in matches)
    sequences = {}
    for identity, (value, reason, witnesses) in assessments.items():
        if value != 'AUTHENTICATION_SUCCESS':
            issue = (('supported_not_applicable', 'The selected confirmation reports authentication failure.', []) if value
                     else ('unresolved', reason, []))
            sequences[identity] = issue, issue
            continue
        submission = _assess_aka_submission(witnesses[1], *evidence[identity], claims)
        security = assess_aka_security(reading, rows, ('supported_match', '', witnesses), submission)
        sequences[identity] = submission, security
        batch['candidates'].extend(_aka_sequence_candidates(submission, security))
        if submission[0] != 'supported_match':
            batch['exceptions'].append({'messageId': witnesses[1]['messageId'], 'status': submission[0], 'reason': submission[1]})
        elif not security[2]:
            batch['exceptions'].append({'messageId': witnesses[0]['messageId'], 'status': security[0], 'reason': security[1]})
    return sequences


def selected_observations(reading, ids):
    if (not isinstance(ids, list) or not 1 <= len(ids) <= MAX_SCOPE
            or any(not isinstance(i, str) or not MESSAGE_ID.fullmatch(i) for i in ids)
            or len(ids) != len(set(ids))):
        raise CaptureReadError(f'Select 1 to {MAX_SCOPE} distinct capture observations.')
    if reading.case and any(i not in reading.case_messages for i in ids):
        raise FileNotFoundError
    rows = reading.store.observations(reading.owner, reading.asset_id, ids, include_positions=True)
    if set(rows) != set(ids):
        raise FileNotFoundError
    return rows


def describe_selection(reading, rows, *, registration=None, pfcp_report=None, focus_records=None, verified_paths=None,
                       aka_assessments=None):
    candidates, exceptions, aka_candidates, protocol_results = [], [], [], []
    if verified_paths is None:
        verified_paths = {}
    if aka_assessments is None:
        aka_assessments = {}
    sip_candidates, sip_observed, sip_issues, unmatched = assess_sip_exchanges(reading, rows)
    radio_candidates, radio_issues = describe_radio_paging(reading, rows)
    radio_ids = {identity for candidate in radio_candidates for identity in candidate['evidenceMessageIds']}
    unsupported = 0
    covered = set()
    registration_outcomes = registration.outcomes if registration else []
    registration_issues = registration.issues if registration else {}
    registration_ids = {witness['messageId'] for _, outcome in registration_outcomes for witness in outcome['witnesses']}
    pfcp_ranges = pfcp_report.ranges if pfcp_report else []

    def exception(identity, status, reason):
        covered.add(identity)
        exceptions.append({'messageId': identity, 'status': status, 'reason': reason})

    for identity, req in rows.items():
        if identity in radio_ids:
            covered.add(identity)
            continue
        if identity in radio_issues:
            exception(identity, *radio_issues[identity])
            continue
        if identity in sip_observed:
            if identity in sip_issues:
                exception(identity, *sip_issues[identity])
            else:
                covered.add(identity)
            continue
        if pfcp_report and req['protocol'] == 'PFCP' and req['messageName'] in REPORT_MESSAGES:
            if identity in pfcp_report.issues:
                exception(identity, *pfcp_report.issues[identity])
            else:
                covered.add(identity)
            continue
        if req.get('protocol') == 'PFCP' and req.get('messageName') == MODIFICATION_RESPONSE:
            candidate, issue = describe_modification_response(reading, req)
            if issue:
                exception(identity, *issue)
            else:
                covered.add(identity)
                protocol_results.append(candidate)
            continue
        if req.get('protocol') == 'MAP' and req.get('messageName') == MAP_MT_RESULT:
            candidate = describe_map_mt_result(reading, req)
            if candidate is None:
                exception(identity, 'unresolved', 'The MAP result component and operation do not resolve uniquely.')
            else:
                covered.add(identity)
                protocol_results.append(candidate)
            continue
        if identity in registration_issues:
            exception(identity, *registration_issues[identity])
            continue
        if req['protocol'] == 'NAS-5GS' and req['messageName'].casefold() in REGISTRATION_NAMES:
            if identity in registration_ids:
                covered.add(identity)
            else:
                exception(identity, 'unresolved', 'The NAS direction for this registration message is unverified.')
            continue
        if req.get('protocol') != 'HTTP2':
            unsupported += 1
            exception(identity, 'unsupported_semantics', 'The selected observation is outside the supported description types.')
            continue
        if req.get('http', {}).get('kind') != 'request':
            continue
        peer = req.get('relayEvidence', {}).get('responseId')
        if peer not in rows:
            unmatched += 1
            exception(identity, 'insufficient_coverage', 'No matching final response is available in the selected observations.')
            continue
        res = rows[peer]
        if (res.get('protocol') != 'HTTP2' or res.get('http', {}).get('kind') != 'response'
                or res.get('relayEvidence', {}).get('requestId') != identity):
            exception(identity, 'conflicting_evidence', 'The selected response does not identify this request.')
            continue
        if reading.case and any(len(reading.case_messages[i]) != 1 for i in (identity, peer)):
            exception(identity, 'ambiguous', 'The occurrence has more than one saved Case step.')
            exception(peer, 'ambiguous', 'The exchange does not have a unique pair of saved Case steps.')
            continue
        try:
            exchange = _candidate(reading, req, res, focus_records, verified_paths)
        except UnboundHeader as issue:
            exception(identity, issue.status, str(issue))
            exception(peer, issue.status, str(issue))
        else:
            candidates.append(exchange)
            if req['http'].get('method') == 'PUT' and AKA_CONFIRMATION_URI.fullmatch(verified_paths.get(exchange['id'], '') or ''):
                value, reason, witnesses = assessment = assess_aka_confirmation(reading, res, exchange)
                aka_assessments[exchange['id']] = assessment
                if value:
                    candidate = aka_confirmation_candidate(exchange['id'], value, witnesses)
                    aka_candidates.append(candidate)
                    if focus_records is not None:
                        result, request = witnesses
                        focus_records.append({'id': candidate['id'], 'akaConfirmationResult': value,
                                              'requestFrame': request['fieldFrame'], 'responseFrame': result['fieldFrame']})
                else:
                    exception(peer, 'unresolved', reason)
        covered.update((identity, peer))
    for identity in rows.keys() - covered:
        if rows[identity].get('http', {}).get('kind') == 'response':
            exception(identity, 'insufficient_coverage', 'No matching request is available in the selected observations.')
        else:
            exception(identity, 'unresolved', 'The HTTP/2 request or response headers could not be resolved.')
    order = {identity: index for index, identity in enumerate(rows)}
    exceptions.sort(key=lambda item: order[item['messageId']])
    subscriptions = list(subscription_candidates(reading, rows, candidates, verified_paths))
    explained = {member for subscription in subscriptions for member in subscription['targetMessageIds']}
    for candidate in candidates:
        if set(candidate['evidenceMessageIds']) <= explained:
            candidate['defaultSelected'] = False
    sip_phases = sip_session_phases(reading, rows, sip_candidates)
    if sip_phases is not None:
        for candidate in sip_candidates:
            candidate['defaultSelected'] = False
    candidates.extend(sip_candidates)
    if focus_records is not None:
        for candidate in sip_candidates:
            request, response = candidate['witnesses']
            focus_records.append({
                'id': candidate['id'],
                'sipMethod': rows[request['messageId']]['sip']['method'],
                'sipStatus': rows[response['messageId']]['sip']['status'],
                'requestFrame': request['fieldFrame'],
                'responseFrame': response['fieldFrame'],
            })
    matched_exchanges = len(candidates)
    if sip_phases:
        candidates[0:0] = sip_phases
    candidates.extend(aka_candidates)
    candidates.extend(subscriptions)
    candidates.extend(protocol_results)
    if focus_records is not None:
        for candidate in subscriptions:
            focus_records.append({'id': candidate['id'], 'subscriptionObservation': candidate['title'],
                                  'witnessFrames': [witness['fieldFrame'] for witness in candidate['witnesses']]})
    for radio_candidate in radio_candidates:
        candidates.append(radio_candidate)
        if focus_records is not None:
            focus_records.append({'id': radio_candidate['id'], 'radioObservation': 'Paging followed by RRC connection establishment',
                                  'witnessFrames': [witness['fieldFrame'] for witness in radio_candidate['witnesses']]})
    for witnesses in pfcp_ranges:
        candidate = report_candidate(witnesses)
        candidates.append(candidate)
        if focus_records is not None:
            request, response = witnesses
            focus_records.append({'id': candidate['id'], 'pfcpReport': 'Accepted downlink data report',
                                  'requestFrame': request['fieldFrame'], 'responseFrame': response['fieldFrame']})
    for registration_reason, outcome in registration_outcomes:
        candidate = registration_candidate(registration_reason, outcome)
        candidates.append(candidate)
        if focus_records is not None:
            result, request = candidate['witnesses']
            record = {'id': candidate['id'], 'registrationResult': outcome['label'],
                      'requestFrame': request['fieldFrame'], 'responseFrame': result['fieldFrame']}
            if 'rejectCause' in outcome:
                record['registrationRejectCause'] = outcome['rejectCause']
            focus_records.append(record)
    return dict(resource=reading.resource, producer=PRODUCER, candidates=candidates, exceptions=exceptions,
                coverage=dict(selected=len(rows), matchedExchanges=matched_exchanges, unmatchedRequests=unmatched,
                              unsupported=unsupported, registrationResults=len(registration_outcomes),
                              pfcpReports=len(pfcp_ranges),
                              **({'radioPagingSetups': len(radio_candidates)} if radio_candidates else {})))

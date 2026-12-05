"""Rebind reviewed registration and SMSF recovery evidence to a private capture selection."""

import hashlib
import json
import re

from utils.capture_description_registration import RegistrationAssessment, registration_sms_comparison
from utils.capture_description_subscription import PRODUCER as SUBSCRIPTION_PRODUCER
from utils.capture_descriptions import UnboundHeader, decoded_http2_path, exchange_header
from utils.capture_preview import field_nodes
from utils.capture_registration_review import decoded_field_name
from utils.visio_description_rules import RULE_PATH, http2_stream, load_registration_rules, registration_decisions


_ENDPOINTS = (('src', 'srcIp'), ('src_port', 'srcPort'), ('dst', 'dstIp'), ('dst_port', 'dstPort'))
_DECODER_EXTENT = re.compile(r'; decoder position=([0-9]+); size=([0-9]+)(?:;|$)')
_RAW_NAS = re.compile(r'; raw hex=((?:[a-fA-F0-9]{2})+)$')
_REVIEWED_HTTP_FRAME = re.compile(r'^sbi-f([0-9]+)\.')
_UECM_REGISTRATION = re.compile(r'/nudm-uecm/v\d+/(imsi-\d+)/registrations/amf-3gpp-access')
_SDM_SUBSCRIPTION = re.compile(r'/nudm-sdm/v\d+/(imsi-\d+)/sdm-subscriptions')
_FACTS = {
    'priorDeliveryFailure': 'The earlier reachability request received HTTP 504.',
    'priorReachabilitySubscription': 'The earlier reachability subscription received HTTP 201.',
    'currentSmsfUpdate': 'The later SMSF context update received HTTP 204.',
}


def assess_reviewed_registration(reading, rows, registration, content, reviewed, candidates, source_sha, *,
                                 authentication=None, subscription_matches=None):
    unavailable = 'unresolved', 'The current source page has no available reviewed registration rules.', []
    try:
        binding = json.loads(RULE_PATH.with_name('initial-nr-registration.binding.json').read_bytes())
        if binding['shared_content_sha256'] != source_sha:
            return unavailable, unavailable, None, {}, None, None
        rules = load_registration_rules(binding)
        decisions = {decision['shape']: decision for decision in registration_decisions(
            rules, content['steps'], only_events={'registration-result', 'existing-smsf-recovery',
                                                 'amf-change-subscription', 'smsf-setup-discovery',
                                                 'new-smsf-activation', 'allowed-nssai-delivery',
                                                 'serving-amf-registration-request'})}
        permission, recovery = decisions['3123'], decisions['1751']
        subscription = decisions.get('1564', {})
    except (OSError, KeyError, TypeError, ValueError):
        return unavailable, unavailable, None, {}, None, None
    current_by_coordinates = {}
    for row in rows.values():
        key = (row['protocol'], tuple(row['frames']), row['transport'], *(row[current] for current, _ in _ENDPOINTS))
        current_by_coordinates.setdefault(key, []).append(row)

    resolved = {}

    def resolve(step_id):
        if step_id not in resolved:
            resolved[step_id] = match(step_id)
        return resolved[step_id]

    def match(step_id):
        if not step_id:
            return None
        step = reviewed[step_id]
        capture = step['capture']
        if capture['pcapSha256'] != reading.resource['pcapSha256']:
            return None
        protocol = 'HTTP2' if step['protocol'] == 'HTTP/SBI' else step['protocol']
        key = (protocol, tuple(capture['frames']), capture['transport'], *(capture.get(old) for _, old in _ENDPOINTS))
        matches = current_by_coordinates.get(key, ())
        if protocol == 'NGAP' and matches:
            root = _owned_root(capture['fields'], capture['readingFieldIds'], 'ngap')
            proof = _nas_carrier_proof(root)
            if not proof or proof[-1] != capture.get('nasPduSha256'):
                return None
            matches = [row for row in matches if row['messageName'] == step['messageName']
                       and _nas_carrier_proof(_owned_root(reading._field_roots(row['id'], row), row['readingFieldIds'], 'ngap')) == proof]
        elif protocol == 'HTTP2' and matches:
            matches = reviewed_http_matches(reading, step, matches)
        if len(matches) != 1 or reading.case and len(reading.case_messages[matches[0]['id']]) != 1:
            return None
        return matches[0]

    sms = _sms_permission(reading, rows, registration, permission, resolve)
    if (subscription_matches is not None and subscription.get('status') == 'needs-evidence'
            and permission['status'] == 'source-comparison' and sms[0] in ('supported_match', 'unresolved')):
        callback = decisions.get('2006', {})
        if callback.get('status') == 'bound':
            phase = [resolve(identity) for identity in subscription['phaseWitnessIds']]
            result = resolve(permission['evidenceStepIds'][0])
            serving = resolve(callback['targetStepIds'][0])
            if len(phase) == 3 and all(phase) and result and serving:
                subscription_matches.extend(_subscription_matches(reading, rows, candidates, serving, phase[-1], result))
    subscription_termination = None
    if subscription.get('status') == 'not-reached':
        if sms[0] == 'not_reached':
            subscription_termination = ('not_reached', 'The reviewed registration ended in Registration Reject before the '
                                        'subscription range was reached.', sms[2])
        elif sms[0] in ('ambiguous', 'conflicting_evidence'):
            subscription_termination = sms
        else:
            subscription_termination = ('insufficient_coverage', 'Select the reviewed registration phase and its result '
                                        'to check whether the subscription range was reached.', [])
    exchanges = {tuple(item['evidenceMessageIds']): item['witnesses'] for item in candidates
                 if item['id'].startswith('http2-final-')}
    if authentication is not None:
        authentication.update(_authentication(reading, content, resolve, exchanges))
    recovery_result = (sms if sms[0] == 'conflicting_evidence' and recovery['status'] == 'not-reached'
                       else _recovery(reading, rows, exchanges, recovery, resolve))
    discovery = {rule['shape']: _discovery(reading, decisions[rule['shape']], exchanges, resolve, sms)
                 for rule in rules.get('rules', ()) if rule['event'] == 'smsf-setup-discovery' and rule['shape'] in decisions}
    activation = (_activation(reading, decisions['1736'], exchanges, resolve, sms)
                  if '1736' in decisions else None)
    delivery = (_allowed_nssai_delivery(reading, decisions['1626'], resolve, sms)
                if '1626' in decisions else None)
    return sms, recovery_result, subscription_termination, discovery, activation, delivery


def _subscription_matches(reading, rows, candidates, serving, security, result):
    subscriber = _UECM_REGISTRATION.fullmatch(serving['http']['path'])
    if not subscriber:
        return
    for candidate in candidates:
        if candidate.get('producer') != SUBSCRIPTION_PRODUCER:
            continue
        start = rows[candidate['targetMessageId']]
        if ((start['src'], start['dst']) != (serving['src'], serving['dst'])
                or not max(security['frames']) < min(start['frames'])
                or max(candidate['witnesses'][-1]['frames']) >= min(result['frames'])):
            continue
        try:
            _, _, _, paths, _ = exchange_header(reading, start, 'request')
        except UnboundHeader:
            continue
        target = _SDM_SUBSCRIPTION.fullmatch(paths[0]) if len(paths) == 1 else None
        if target and target[1] == subscriber[1]:
            yield candidate


def _authentication(reading, content, resolve, exchanges):
    """Use the reviewed native boundaries and rebind all required legs on this original."""
    annotations = {note['id'].rsplit('-note-', 1)[1]: note['annotation']
                   for note in content.get('descriptions', ()) if '-note-' in note['id']}
    if not {'1391', '1392', '1393'} <= annotations.keys():
        return
    response, request = annotations['1391']['evidenceStepIds']
    confirmed_request, result = annotations['1392']['evidenceStepIds']
    confirmed_result, command, complete = annotations['1393']['evidenceStepIds']
    if request != confirmed_request or result != confirmed_result:
        return
    bound = {}
    for identity in (response, request, result, command, complete):
        if row := resolve(identity):
            bound[identity] = row
    if not all(identity in bound for identity in (response, request, result)):
        return
    incoming, submitted, final = (bound[identity] for identity in (response, request, result))
    exchange = exchanges.get((submitted['id'], final['id']))
    if not exchange or not incoming['order'] < submitted['order'] < final['order']:
        return
    witness = _root_witness(reading, incoming, 'ngap')
    if not witness:
        return
    witnesses = {response: witness, request: exchange[0], result: exchange[1]}
    for identity in (command, complete):
        if identity in bound and (witness := _root_witness(reading, bound[identity], 'ngap')):
            witnesses[identity] = witness
    for shape in ('1391', '1392', '1393'):
        annotation = annotations[shape]
        ids = annotation['evidenceStepIds']
        if not all(identity in witnesses for identity in ids):
            continue
        if shape == '1393' and not final['order'] < bound[command]['order'] < bound[complete]['order']:
            continue
        placement = annotation['placement']
        after = bound[placement['afterStepId']]
        before = bound[placement['beforeStepId']]
        incoming_owner = after.get('nodeParticipants', {}).get('target', {})
        outgoing_owner = before.get('nodeParticipants', {}).get('source', {})
        reviewed_role = placement['participantId']
        same_owner = (incoming_owner.get('id') and incoming_owner['id'] == outgoing_owner.get('id')
                      and after['target'] == before['source']
                      and all(owner.get('role') in (None, reviewed_role) for owner in (incoming_owner, outgoing_owner)))
        participant = before['source'] if same_owner else None
        yield shape, (after['id'], before['id'], participant, [witnesses[identity] for identity in ids])


def reviewed_http_matches(reading, step, rows):
    """Resolve a reviewed HTTP/2 leg to matching owned headers in this selection."""
    capture = step['capture']
    http = capture['http']
    role = http['kind']
    if role not in ('request', 'response') or not (stream := http2_stream(step)):
        return []
    tcp, http2 = map(str, stream)
    value_field = 'method' if role == 'request' else 'status'
    header_name = 'http2.headers.' + value_field
    expected_path = [http['path']] if role == 'request' else []
    headers = []
    for _, node in field_nodes(capture['fields']):
        frame = _REVIEWED_HTTP_FRAME.match(node['id'])
        if not frame or decoded_field_name(node) != 'http2.stream':
            continue
        values = {}
        for _, field in field_nodes([node]):
            name = decoded_field_name(field)
            values.setdefault(name, []).append(decoded_http2_path(field) if name == 'http2.headers.path' else field.get('value'))
        if values.get('http2.type') != ['1'] or values.get('http2.streamid') != [http2]:
            continue
        if values.get(header_name) != [http[value_field]] or values.get('http2.headers.path', []) != expected_path:
            continue
        backrefs = values.get('http2.request_in', [])
        if role == 'response' and (len(backrefs) != 1 or not isinstance(backrefs[0], str) or not backrefs[0].isascii()
                                   or not backrefs[0].isdecimal() or not 0 < int(backrefs[0]) < int(frame[1])):
            continue
        headers.append((int(frame[1]), backrefs))
    if len(headers) != 1 or headers[0][0] not in capture['frames']:
        return []
    (frame, backrefs), = headers
    verified = []
    for row in rows:
        indexed = row.get('http', {})
        if (row['protocol'] != 'HTTP2' or row['transport'] != capture['transport'] or row['frames'] != capture['frames']
                or any(row[key] != capture.get(old) for key, old in _ENDPOINTS)
                or str(row.get('tcp_stream')) != tcp or indexed.get('kind') != role or indexed.get(value_field) != http[value_field]
                or role == 'request' and [indexed.get('path')] != expected_path):
            continue
        try:
            value, stream_id, references, paths, witness = exchange_header(reading, row, role)
        except UnboundHeader:
            continue
        if (value, stream_id, references, paths, witness['fieldFrame']) == (http[value_field], http2, backrefs, expected_path, frame):
            verified.append(row)
    return verified


def _sms_permission(reading, rows, registration, decision, resolve):
    status = decision['status']
    if status in ('ambiguous', 'conflict'):
        return ('ambiguous' if status == 'ambiguous' else 'conflicting_evidence',
                'The reviewed registration result is not unique.', [])
    if status not in ('source-comparison', 'not-reached'):
        return 'insufficient_coverage', 'The reviewed registration has no verified SMS over NAS result.', []
    phase = decision['phaseWitnessIds']
    result_id = decision.get('resultStepId') or decision['evidenceStepIds'][0]
    result = resolve(result_id)
    selected_phase = [resolve(step_id) for step_id in phase]
    if not result or len(selected_phase) != 3 or not all(selected_phase):
        return 'insufficient_coverage', 'Select the reviewed registration phase and its result to check SMS over NAS.', []
    initial = selected_phase[0]
    carrier_ids = {initial['id'], result['id']}
    nas_ids = {row['id'] for row in rows.values() if row['protocol'] == 'NAS-5GS'
               and row['decoderOccurrence'].get('carrierId') in carrier_ids}
    direct = RegistrationAssessment(
        [(reason, outcome) for reason, outcome in registration.outcomes
         if {witness['messageId'] for witness in outcome['witnesses']} <= nas_ids],
        {identity: issue for identity, issue in registration.issues.items() if identity in nas_ids},
    )
    current = registration_sms_comparison(direct)
    if current[0] in ('ambiguous', 'conflicting_evidence'):
        return current
    if direct.outcomes:
        _, observed = direct.outcomes[0]
        if (observed['label'] != ('Registration Reject' if status == 'not-reached' else 'Registration Accept')
                or ('smsAllowed' in observed and observed['smsAllowed'] != decision.get('smsAllowed'))):
            return 'conflicting_evidence', 'The current decoded result differs from the reviewed recording.', []
        if current[0] in ('supported_match', 'not_reached'):
            return current
    witnesses = [_root_witness(reading, row, 'ngap') for row in (result, initial)]
    if not all(witnesses):
        return 'unresolved', 'The selected decode does not resolve the reviewed NGAP carriers.', []
    if status == 'not-reached':
        return ('not_reached', 'The reviewed NAS decode of this recording shows Registration Reject before SMS over NAS '
                'permission is carried in Registration Accept. The linked observations show the NGAP carriers.', witnesses)
    state = 'Allowed' if decision['smsAllowed'] else 'Not Allowed'
    return ('unresolved', f'The reviewed Registration Accept in this recording reports SMS over NAS as {state}. '
            'The selected observations expose its NGAP carrier. The NAS permission field is unavailable in this view.', witnesses)


def _allowed_nssai_delivery(reading, decision, resolve, sms):
    if sms[0] in ('conflicting_evidence', 'ambiguous'):
        return sms
    status = decision['status']
    if status == 'ambiguous':
        return 'ambiguous', 'The reviewed recording has no unique wireless delivery for Allowed NSSAI.', []
    if status == 'conflict':
        return 'conflicting_evidence', 'The reviewed registration evidence disagrees.', []
    phase = decision['phaseWitnessIds']
    if status in ('bound', 'not-reached') and len(phase) == 3:
        initial, confirmation, security = (resolve(step_id) for step_id in phase)
        result = resolve(decision.get('resultStepId'))
        if initial and confirmation and security and result:
            witnesses = [_root_witness(reading, row, 'ngap') for row in (result, initial)]
            if all(witnesses) and status == 'not-reached' and sms[0] == 'not_reached':
                return ('not_reached', 'The reviewed initial registration ended in Registration Reject before '
                        'Registration Accept could deliver Allowed NSSAI.', witnesses)
            if all(witnesses) and status == 'bound' and sms[0] != 'not_reached':
                return ('unresolved', 'Independent decoding of this original capture confirms that Registration Accept '
                        'delivered Allowed NSSAI over the radio link. The linked NGAP observations locate that registration '
                        'in the current view. Wireless delivery is not resolved in this decode. The drawing describes '
                        'possible later reuse, and this evidence does not establish UE storage or reuse.', witnesses)
    return 'insufficient_coverage', 'Select the reviewed registration phase and its result to compare Allowed NSSAI delivery.', []


def _activation(reading, decision, exchanges, resolve, sms):
    status = decision['status']
    if status == 'not-reached' and sms[0] == 'not_reached':
        return 'not_reached', 'The reviewed registration ended before the SMSF activation stage.', sms[2], []
    if status == 'not-reached' and sms[0] in ('conflicting_evidence', 'ambiguous'):
        return (*sms, [])
    if status in ('ambiguous', 'conflict'):
        return ('ambiguous' if status == 'ambiguous' else 'conflicting_evidence',
                'The reviewed SMSF activation stage has no unique evidence.', [], [])
    if status not in ('bound', 'source-comparison'):
        return 'insufficient_coverage', 'The selected registration has no verified first SMSF activation range.', [], []

    unavailable = ('insufficient_coverage', 'Select the reviewed registration phase, the empty lookup and '
                   'all of the relevant SMSF transactions to check this range.', [], [])
    phase = decision['phaseWitnessIds']
    if len(phase) != 3 or not all(resolve(identity) for identity in phase):
        return unavailable
    evidence = [resolve(identity) for identity in decision['evidenceStepIds']]
    if not all(evidence):
        return unavailable
    lookup, create, created, *update = evidence
    setup = exchanges.get((create['id'], created['id']))
    lookup_pairs = [witnesses for (_, response), witnesses in exchanges.items() if response == lookup['id']]
    empty = _root_witness(reading, lookup, 'json', require_empty_object=True)
    if not setup or len(lookup_pairs) != 1 or not empty or lookup['order'] >= create['order']:
        return unavailable
    [lookup_pair] = lookup_pairs
    if status == 'source-comparison':
        update_pair = exchanges.get(tuple(row['id'] for row in update))
        if not update_pair or created['order'] >= update[0]['order']:
            return unavailable
        return ('unresolved', 'An earlier empty lookup precedes SMSF context creation in this recording. '
                'A later registration updates the retained context and receives HTTP 204.',
                [lookup_pair[0], empty, *setup, *update_pair], [])

    members = [resolve(identity) for identity in decision['targetStepIds']]
    if not members or not all(members):
        return unavailable
    positions = [row.get('capturePosition') for row in members]
    if positions[0] is None or positions != list(range(positions[0], positions[0] + len(positions))):
        return unavailable
    ids = [row['id'] for row in members]
    member_ids = set(ids)
    by_id = {witness['messageId']: witness for pair, witnesses in exchanges.items()
             if all(identity in member_ids for identity in pair) for witness in witnesses}
    lookup_position = lookup.get('capturePosition')
    if set(by_id) != member_ids or lookup_position is None or lookup_position >= positions[0]:
        return unavailable
    return ('supported_match', 'The SMSF context lookup returns an empty object. The following range '
            'starts at NRF discovery and ends with HTTP 201 for the first SMSF context creation.',
            [*(by_id[identity] for identity in ids), lookup_pair[0], empty], ids)


def _discovery(reading, decision, exchanges, resolve, sms):
    status = decision['status']
    if status == 'not-reached' and sms[0] == 'not_reached':
        return 'not_reached', 'The reviewed registration ended before initial SMSF setup and its discovery stage.', sms[2]
    if status == 'not-reached' and sms[0] in ('conflicting_evidence', 'ambiguous'):
        return sms
    if status == 'bound':
        # The review establishes which phase these steps belong to. The current
        # selection must still contain both exchanges and both boundaries.
        identities = [*decision['targetStepIds'], *decision['setupStepIds'], *decision['boundaryStepIds']]
        observations = {identity: resolve(identity) for identity in dict.fromkeys(identities)}
        if all(observations.values()) and len({row['id'] for row in observations.values()}) == len(observations):
            query, reply, start, end, left, right = (observations[identity] for identity in identities)
            discovery = exchanges.get((query['id'], reply['id']))
            setup = exchanges.get((start['id'], end['id']))
            if discovery and setup and left['order'] < query['order'] < reply['order'] < right['order']:
                witnesses = {witness['messageId']: witness for witness in [*discovery, *setup]}
                for boundary in (left, right):
                    if boundary['id'] not in witnesses:
                        try:
                            witnesses[boundary['id']] = exchange_header(reading, boundary, boundary['http']['kind'])[-1]
                        except UnboundHeader:
                            break
                else:
                    return 'supported_match', 'The recorded NRF exchange belongs to the reviewed initial SMSF setup stage.', list(witnesses.values())
        return 'insufficient_coverage', 'Select the verified NRF exchange, both setup messages and both stage boundaries.', []
    if status == 'ambiguous':
        return 'ambiguous', 'The reviewed recording has more than one possible SMSF discovery stage or exchange.', []
    if status == 'conflict':
        return 'conflicting_evidence', 'The reviewed SMSF discovery phase has conflicting evidence.', []
    if status == 'not-reached':
        return 'insufficient_coverage', 'Select the reviewed registration phase and result to verify where SMSF setup was bypassed.', []
    return 'insufficient_coverage', 'The reviewed recording does not establish this discovery exchange during SMSF setup.', []


def _recovery(reading, rows, ordinary_exchanges, decision, resolve):
    def pair(fact):
        observation = decision.get('observations', {}).get(fact, {})
        steps = [resolve(step_id) for step_id in observation.get('stepIds', ())]
        if len(steps) != 2 or not all(steps):
            return []
        return ordinary_exchanges.get(tuple(row['id'] for row in steps), [])

    phase = decision.get('phaseWitnessIds', ())
    phase_selected = len(phase) == 3 and all(resolve(step_id) is not None for step_id in phase)
    if decision['status'] == 'not-reached':
        result = resolve(decision.get('resultStepId'))
        witness = _root_witness(reading, result, 'ngap') if result and phase_selected else None
        if witness:
            return ('not_reached', 'The reviewed NAS decode shows Registration Reject before SMSF recovery. '
                    'The linked NGAP observation carries that result.', [witness])
        return 'insufficient_coverage', 'Select the reviewed registration phase and its result carrier to verify where recovery was bypassed.', []
    if decision['status'] == 'not-applicable':
        exchange = pair('currentSmsfLookup')
        if exchange and phase_selected:
            response = rows[exchange[-1]['messageId']]
            empty = _root_witness(reading, response, 'json', require_empty_object=True)
            if empty:
                return 'supported_not_applicable', 'The current-phase SMSF lookup returned an empty context. The existing-context condition does not apply.', [exchange[0], empty]
        return 'insufficient_coverage', 'Select the reviewed registration phase and the lookup with its decoded empty response.', []
    if decision['status'] in ('ambiguous', 'conflict'):
        status = 'ambiguous' if decision['status'] == 'ambiguous' else 'conflicting_evidence'
        return status, 'The reviewed registration has no uniquely established recovery phase.', []

    witnesses, facts = [], []
    for key, label in _FACTS.items():
        exchange = pair(key)
        if exchange:
            witnesses.extend(exchange)
            facts.append(label)
    facts.append('The current-phase nonempty SMSF lookup, the AMF-local URRP-AMF flag and the recovery range remain unverified.')
    if phase_selected:
        if _FACTS['priorDeliveryFailure'] not in facts:
            facts.append('Prior delivery failure remains unverified.')
        if _FACTS['priorReachabilitySubscription'] not in facts:
            facts.append('The prior reachability subscription remains unverified.')
    elif not witnesses:
        facts.append('Select the reviewed registration phase to assess the remaining recovery prerequisites.')
    return 'insufficient_coverage', ' '.join(facts), witnesses


def _owned_root(roots, field_ids, protocol):
    owned = [node for _, node in field_nodes(roots) if node['id'] in field_ids
             and decoded_field_name(node) == protocol]
    return owned[0] if len(owned) == 1 else None


def _nas_carrier_proof(root):
    """Use decoder extents only in the same frame, plus the exact carried NAS bytes."""
    if root is None:
        return None
    carriers = [node for _, node in field_nodes([root]) if decoded_field_name(node) == 'ngap.NAS_PDU']
    if len(carriers) != 1:
        return None
    carrier, = carriers
    extent = _DECODER_EXTENT.search(root['description'])
    payload_extent = _DECODER_EXTENT.search(carrier['description'])
    raw = _RAW_NAS.search(carrier['description'])
    if not (extent and payload_extent and raw):
        return None
    start, size = map(int, extent.groups())
    payload_start, payload_size = map(int, payload_extent.groups())
    if not (start <= payload_start < start + size and 0 < payload_size <= start + size - payload_start
            and len(raw[1]) == 2 * payload_size):
        return None
    return start, size, payload_start, payload_size, hashlib.sha256(bytes.fromhex(raw[1])).hexdigest()


def _root_witness(reading, row, protocol, *, require_empty_object=False):
    root = _owned_root(reading._field_roots(row['id'], row), row['readingFieldIds'], protocol)
    if root is None:
        return None
    path = [root['id']]
    if require_empty_object:
        entries = root.get('children', ())
        if (len(entries) != 1 or decoded_field_name(entries[0]) != 'json.object'
                or entries[0].get('type') != 'leaf' or entries[0].get('children')):
            return None
        path.append(entries[0]['id'])
    coordinate = re.match(r'frame-([0-9]+)\.', root['id'])
    if not coordinate:
        return None
    frame = int(coordinate[1])
    locations = [location for location in row['packetLocations'] if location['frame'] == frame]
    if frame not in row['frames'] or len(locations) != 1:
        return None
    return {'messageId': row['id'], 'decoderOccurrence': row['decoderOccurrence'], 'frames': [frame],
            'fieldFrame': frame, 'packetLocations': locations, 'fieldPath': path}

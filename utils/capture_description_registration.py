"""Scope a decoded NAS registration result to its own NGAP UE and request."""

from collections import defaultdict
from dataclasses import dataclass

from utils.capture_preview import field_nodes
from utils.capture_registration_review import decoded_field_name


_RESULT_NAMES = {'registration accept', 'registration reject'}
_PROTECTED = 'security-protected nas (payload undecoded)'
REGISTRATION_NAMES = {'registration request', *_RESULT_NAMES}
_NO_RESULT = 'No decoded Registration Accept or Reject is bound to this selected initial request.'
_PROTECTED_RESULT = ('The selected UE context contains protected downlink NAS with an undecoded payload. '
                     'The registration result cannot be verified.')
_MULTIPLE_REQUESTS = 'Multiple registration requests could precede the selected result.'


@dataclass
class RegistrationAssessment:
    outcomes: list
    issues: dict


def _nas_observation(reading, row):
    frame, = row['frames']
    locations = [item for item in row['packetLocations'] if item['frame'] == frame]
    if len(locations) != 1 or len(row.get('readingFieldIds', ())) != 1:
        return None
    root_id, = row['readingFieldIds']
    roots = reading._field_roots(row['id'], row)
    scoped = [node for _, node in field_nodes(roots) if node['id'] == root_id]
    if len(scoped) != 1 or decoded_field_name(scoped[0]) != 'nas-5gs':
        return None
    paths, fields, mobile_identities = {}, {}, set()
    for parent, node in field_nodes(scoped):
        if node['id'] in paths:
            return None
        paths[node['id']] = [*paths.get(parent, ()), node['id']]
        if node.get('type') == 'leaf':
            fields.setdefault(decoded_field_name(node), []).append((node.get('value'), paths[node['id']]))
        elif node.get('label') == '5GS mobile identity':
            mobile_identities.add(node['id'])
    return fields, locations, mobile_identities


def _field(fields, name):
    matches = fields.get('nas-5gs.mm.' + name, ())
    return matches[0] if len(matches) == 1 else (None, None)


def _witness(row, path, locations):
    return dict(messageId=row['id'], decoderOccurrence=row['decoderOccurrence'], frames=row['frames'],
                fieldFrame=row['frames'][0], packetLocations=locations, fieldPath=path)


def _initial_request_witness(reading, request):
    observation = _nas_observation(reading, request)
    return _initial_witness_from_fields(request, observation)


def _initial_witness_from_fields(request, observation):
    if not observation:
        return None
    fields, locations, _ = observation
    code, _ = _field(fields, 'message_type')
    reg_type, path = _field(fields, '5gs_reg_type')
    if code in ('0x41', '65') and reg_type == '1':
        return _witness(request, path, locations)
    return None


def _context(rows, row):
    if len(row.get('frames', ())) != 1 or row['transport'] != 'SCTP':
        return None
    carrier = rows.get(row.get('decoderOccurrence', {}).get('carrierId'))
    context = row.get('ngap', {})
    association = context.get('association', {}).get('scope')
    ran_id = context.get('ranUeId')
    if (not carrier or carrier['protocol'] != 'NGAP' or carrier['frames'] != row['frames']
            or carrier.get('ngap') != context or not association or ran_id is None
            or (row['src'], row['src_port'], row['dst'], row['dst_port']) != (
                carrier['src'], carrier['src_port'], carrier['dst'], carrier['dst_port'])
            or not all(row[key] for key in ('src', 'src_port', 'dst', 'dst_port'))):
        return None
    return association, ran_id


def aka_response_observations(reading, rows):
    """Yield selected NAS Authentication Responses with uniquely owned RES* fields."""
    for row in rows.values():
        if (row['protocol'] != 'NAS-5GS' or row['messageName'].casefold() != 'authentication response'
                or row.get('direction') != 'uplink' or not _context(rows, row)
                or reading.case and len(reading.case_messages[row['id']]) != 1):
            continue
        carrier = rows[row['decoderOccurrence']['carrierId']]
        if (carrier['messageName'] != 'UplinkNASTransport' or carrier['packetLocations'] != row['packetLocations']
                or reading.case and len(reading.case_messages[carrier['id']]) != 1):
            continue
        observation = _nas_observation(reading, row)
        if not observation:
            continue
        fields, locations, _ = observation
        code, _ = _field(fields, 'message_type')
        res_star = fields.get('nas-eps.emm.res', ())
        if code in ('0x57', '87') and len(res_star) == 1:
            value, path = res_star[0]
            yield value, _witness(row, path, locations)


def _sctp_peers(row):
    return (row['src'], row['src_port']), (row['dst'], row['dst_port'])


def _owned_ngap_nas(reading, carrier, nas):
    roots = reading._field_roots(carrier['id'], carrier)
    scopes = carrier.get('readingFieldIds', ())
    ngap = [node for _, node in field_nodes(roots)
            if node['id'] in scopes and decoded_field_name(node) == 'ngap']
    if len(scopes) != 1 or len(ngap) != 1:
        return False
    procedures = [node for _, node in field_nodes(ngap)
                  if decoded_field_name(node) == f"ngap.{carrier['messageName']}_element"]
    if len(procedures) != 1:
        return False
    fields = defaultdict(list)
    for _, node in field_nodes(procedures):
        fields[decoded_field_name(node)].append(node)
    payloads = fields['ngap.NAS_PDU']
    if len(payloads) != 1:
        return False
    children = [node['id'] for _, node in field_nodes(payloads) if decoded_field_name(node) == 'nas-5gs']
    return children == nas.get('readingFieldIds') and all(
        [node['value'] for node in fields[f'ngap.{name}'] if node.get('type') == 'leaf'] == [carrier['ngap'][key]]
        for key, name in (('ranUeId', 'RAN_UE_NGAP_ID'), ('amfUeId', 'AMF_UE_NGAP_ID')))


def nas_security_prefix(reading, rows, response, confirmed_frame):
    """Resolve the first two NGAP carriers after a bound Authentication Response."""
    missing = 'Select the NAS Security Mode Command and the protected uplink with their NGAP carriers.'
    uncertain = 'The selected NAS security stage lacks uniquely owned command or protected uplink fields.'
    incoming = rows[response['messageId']]
    initial = rows.get(incoming.get('decoderOccurrence', {}).get('carrierId'))
    context = _context(rows, incoming)
    amf_id = incoming.get('ngap', {}).get('amfUeId')
    if not context or amf_id is None or incoming['packetLocations'] != initial['packetLocations']:
        return 'insufficient_coverage', 'The NAS Authentication Response lacks a verified NGAP UE association.', []
    if not _owned_ngap_nas(reading, initial, incoming):
        return 'unresolved', 'The Authentication Response does not have a unique NGAP NAS PDU owner.', []
    association, ran_id = context
    uplink = _sctp_peers(incoming)
    interface = tuple(response['packetLocations'][0].get(key) for key in ('sectionNumber', 'interfaceId'))
    next_carriers = []
    for carrier in rows.values():
        if carrier['protocol'] != 'NGAP' or max(carrier['frames']) <= response['fieldFrame']:
            continue
        peer_context = carrier.get('ngap', {})
        peer_association = peer_context.get('association', {}).get('scope')
        if peer_association != association and _sctp_peers(carrier) not in (uplink, uplink[::-1]):
            continue
        peer_ran, peer_amf = peer_context.get('ranUeId'), peer_context.get('amfUeId')
        if peer_ran not in (None, ran_id) and peer_amf not in (None, amf_id):
            continue
        next_carriers.append(carrier)
    if len(next_carriers) < 2:
        return 'insufficient_coverage', missing, []
    command, protected = sorted(next_carriers, key=lambda row: row['capturePosition'])[:2]

    observations = defaultdict(list)
    for row in rows.values():
        if row['protocol'] == 'NAS-5GS':
            observations[row.get('decoderOccurrence', {}).get('carrierId')].append(row)
    witnesses = []
    for carrier, procedure, direction, peers, label, field, values in (
        (command, 'DownlinkNASTransport', 'downlink', uplink[::-1], 'security mode command',
         'nas-5gs.mm.message_type', ('0x5d', '93')),
        (protected, 'UplinkNASTransport', 'uplink', uplink, _PROTECTED,
         'nas-5gs.security_header_type', ('4', '0x04', '0x4')),
    ):
        observed = carrier.get('ngap', {})
        if (observed.get('association', {}).get('scope') != association
                or observed.get('ranUeId') is None or observed.get('amfUeId') is None):
            return 'insufficient_coverage', missing, []
        if (observed['ranUeId'], observed['amfUeId']) != (ran_id, amf_id):
            return 'conflicting_evidence', 'An intervening NGAP carrier reuses one UE ID with a different peer UE ID.', []
        if carrier['messageName'] != procedure or _sctp_peers(carrier) != peers:
            return 'ambiguous', 'An intervening NGAP carrier interrupts the selected NAS security sequence.', []
        children = observations[carrier['id']]
        if len(children) > 1:
            return 'ambiguous', 'A NAS security carrier has multiple selected NAS observations.', []
        if not children:
            return 'insufficient_coverage', missing, []
        nas, = children
        if (not _context(rows, nas) or nas.get('direction') != direction
                or nas['packetLocations'] != carrier['packetLocations']
                or tuple(carrier['packetLocations'][0].get(key) for key in ('sectionNumber', 'interfaceId')) != interface
                or reading.case and any(len(reading.case_messages[row['id']]) != 1 for row in (nas, carrier))):
            return 'insufficient_coverage', missing, []
        if nas['messageName'].casefold() != label or not _owned_ngap_nas(reading, carrier, nas):
            return 'unresolved', uncertain, []
        observation = _nas_observation(reading, nas)
        matches = observation[0].get(field, ()) if observation else ()
        if len(matches) != 1 or matches[0][0] not in values:
            return 'unresolved', uncertain, []
        if field == 'nas-5gs.security_header_type' and observation[0].get('nas-5gs.mm.message_type'):
            return 'unresolved', uncertain, []
        witnesses.append(_witness(nas, matches[0][1], observation[1]))

    first, last = witnesses
    if not confirmed_frame < first['fieldFrame'] < last['fieldFrame']:
        return 'ambiguous', 'The NAS security observations lack a strict post-confirmation capture order.', []
    if any(carrier['id'] not in (command['id'], protected['id']) and min(carrier['frames']) <= last['fieldFrame']
           for carrier in next_carriers):
        return 'ambiguous', 'Another NGAP carrier overlaps the selected NAS security sequence.', []
    start, end = initial['capturePosition'], rows[last['messageId']]['capturePosition']
    covered = sum(start <= row['capturePosition'] <= end for row in rows.values())
    if covered != end - start + 1:
        return 'insufficient_coverage', 'Select the intervening observations to verify the order of the NAS security stage.', []
    return ('unresolved',
            'After the verified 5G AKA confirmation, the capture shows NAS Security Mode Command and a protected uplink '
            'NAS message for the same NGAP UE context. The uplink payload is undecoded, so NAS security completion remains unverified.',
            witnesses)


def assess_registration_outcomes(reading, rows):
    requests, results = [], []
    by_context, by_request = defaultdict(list), defaultdict(list)
    issues, protected = {}, set()
    for row in rows.values():
        if row['protocol'] != 'NAS-5GS':
            continue
        name = row['messageName'].casefold()
        if name not in REGISTRATION_NAMES and name != _PROTECTED:
            continue
        identity = row['id']
        context = _context(rows, row)
        if not context:
            if name != _PROTECTED:
                issues[identity] = ('insufficient_coverage', 'The selected NAS message lacks a verified NGAP carrier or UE context.')
            continue
        if name != _PROTECTED and reading.case and len(reading.case_messages[identity]) != 1:
            issues[identity] = ('ambiguous', 'The NAS occurrence has more than one saved Case step.')
        src, dst = (row['src'], row['src_port']), (row['dst'], row['dst_port'])
        if name == 'registration request':
            if row.get('direction') == 'uplink':
                requests.append(row)
                by_context[context, src, dst].append(row)
        elif row.get('direction') == 'downlink':
            results.append(((context, dst, src), row, name))
    for key, result, name in results:
        result_id = result['id']
        amf_id = result['ngap'].get('amfUeId')
        predecessors = [row for row in by_context[key]
                        if amf_id is not None and row['frames'][0] < result['frames'][0]
                        and row['ngap'].get('amfUeId') in (None, amf_id)]
        if name == _PROTECTED:
            if predecessors:
                protected.update(row['id'] for row in predecessors)
                issues[result_id] = ('unresolved', _PROTECTED_RESULT)
            continue
        if len(predecessors) > 1:
            issue = ('ambiguous', _MULTIPLE_REQUESTS)
            issues[result_id] = issue
            issues.update((row['id'], issue) for row in predecessors)
        elif predecessors:
            by_request[predecessors[0]['id']].append((result, name))
        else:
            issues[result_id] = ('insufficient_coverage', 'No selected registration request is bound to this result.')
    outcomes = []
    for request in requests:
        identity = request['id']
        paired = by_request[identity]
        issue = issues.get(identity)
        if not issue and len(paired) > 1:
            if len({row['ngap']['amfUeId'] for row, _ in paired}) == 1 and len({name for _, name in paired}) > 1:
                issue = ('conflicting_evidence', 'Both Registration Accept and Reject match the selected request.')
            else:
                issue = ('ambiguous', 'Multiple registration results match this request.')
        if not issue and len(paired) == 1:
            (result, name), = paired
            issue = issues.get(result['id'])
            if not issue:
                status, reason, outcome = _registration_pair(reading, request, result, name)
                if outcome:
                    outcomes.append((reason, outcome))
                    continue
                issue = status, reason
        if not issue:
            issue = ('unresolved', _PROTECTED_RESULT) if identity in protected else ('insufficient_coverage', _NO_RESULT)
        issues[identity] = issue
        issues.update((row['id'], issue) for row, _ in paired)
    return RegistrationAssessment(outcomes, issues)


def _registration_pair(reading, request, result, name):
    request_witness = _initial_request_witness(reading, request)
    result_observation = _nas_observation(reading, result)
    if not result_observation:
        return 'unresolved', 'The selected NAS fields did not resolve uniquely.', None
    result_fields, result_locations, _ = result_observation
    result_code, result_path = _field(result_fields, 'message_type')
    reject = name == 'registration reject'
    if not request_witness or result_code not in (('0x44', '68') if reject else ('0x42', '66')):
        return 'unresolved', 'The decoded message type or initial registration type could not be confirmed.', None
    result_witness = _witness(result, result_path, result_locations)
    result_label = 'Registration Reject' if reject else 'Registration Accept'
    outcome = {'label': result_label, 'witnesses': [result_witness, request_witness]}
    reason = f'The captured initial Registration Request received {result_label}.'
    cause, cause_path = _field(result_fields, '5gmm_cause')
    if (reject and isinstance(cause, str) and cause.isascii() and cause.isdecimal()
            and 1 <= len(cause) <= 3 and int(cause) <= 255 and cause_path[:-2] == result_path[:-1]):
        outcome['rejectCause'] = int(cause)
        outcome['rejectCauseWitness'] = _witness(result, cause_path, result_locations)
        reason = f'The captured initial Registration Request received Registration Reject with 5GMM cause {int(cause)}.'
    allowed, sms_path = _field(result_fields, 'reg_res.sms_all')
    if not reject and allowed in ('True', 'False', '1', '0'):
        outcome['smsAllowed'] = allowed in ('True', '1')
        outcome['smsWitness'] = _witness(result, sms_path, result_locations)
    return 'supported_match', reason, outcome


def registration_entrance(reading, rows):
    entries = []
    for request in rows.values():
        if (request['protocol'] != 'NAS-5GS' or request['messageName'].casefold() != 'registration request'
                or request.get('direction') != 'uplink' or not _context(rows, request)):
            continue
        carrier = rows[request['decoderOccurrence']['carrierId']]
        if carrier['messageName'] == 'InitialUEMessage':
            entries.append((carrier, request))
    if len(entries) > 1:
        return 'ambiguous', 'More than one selected Initial UE Message carries a Registration Request.', None
    if not entries:
        return 'insufficient_coverage', 'Select the Initial UE Message and its carried Registration Request.', None
    (carrier, request), = entries
    if reading.case and any(len(reading.case_messages[row['id']]) != 1 for row in (carrier, request)):
        return 'ambiguous', 'A registration observation has more than one step in this Case.', None
    observation = _nas_observation(reading, request)
    request_witness = _initial_witness_from_fields(request, observation)
    if not request_witness:
        return 'unresolved', 'The carried initial registration type cannot be confirmed.', None
    if carrier['packetLocations'] != request['packetLocations']:
        return 'unresolved', 'The initial request and its carrier do not have the same capture coordinates.', None
    return 'supported_match', '', (carrier, request_witness, observation)


def registration_nr_location(reading, entrance):
    status, reason, evidence = entrance
    if evidence is None:
        return status, reason, []
    carrier, request_witness, _ = evidence
    frame, = carrier['frames']
    locations = [item for item in carrier['packetLocations'] if item['frame'] == frame]
    roots = reading._field_roots(carrier['id'], carrier)
    scope = carrier.get('readingFieldIds', [])
    ngap = [node for _, node in field_nodes(roots) if node['id'] in scope and decoded_field_name(node) == 'ngap']
    if locations != request_witness['packetLocations'] or len(scope) != 1 or len(ngap) != 1:
        return 'unresolved', 'The NR location and registration request cannot be bound to the same captured carrier.', []
    paths, names = {}, {}
    locations_found = []
    for parent, node in field_nodes(ngap):
        identity = node['id']
        if identity in paths:
            return 'unresolved', 'The NGAP field paths are not unique.', []
        paths[identity] = [*paths.get(parent, ()), identity]
        names[identity] = decoded_field_name(node)
        if names[identity] == 'ngap.UserLocationInformation':
            locations_found.append(node)
    if len(locations_found) > 1:
        return 'ambiguous', 'More than one User Location Information field appears in the selected carrier.', []
    if not locations_found:
        return 'insufficient_coverage', 'The selected Initial UE Message has no decoded User Location Information field.', []
    location, = locations_found
    path = paths[location['id']]
    nas_path = paths.get(request_witness['fieldPath'][0], [])
    common = [key for key in path if key in nas_path and names[key] == 'ngap.InitialUEMessage_element']
    nr = [node for node in location.get('children', []) if decoded_field_name(node) == 'ngap.userLocationInformationNR_element']
    if len(common) != 1 or len(nr) != 1:
        return 'unresolved', 'A unique NR location choice and NAS request could not be verified in the same Initial UE Message.', []
    return 'supported_match', ('The captured Initial UE Message carries NR User Location Information alongside the initial Registration Request. '
                               'The preceding radio exchange remains unverified.'), [_witness(carrier, path, locations), request_witness]


def registration_identity(entrance):
    status, reason, evidence = entrance
    if evidence is None:
        return status, reason, None
    _, request_witness, (fields, _, mobile_identities) = evidence
    identity, path = _field(fields, 'type_id')
    _, message_type_path = _field(fields, 'message_type')
    if not path or len(path) < 3 or path[:-2] != message_type_path[:-1] or path[-2] not in mobile_identities:
        return 'unresolved', 'No unique 5GS mobile identity type is verified in the initial Registration Request.', None
    return status, reason, (identity, {**request_witness, 'fieldPath': path})


def registration_identity_request_comparison(identity_fact):
    status, reason, evidence = identity_fact
    if evidence is None:
        return status, reason, []
    identity, witness = evidence
    if identity == '1':
        return 'supported_not_applicable', (
            'The captured initial Registration Request already carries SUCI. '
            "The drawing's condition for this Identity Request branch is not met."), [witness]
    if identity == '2':
        return 'needs_review', (
            'The captured initial Registration Request carries a 5G-GUTI. '
            'The Identity Request and Identity Response exchange remains unverified.'), [witness]
    return 'unresolved', "The decoded mobile identity does not establish the drawing's branch condition.", []


def registration_suci_comparison(entrance, identity_fact):
    status, reason, evidence = identity_fact
    if evidence is None:
        return status, reason, []
    identity, witness = evidence
    _, _, (fields, _, _) = entrance[2]
    scheme, path = _field(fields, 'suci.scheme_id')
    labels = {'0': 'the NULL scheme', '1': 'Profile A', '2': 'Profile B'}
    if identity != '1' or scheme not in labels or witness['fieldPath'][:-1] != path[:-1]:
        return 'unresolved', 'No unique SUCI protection scheme is verified in the initial Registration Request.', []
    text = f'The captured initial Registration Request uses {labels[scheme]} for SUCI protection. '
    text += 'Visio illustrates the NULL scheme in the optional Identity Response.'
    return ('supported_match' if scheme == '0' else 'source_comparison'), text, [{**witness, 'fieldPath': path}]


def registration_candidate(reason, outcome):
    result, request = outcome['witnesses']
    target = outcome.get('rejectCauseWitness', result)
    return {'id': f'nas-registration-{request["messageId"]}-{result["messageId"]}',
            'producer': 'nas-registration-outcome/3' if 'rejectCause' in outcome else 'nas-registration-outcome/2',
            'status': 'supported_match',
            'title': outcome['label'], 'text': reason, 'targetMessageId': result['messageId'],
            'fieldPath': target['fieldPath'], 'witnesses': [target, request],
            'evidenceMessageIds': [witness['messageId'] for witness in outcome['witnesses']]}


def registration_sms_comparison(assessment):
    for status, reason in assessment.issues.values():
        if status in ('ambiguous', 'conflicting_evidence'):
            return status, reason, []
    if len(assessment.outcomes) > 1:
        return 'ambiguous', 'Select one initial registration and its result for this Visio note.', []
    if not assessment.outcomes:
        for status, reason in assessment.issues.values():
            if status == 'unresolved':
                return status, reason, []
        return 'insufficient_coverage', _NO_RESULT, []
    (_, outcome), = assessment.outcomes
    if outcome['label'] == 'Registration Reject':
        return ('not_reached',
                'The selected initial registration received Registration Reject. This branch did not reach the SMS over NAS field in Registration Accept.',
                outcome['witnesses'])
    if 'smsWitness' not in outcome:
        return 'insufficient_coverage', 'Registration Accept is present, but its SMS over NAS field is unavailable.', []
    state = 'Allowed' if outcome['smsAllowed'] else 'Not Allowed'
    return 'supported_match', f'The captured Registration Accept reports SMS over NAS as {state}.', [
        outcome['smsWitness'], outcome['witnesses'][1]]

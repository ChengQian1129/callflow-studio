"""Capture diagnostics and evidence-backed Case matches."""
from itertools import islice
import json
import re
from urllib.parse import urlencode

from database import db, PublicCaseRelease, PublicCaseRevision, TestCase
from utils.capture_preview import CaptureRead, CaptureReadError, field_nodes
from utils.capture_registration_review import decoded_field_name, policy_field, registration_reason, reviewed_registration
from utils.content_access import published_shared_cases, visible_case
from utils.shared_case_revisions import bound_capture_pcap, latest_revision, project_revision, read_revision


def signature(value):
    if not isinstance(value, dict):
        return None
    protocol, code, function, side = (value.get(key) for key in ('protocol', 'code', 'function', 'side'))
    if (protocol == 'SIP' and isinstance(code, str) and re.fullmatch(r'[3-6][0-9]{2}', code)
            and isinstance(function, str) and re.fullmatch(r'[A-Za-z0-9-]{1,30}', function)
            and side in ('calling', 'called')):
        return protocol, code, function, side
    return None


def private_preview(resource, **focus):
    return '/?workspace=studio&view=preview#' + urlencode(
        {'capturePreview': json.dumps({**resource, **focus}, separators=(',', ':'))})


def observation_fields(reading, message):
    roots = set(message.get('readingFieldIds', ()))
    decoded = reading._field_roots(message['id'], message)
    selected = [node for _, node in field_nodes(decoded) if node['id'] in roots]
    fields = {}
    for _, node in field_nodes(selected):
        if node.get('type') == 'leaf':
            fields.setdefault(decoded_field_name(node), []).append(node)
    return fields


def registration_reject(reading, message):
    fields = observation_fields(reading, message)
    message_types = fields.get('nas-5gs.mm.message_type', ())
    causes = fields.get('nas-5gs.mm.5gmm_cause', ())
    if (len(message_types) != 1 or message_types[0].get('value') not in ('0x44', '68')
            or len(causes) != 1 or not re.fullmatch(r'[0-9]{1,3}', causes[0].get('value', ''))
            or not 0 <= int(causes[0]['value']) <= 255):
        return None
    cause, = causes
    observation = {'procedure': 'Registration Reject', 'code': cause['value'], 'fieldId': cause['id']}
    carrier = message.get('decoderOccurrence', {}).get('carrierId')
    sender = message.get('nodeParticipants', {}).get('source', {})
    if (carrier and message.get('ngap', {}).get('association') and message.get('direction') == 'downlink'
            and sender.get('role') == 'AMF' and sender.get('status') == 'observed'
            and (not reading.case or carrier in reading.case_messages)):
        observation['function'] = 'AMF'
    return observation


def preceding_security_command(reading, reject):
    """Find the latest observed command in the current registration's NGAP context."""
    scope = reject['ngap']
    ran_id, amf_id = scope.get('ranUeId'), scope.get('amfUeId')
    association = scope['association']['scope']
    if not ran_id or not amf_id:
        return None
    store, owner, asset = reading.store, reading.owner, reading.asset_id
    context = {'ranUeId': ran_id, 'sctpScope': association}
    endpoints = (reject['sourceKey'], reject['targetKey'])
    reject_frame = reject['packetLocations'][0]['frame']

    ids = store.list_message_ids(owner, asset, 'registration', 'NAS-5GS', context)
    boundary = None
    for row in reversed(tuple(store.observations(owner, asset, ids).values())):
        if row['packetLocations'][0]['frame'] >= reject_frame:
            continue
        label = row['messageName'].casefold()
        peers = (row['sourceKey'], row['targetKey'])
        ue_id = row['ngap'].get('amfUeId')
        if (label == 'registration request' and row.get('direction') == 'uplink'
                and peers == endpoints[::-1] and ue_id in (None, amf_id)):
            boundary = row
            break
        if label in ('registration accept', 'registration reject') and peers == endpoints and ue_id == amf_id:
            return None
    if boundary is None or (reading.case and boundary['id'] not in reading.case_messages):
        return None

    first_frame = boundary['packetLocations'][0]['frame']
    ids = store.list_message_ids(owner, asset, 'security mode command', 'NAS-5GS', {**context, 'amfUeId': amf_id})
    for row in reversed(tuple(store.observations(owner, asset, ids).values())):
        if row['messageName'].casefold() != 'security mode command' or row.get('direction') != 'downlink':
            continue
        if not first_frame < row['packetLocations'][0]['frame'] < reject_frame:
            continue
        if (row['sourceKey'], row['targetKey']) != endpoints:
            continue
        if reading.case and row['id'] not in reading.case_messages:
            continue
        fields = observation_fields(reading, row).get('nas-5gs.mm.message_type', ())
        if len(fields) == 1 and fields[0].get('value') in ('0x5d', '93'):
            field_id = fields[0]['id']
            return {'frame': row['packetLocations'][0]['frame'], 'fieldId': field_id,
                    'path': private_preview(reading.resource, **observation_focus(reading, row['id']), fieldId=field_id)}
    return None


def observation_focus(reading, message_id):
    if reading.case:
        return {'stepId': reading.case_messages[message_id][0]}
    return {'messageId': message_id}


def scoped_evidence(reading, message):
    evidence = message.get('sipDiagnostic')
    if evidence and reading.case and evidence.get('origin'):
        if evidence['origin']['messageId'] not in reading.case_messages:
            return None
    return evidence


def sip_status_field(reading, message, code):
    fields = observation_fields(reading, message).get('sip.Status-Code', ())
    if len(fields) == 1 and fields[0].get('value') == code:
        return fields[0]['id']
    return None


def sip_origin_reference(reading, origin, code):
    identity = origin['messageId']
    row = reading.store.observations(reading.owner, reading.asset_id, [identity]).get(identity)
    if (row and row['protocol'] == 'SIP' and row['sip'].get('status') == code
            and row['packetLocations'][0]['frame'] == origin['frame']
            and (field_id := sip_status_field(reading, row, code))):
        return {**origin, 'fieldId': field_id, 'path': private_preview(
            reading.resource, **observation_focus(reading, identity), fieldId=field_id)}
    return origin


def registration_matches(observed, evidence):
    # Registration matching requires a sealed capture, which can only exist
    # in a reviewed revision. Skip legacy releases and source-only Cases.
    releases = PublicCaseRelease.query.filter(
        PublicCaseRelease.revoked_at.is_(None),
        PublicCaseRelease.public_id.in_(db.select(PublicCaseRevision.public_case_id)),
    ).order_by(PublicCaseRelease.public_id)
    for release in releases:
        revision = latest_revision(release.public_id)
        value = read_revision(revision)
        if not value:
            continue
        for binding in value['captures']:
            review = reviewed_registration(binding['pcap_sha256'])
            if (not review or review['reason'] != evidence['reason'] or review['cause'] != observed['code']
                    or binding['capture_id'] != review['run']
                    or binding['report_sha256'] != review['inputs']['flow-review.json']):
                continue
            steps = value['content']['steps']
            recording = binding['public_capture_id']
            result = [step for step in steps if step.get('protocol') in ('NGAP', 'NAS-5GS')
                      and step.get('source') == 'AMF' and step.get('messageName', '').casefold() == 'registration reject'
                      and (step.get('capture') or {}).get('captureId') == recording
                      and step['capture'].get('pcapSha256') == binding['pcap_sha256']
                      and review['rejectFrame'] in step['capture']['frames']]
            if (len(result) != 1 or not any(node.get('value') == observed['code']
                    and (decoded_field_name(node) == 'nas-5gs.mm.5gmm_cause'
                         or node.get('description', '').startswith('Wireshark: nas-5gs.mm.5gmm_cause;'))
                    for _, node in field_nodes(result[0]['capture']['fields']))):
                continue
            if review['reason'] == 'nr-rat-restricted':
                frame = review['transaction']['responseFrames'][-1]
            else:
                frame = review['transaction']['responseFrames'][0]
            for step in steps:
                capture = step.get('capture') or {}
                if (capture.get('captureId') != recording or capture.get('pcapSha256') != binding['pcap_sha256']
                        or frame not in capture.get('frames', ()) or step.get('protocol') != 'HTTP/SBI'):
                    continue
                roots = capture.get('fields', ())
                if review['reason'] == 'nr-rat-restricted':
                    field = policy_field(roots, frame)
                    fields = [field] if field else []
                else:
                    fields = [node for _, node in field_nodes(roots)
                              if node['id'].startswith(f'frame-{frame}.')
                              and decoded_field_name(node) == 'http2.headers.status' and node.get('value') == '404']
                if len(fields) != 1:
                    continue
                if bound_capture_pcap(binding, value['content']) is None:
                    continue
                case = project_revision(release, revision, summary=True)
                if case is None:
                    continue
                field, = fields
                query = urlencode({'workspace': 'explore', 'view': 'preview', 'case': case['id'],
                                   'recording': recording, 'message': step['id'], 'field': field['id']})
                yield {'id': case['id'], 'title': case['title'], 'visibility': 'shared', 'frame': frame,
                       'fieldId': field['id'], 'path': '/?' + query, 'sharedConditions': {
                           'protocol': 'NAS-5GS', 'code': observed['code'], 'function': 'AMF',
                           'procedure': 'Registration Reject', 'reason': evidence['label']}}
                break


def public_matches(observed):
    for case in published_shared_cases():
        for step in case.get('content', {}).get('steps', []):
            if step.get('type') != 'message' or step.get('protocol') != observed[0]:
                continue
            capture = step.get('capture') or {}
            evidence = capture.get('sipDiagnostic')
            if (signature(evidence) != observed or not capture.get('pcapSha256')
                    or evidence.get('frame') not in capture.get('frames', [])):
                continue
            field_id = evidence.get('fieldId')
            fields = [node for _, node in field_nodes(capture.get('fields', [])) if node['id'] == field_id]
            if len(fields) != 1 or fields[0].get('value') != observed[1]:
                continue
            query = urlencode({'workspace': 'explore', 'view': 'preview', 'case': case['id'],
                               'recording': capture['captureId'], 'message': step['id'], 'field': field_id})
            yield {'id': case['id'], 'title': case['title'], 'visibility': 'shared', 'frame': evidence['frame'],
                   'fieldId': field_id, 'path': '/?' + query}
            break


def private_matches(reading, user, observed, focus):
    for case in TestCase.query.filter_by(user_id=user.id, is_public=False).order_by(TestCase.id):
        if not visible_case(case, user) or (reading.case and case.id == reading.case.id):
            continue
        try:
            content = json.loads(case.content)
        except (ValueError, TypeError):
            continue
        sequence = content.get('sequence', []) if isinstance(content, dict) else []
        assets = set()
        for step in sequence if isinstance(sequence, list) else ():
            if not isinstance(step, dict) or step.get('protocol') != 'SIP':
                continue
            capture = step.get('capture') or {}
            if isinstance(capture, dict) and isinstance(capture.get('assetId'), str):
                assets.add(capture['assetId'])
        for asset_id in sorted(assets):
            try:
                candidate = CaptureRead(reading.store, user, asset_id, case.id)
            except (FileNotFoundError, CaptureReadError, ValueError):
                continue
            messages = reading.store.observations(user.id, asset_id, list(candidate.case_messages))
            match = next((item for key, item in messages.items() if (asset_id, key) != (reading.asset_id, focus)
                          and signature(scoped_evidence(candidate, item)) == observed
                          and item['sipDiagnostic'].get('fieldId')), None)
            if not match:
                continue
            step_id = candidate.case_messages[match['id']][0]
            yield {'id': case.id, 'title': case.name, 'visibility': 'private',
                   'frame': match['packetLocations'][0]['frame'], 'fieldId': match['sipDiagnostic']['fieldId'],
                   'path': private_preview(candidate.resource, stepId=step_id, fieldId=match['sipDiagnostic']['fieldId'])}
            break


def find_similar_cases(reading, user, message_id, *, include_matches=True):
    if reading.case and message_id not in reading.case_messages:
        raise FileNotFoundError
    message = reading.store.observations(user.id, reading.asset_id, [message_id]).get(message_id)
    if not message:
        raise FileNotFoundError
    evidence = scoped_evidence(reading, message)
    observed = signature(evidence)
    focus = observation_focus(reading, message_id)
    source = {'frame': message['packetLocations'][0]['frame'], 'sender': message['source'],
              'path': private_preview(reading.resource, **focus), 'protocol': message['protocol'],
              'code': message.get('sip', {}).get('status')}
    if message['protocol'] == 'NAS-5GS' and (reject := registration_reject(reading, message)):
        source.update(reject, path=private_preview(reading.resource, **focus, fieldId=reject['fieldId']))
        evidence = registration_reason(reading, message, reject)
        if evidence is None:
            if reject.get('function') == 'AMF' and (command := preceding_security_command(reading, message)):
                source['precedingSecurityModeCommand'] = command
            return {'state': 'insufficient', 'observation': source, 'matches': []}
        identity = evidence.pop('messageId')
        source['reasonEvidence'] = {**evidence, 'path': private_preview(
            reading.resource, **observation_focus(reading, identity), fieldId=evidence['fieldId'])}
        matches = list(islice(registration_matches(reject, evidence), 10)) if include_matches else []
        return {'state': 'matched' if matches else 'no-matches', 'observation': source, 'matches': matches}
    if not observed or not evidence.get('fieldId'):
        code = source['code']
        if message['protocol'] == 'SIP' and code and (field_id := sip_status_field(reading, message, code)):
            source.update(fieldId=field_id, path=private_preview(reading.resource, **focus, fieldId=field_id))
        return {'state': 'insufficient', 'observation': source, 'matches': []}
    source.update(evidence)
    source['path'] = private_preview(reading.resource, **focus, fieldId=evidence['fieldId'])
    if origin := evidence.get('origin'):
        source['origin'] = sip_origin_reference(reading, origin, evidence['code'])
    if not include_matches:
        return {'state': 'no-matches', 'observation': source, 'matches': []}
    matches = []
    for candidates in (public_matches(observed), private_matches(reading, user, observed, message_id)):
        for candidate in candidates:
            matches.append({**candidate, 'sharedConditions': dict(zip(('protocol', 'code', 'function', 'side'), observed))})
            if len(matches) == 10:
                return {'state': 'matched', 'observation': source, 'matches': matches}
    return {'state': 'matched' if matches else 'no-matches', 'observation': source, 'matches': matches}

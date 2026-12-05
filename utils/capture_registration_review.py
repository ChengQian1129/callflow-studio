"""Read reviewed cause evidence through the owner's current capture projection."""
import hashlib
import json
from pathlib import Path
import re

from utils.capture_preview import field_nodes


CAPTURES = Path(__file__).resolve().parents[1] / 'lab-data' / 'captures'
REVIEWS = CAPTURES.parent / 'registration-diagnostic-reviews'
REASONS = {'nr-rat-restricted': 'NR access restricted',
           'suci-deconcealment-failure': 'SUCI deconcealment failed'}


def reviewed_registration(digest):
    if not re.fullmatch(r'[a-f0-9]{64}', digest):
        return None
    try:
        review = json.loads((REVIEWS / (digest + '.json')).read_bytes())
        run = review['run']
        if (review['version'] != 1 or review['pcapSha256'] != digest or review['reason'] not in REASONS
                or not re.fullmatch(r'[A-Za-z0-9_-]+', run)):
            return None
        expected_files = {'flow-review.json', 'execution.json'}
        if review['reason'] == 'nr-rat-restricted':
            expected_files.update(('http-transactions.json', 'open5gs-amfd.log', 'tcp-sockets.txt'))
        if set(review['inputs']) != expected_files:
            return None
        for name, expected in review['inputs'].items():
            if hashlib.sha256((CAPTURES / run / name).read_bytes()).hexdigest() != expected:
                return None
        return review
    except (OSError, KeyError, TypeError, ValueError):
        return None


def decoded_field_name(node):
    return node.get('description', '').split(';', 1)[0].removeprefix('Decoded field: ')


def policy_field(roots, frame):
    members = [node for _, node in field_nodes(roots)
               if node['id'].startswith(f'frame-{frame}.') and decoded_field_name(node) == 'json.member'
               and any(decoded_field_name(child) == 'json.path' and child.get('value') == '/ratRestrictions'
                       for child in node.get('children', []))]
    if len(members) != 1:
        return None
    values = [node for _, node in field_nodes(members) if decoded_field_name(node) == 'json.value.string']
    return values[0] if len(values) == 1 and values[0].get('value') == 'NR' else None


def unique_observation(reading, protocol, frames):
    store, owner, asset = reading.store, reading.owner, reading.asset_id
    ids = store.list_message_ids(owner, asset, str(frames[0]), protocol, {})
    if reading.case:
        ids = [identity for identity in ids if identity in reading.case_messages]
    rows = [row for row in store.observations(owner, asset, ids).values() if row['frames'] == frames]
    return rows[0] if len(rows) == 1 else None


def registration_reason(reading, message, reject):
    if reject.get('function') != 'AMF':
        return None
    review = reviewed_registration(reading.resource['pcapSha256'])
    scope = message['ngap']
    if (not review or message['frames'] != [review['rejectFrame']] or reject['code'] != review['cause']
            or (scope.get('ranUeId'), scope.get('amfUeId')) != (review['ranUeId'], review['amfUeId'])
            or [message['src'], message['src_port']] != review['rejectSource']
            or [message['dst'], message['dst_port']] != review['rejectTarget']):
        return None
    initial = unique_observation(reading, 'NAS-5GS', [review['requestFrame']])
    if (not initial or initial['messageName'].casefold() != 'registration request'
            or initial.get('direction') != 'uplink'
            or initial.get('ngap', {}).get('ranUeId') != review['ranUeId']
            or initial['ngap'].get('association') != scope['association']
            or [initial['src'], initial['src_port']] != review['rejectTarget']
            or [initial['dst'], initial['dst_port']] != review['rejectSource']):
        return None
    transaction = review['transaction']
    request = unique_observation(reading, 'HTTP2', transaction['requestFrames'])
    response = unique_observation(reading, 'HTTP2', transaction['responseFrames'])
    if (not request or not response
            or request.get('relayEvidence', {}).get('responseId') != response['id']
            or response.get('relayEvidence', {}).get('requestId') != request['id']
            or request['http'].get('method') != transaction['method']
            or response['http'].get('status') != transaction['status']):
        return None
    reason = review['reason']
    frame = transaction['responseFrames'][-1]
    roots = reading._field_roots(response['id'], response)
    if reason == 'nr-rat-restricted':
        if (request['http'].get('path') != transaction['path']
                or [request['src'], request['src_port']] != transaction['requestSocket']
                or [response['src'], response['src_port']] != transaction['responseSocket']):
            return None
        field = policy_field(roots, frame)
    else:
        if not re.fullmatch(r'/nausf-auth/v[0-9]+/ue-authentications/?', request['http'].get('path', '')):
            return None
        headers = [node for _, node in field_nodes(roots)
                   if decoded_field_name(node) == 'http2.headers.status' and node.get('value') == transaction['status']]
        if len(headers) != 1:
            return None
        field, = headers
        frame = transaction['responseFrames'][0]
    if field is None:
        return None
    return {'reason': reason, 'label': REASONS[reason], 'frame': frame,
            'messageId': response['id'], 'fieldId': field['id']}

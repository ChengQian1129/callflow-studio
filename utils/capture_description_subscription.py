"""Describe the observed four-resource SDM and repository subscription pairs."""

import re
from urllib.parse import urlsplit

from utils.capture_preview import field_nodes
from utils.capture_registration_review import decoded_field_name


PRODUCER = 'sdm-change-subscription/1'
_SERVICE = re.compile(r'(/nudm-sdm/v[0-9]+/imsi-[0-9]+)/sdm-subscriptions')
_REPOSITORY = re.compile(r'/nudr-dr/v[0-9]+/subscription-data/subs-to-notify')
_RESOURCES = {'am-data', 'smf-select-data', 'ue-context-in-smf-data', 'sms-data'}
_ARRAY_BOOKKEEPING = {'json.path_with_value', 'json.member_with_value'}


def _monitoring_evidence(reading, row, header):
    roots = reading._field_roots(row['id'], row)
    owned = [root for _, root in field_nodes(roots) if root['id'] in row['readingFieldIds']
             and decoded_field_name(root) == 'json']
    if len(owned) != 1:
        return None
    root, = owned
    paths = {}
    members = []
    for parent, node in field_nodes(owned):
        if node['id'] in paths:
            return None
        paths[node['id']] = [*paths.get(parent, ()), node['id']]
        if decoded_field_name(node) != 'json.member':
            continue
        member_paths = [child.get('value') for child in node.get('children', ())
                        if decoded_field_name(child) == 'json.path']
        if '/monitoredResourceUris' in member_paths:
            if member_paths != ['/monitoredResourceUris']:
                return None
            members.append(node)
    if len(members) != 1:
        return None
    arrays = [child for child in members[0]['children'] if decoded_field_name(child) == 'json.array']
    if len(arrays) != 1:
        return None
    array, = arrays
    entries = [child for child in array.get('children', ()) if decoded_field_name(child) not in _ARRAY_BOOKKEEPING]
    if len(entries) != len(_RESOURCES) or any(decoded_field_name(entry) != 'json.value.string'
                                            or not isinstance(entry.get('value'), str) or not entry['value']
                                            for entry in entries):
        return None
    frame = re.match(r'frame-([0-9]+)\.', root['id'])
    if not frame:
        return None
    number = int(frame[1])
    locations = [location for location in row['packetLocations'] if location['frame'] == number]
    if (number not in row['frames'] or number < header['fieldFrame'] or len(locations) != 1
            or _interface(locations[0]) != _interface(header['packetLocations'][0])):
        return None
    return tuple(entry['value'] for entry in entries), {
        **header, 'fieldFrame': number, 'frames': [number], 'packetLocations': locations,
        'fieldPath': paths[array['id']],
    }


def _interface(location):
    return location.get('sectionNumber'), location.get('interfaceId')


def subscription_candidates(reading, rows, exchanges, verified_paths):
    starts = {}
    for candidate in exchanges:
        request, response = candidate['witnesses']
        if rows[request['messageId']]['http']['method'] == 'POST' and rows[response['messageId']]['http']['status'] == '201':
            starts[request['messageId']] = candidate
    identities = list(rows)
    for index in range(len(identities) - 3):
        members = identities[index:index + 4]
        outer_start, inner_start, inner_finish, outer_finish = members
        outer, inner = starts.get(outer_start), starts.get(inner_start)
        if (not outer or not inner or outer['targetMessageId'] != outer_finish
                or inner['targetMessageId'] != inner_finish):
            continue
        service = _SERVICE.fullmatch(verified_paths.get(outer['id']) or '')
        if not service or not _REPOSITORY.fullmatch(verified_paths.get(inner['id']) or ''):
            continue
        positions = [rows[identity].get('capturePosition') for identity in members]
        if positions[0] is None or positions != list(range(positions[0], positions[0] + len(members))):
            continue
        headers = [outer['witnesses'][0], *inner['witnesses'], outer['witnesses'][1]]
        if len({_interface(witness['packetLocations'][0]) for witness in headers}) != 1:
            continue
        bodies = [_monitoring_evidence(reading, rows[header['messageId']], header) for header in headers]
        if any(body is None for body in bodies):
            continue
        resources, witnesses = zip(*bodies, strict=True)
        if any(items != resources[0] for items in resources[1:]):
            continue
        try:
            paths = {urlsplit(uri).path for uri in resources[0]}
        except ValueError:
            continue
        if paths != {f'{service[1]}/{resource}' for resource in _RESOURCES}:
            continue
        if any(left['fieldFrame'] >= right['fieldFrame'] for left, right in zip(witnesses, headers[1:])):
            continue
        yield {'id': f'sdm-change-subscription-{outer_start}-{outer_finish}', 'producer': PRODUCER,
               'status': 'supported_match', 'title': 'Subscription data changes',
               'text': ('The SDM subscription requests future change notifications for access and mobility data, SMF selection data, '
                        'UE context in SMF, and SMS data. The paired repository operation records a subscription for the same four '
                        'resources. Both creations are confirmed. A later change notification would be a separate exchange.'),
               'targetMessageId': outer_start, 'targetMessageIds': members, 'evidenceMessageIds': members,
               'witnesses': list(witnesses)}

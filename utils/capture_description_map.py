"""Observed MAP outcomes for imported captures."""

from collections import defaultdict
import re

from utils.capture_preview import field_nodes
from utils.capture_registration_review import decoded_field_name


MAP_MT_RESULT = 'MAP MT-ForwardSM completed'
MAP_MT_RESULT_PRODUCER = 'map-mt-forward-sm-result/1'
COMPONENT_FIELD = 'gsm_map.old.Component'
OPERATION_FIELD = 'gsm_old.localValue'
RESULT_FIELD = 'gsm_old.returnResultLast_element'
RETRY_PRODUCER = 'map-mt-forward-sm-retry/1'


def describe_map_mt_result(reading, row):
    identity = row['id']
    if reading.case and len(reading.case_messages[identity]) != 1:
        return None
    root_ids = row['readingFieldIds']
    if len(root_ids) != 1 or len(row['frames']) != 1:
        return None
    frame, = row['frames']
    locations = [location for location in row['packetLocations'] if location['frame'] == frame]
    roots = [node for _, node in field_nodes(reading._field_roots(identity, row))
             if node['id'] == root_ids[0] and decoded_field_name(node) == 'gsm_map']
    if len(roots) != 1 or len(locations) != 1:
        return None
    paths, markers = {}, {}
    for parent, node in field_nodes(roots):
        if node['id'] in paths:
            return None
        path = paths[node['id']] = [*paths.get(parent, ()), node['id']]
        name = decoded_field_name(node)
        if name in (COMPONENT_FIELD, RESULT_FIELD, OPERATION_FIELD):
            if name in markers or (name == OPERATION_FIELD and node.get('value') != '44'):
                return None
            markers[name] = path
    if set(markers) != {COMPONENT_FIELD, RESULT_FIELD, OPERATION_FIELD}:
        return None
    component, path, operation = (markers[name] for name in (COMPONENT_FIELD, RESULT_FIELD, OPERATION_FIELD))
    if path[:-1] != component or operation[:len(path)] != path:
        return None
    return {
        'id': f'map-mt-forward-sm-completed-{identity}', 'producer': MAP_MT_RESULT_PRODUCER,
        'status': 'supported_match', 'title': MAP_MT_RESULT,
        'text': 'The MAP response carries a final result for MT-ForwardSM. Handset delivery requires separate evidence.',
        'targetMessageId': identity, 'evidenceMessageIds': [identity], 'fieldPath': path,
        'witnesses': [{'messageId': identity, 'decoderOccurrence': row['decoderOccurrence'],
                       'frames': [frame], 'fieldFrame': frame, 'packetLocations': locations, 'fieldPath': path}],
    }


def _unique_node(roots, name):
    matches = [node for _, node in field_nodes(roots) if decoded_field_name(node) == name]
    return matches[0] if len(matches) == 1 else {}


def _raw(node):
    _, marker, value = node.get('description', '').rpartition('; raw hex=')
    return value.lower() if marker and re.fullmatch(r'(?:[a-fA-F0-9]{2})+', value) else ''


def _map_leg(reading, row):
    from utils.capture_descriptions import field_witness

    identity = row['id']
    if (row.get('transport') != 'SCTP' or len(row['frames']) != 1 or len(row['readingFieldIds']) != 1
            or reading.case and len(reading.case_messages[identity]) != 1):
        return None
    roots = reading._field_roots(identity, row, packet=True)
    map_root = _unique_node(roots, 'gsm_map')
    tcap = _unique_node(roots, 'tcap')
    if [map_root.get('id')] != row['readingFieldIds'] or not tcap:
        return None
    component = _unique_node([map_root], COMPONENT_FIELD)
    children = component.get('children', [])
    if len(children) != 1:
        return None
    decoded_component, = children
    kind = {'gsm_old.invoke_element': 'request', 'gsm_old.returnError_element': 'error', RESULT_FIELD: 'result'}.get(
        decoded_field_name(decoded_component))
    if not kind:
        return None
    begin = kind == 'request'
    dialogue = _unique_node([tcap], 'tcap.begin_element' if begin else 'tcap.end_element')
    tid = _raw(_unique_node([dialogue], 'tcap.otid' if begin else 'tcap.dtid'))
    context_names = {'tcap.application_context_name',
                     'tcap.aarq_application_context_name' if begin else 'tcap.aare_application_context_name'}
    contexts = [node.get('value', '') for _, node in field_nodes([dialogue])
                if decoded_field_name(node) in context_names]
    context = contexts[0] if len(contexts) == 1 else ''
    invoke = _unique_node([decoded_component], 'gsm_old.invokeID').get('value', '')
    point_codes = tuple(_unique_node(roots, 'm3ua.protocol_data_' + field).get('value', '')
                        for field in ('opc', 'dpc'))
    peers = (row['sourceKey'], row['targetKey'])
    component_bytes = _raw(component)
    tcap_components = _unique_node([dialogue], 'tcap.components')
    if (not tid or not re.fullmatch(r'[0-9]+(?:\.[0-9]+)+', context) or not component_bytes
            or not invoke.isdecimal() or not all(point_codes)
            or not all(row.get(key) for key in ('src', 'dst', 'src_port', 'dst_port'))
            or peers[0] == peers[1]
            or tcap_components.get('value') != '1' or not _raw(tcap_components).endswith(component_bytes)):
        return None
    value = _unique_node([decoded_component], OPERATION_FIELD).get('value')
    if (begin or kind == 'result') and value != '44':
        return None
    witness = field_witness(row, row['frames'][0], [map_root['id'], component['id'], decoded_component['id']])
    if not witness:
        return None
    location, = witness['packetLocations']
    if not begin:
        peers, point_codes = peers[::-1], point_codes[::-1]
    scope = (location.get('sectionNumber'), location.get('interfaceId'), peers, point_codes, context)
    # The complete invoke component includes the recipient, originating service
    # centre and SMS payload. Its bytes are used only for local comparison.
    return (scope, tid, invoke), (kind, component_bytes if begin else None, witness)


def map_retry_facts(reading, rows):
    """Return final results with a uniquely paired earlier failed identical invoke."""
    transactions = defaultdict(list)
    for row in rows.values():
        if row['protocol'] == 'MAP' and (leg := _map_leg(reading, row)):
            key, value = leg
            transactions[key].append(value)

    attempts = defaultdict(list)
    for (scope, _, _), legs in transactions.items():
        requests = [leg for leg in legs if leg[0] == 'request']
        if not requests:
            continue
        if len(legs) != 2 or len(requests) != 1:
            for _, payload, _ in requests:
                attempts[scope, payload].append(None)
            continue
        request, = requests
        outcome = next(leg for leg in legs if leg is not request)
        if request[2]['fieldFrame'] >= outcome[2]['fieldFrame']:
            attempts[scope, request[1]].append(None)
        else:
            attempts[scope, request[1]].append((request, outcome))

    for (_, payload), matches in attempts.items():
        if not payload or len(matches) != 2 or None in matches:
            continue
        (first, error), (retry, result) = sorted(matches, key=lambda pair: pair[0][2]['fieldFrame'])
        if (error[0] == 'error' and result[0] == 'result'
                and error[2]['fieldFrame'] < retry[2]['fieldFrame']):
            yield [leg[2] for leg in (first, error, retry, result)]

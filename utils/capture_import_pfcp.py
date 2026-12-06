"""Observed PFCP fields and role witnesses for private capture imports."""
import hashlib
from ipaddress import ip_address
import re

from lab_capture import fields


CP = 'PFCP CP function'
UP = 'PFCP UP function'
# TS 29.244 V17.9.0 clauses 7.5.2–7.5.9.
SESSION_PAIRS = {
    '50': ('51', CP, UP, 'PFCP Session Establishment exchange'),
    '52': ('53', CP, UP, 'PFCP Session Modification exchange'),
    '54': ('55', CP, UP, 'PFCP Session Deletion exchange'),
    '56': ('57', UP, CP, 'PFCP Session Report exchange'),
}
DIRECTIONAL_PAIRS = {
    **SESSION_PAIRS,
    # TS 29.244 V17.9.0 clauses 7.4.5 and 7.4.7.
    '12': ('13', UP, CP, 'PFCP Node Report exchange'),
    '16': ('17', CP, UP, 'PFCP Session Set Modification exchange'),
}
RESPONSE_TO_REQUEST = {response: request for request, (response, _, _, _) in DIRECTIONAL_PAIRS.items()}
NODE_ID_FIELDS = {'0': 'pfcp.node_id_ipv4', '1': 'pfcp.node_id_ipv6', '2': 'pfcp.node_id_fqdn'}
NODE_ID_MESSAGE_TYPES = {
    '5': ('association-node-id', True), '6': ('association-node-id', False),
    '9': ('release-node-id', True), '10': ('release-node-id', False),
    '50': ('session-node-id', True), '51': ('session-node-id', False),
}


def _unambiguous(proto, name):
    values = {node.get('show', '') for node in fields(proto, name)}
    return next(iter(values)) if len(values) == 1 else ''


def _whole_pdu_digest(proto, udp):
    if udp is None:
        return None
    payloads = fields(udp, 'udp.payload')
    if len(payloads) != 1:
        return None
    payload, = payloads
    try:
        datagram = bytes.fromhex(payload.get('value', ''))
        offset = int(proto.get('pos', '')) - int(payload.get('pos', ''))
        size = int(proto.get('size', ''))
    except ValueError:
        return None
    end = offset + size
    if offset < 0 or size < 8 or end > len(datagram) or str(len(datagram)) != payload.get('size'):
        return None
    wire = datagram[offset:end]
    follow_on = 0x04
    if (int.from_bytes(wire[2:4], 'big') + 4 != size
            or bool(wire[0] & follow_on) != (end < len(datagram))):
        return None
    # TS 29.244 V17.9.0 6.5 and 7.2.1A allow retransmission in a different bundle.
    return hashlib.sha256(bytes([wire[0] & ~follow_on]) + wire[1:]).digest()


def _top_level_ies(proto, ie_type):
    return [group for group in proto
            if group.find(f'field[@name="pfcp.ie_type"][@show="{ie_type}"]') is not None]


def _sender_node_id(group, message, node_ids):
    # TS 29.244 V17.9.0 7.4.4.1.1, 7.4.4.2, 7.4.4.5–6, 7.5.2.1, 7.5.3.1 and 8.2.38.
    id_types = group.findall('field[@name="pfcp.node_id_type"]')
    if len(id_types) != 1:
        return None
    id_type = id_types[0].get('show')
    field_name = NODE_ID_FIELDS.get(id_type)
    if field_name is None:
        return None
    values = [child for child in group if child.get('name') in NODE_ID_FIELDS.values()]
    if len(values) != 1 or values[0].get('name') != field_name:
        return None
    value_field, = values
    value = value_field.get('show', '').removesuffix('.').lower()
    if id_type == '2':
        labels = value.split('.')
        if not 1 <= len(value) <= 253 or not all(
                re.fullmatch(r'[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?', label) for label in labels):
            return None
        length = sum(len(label) + 1 for label in labels)
    else:
        try:
            address = ip_address(value)
        except ValueError:
            return None
        if address.version != (4 if id_type == '0' else 6):
            return None
        length = len(address.packed)
        value = str(address)
    if (value_field.get('size') != str(length) or group.get('size') != str(length + 5)
            or _unambiguous(group, 'pfcp.ie_len') != str(length + 1)):
        return None
    return {'value': value, 'fieldId': node_ids[value_field], 'messageId': message['id'],
            'frame': message['order'][0]}


def _session_correlation_seid(proto, request):
    # The response header addresses the CP F-SEID supplied in the request.
    # TS 29.244 V17.9.0 7.2.2.4.1, 7.5.2.1 and 8.2.37.
    container = proto
    if request:
        f_seids = _top_level_ies(proto, '57')
        if len(f_seids) != 1:
            return None
        container, = f_seids
        length = 9 + sum(size for ip_version, size in (('v4', 4), ('v6', 16))
                         if _unambiguous(container, 'pfcp.f_seid_flags.' + ip_version) == 'True')
        if (length == 9 or container.get('size') != str(length + 4)
                or _unambiguous(container, 'pfcp.ie_len') != str(length)):
            return None
    seids = container.findall('field[@name="pfcp.seid"]')
    if len(seids) == 1 and seids[0].get('size') == '8':
        value = seids[0].get('value', '').lower()
        if re.fullmatch(r'[0-9a-f]{16}', value) and value != '0' * 16:
            return value
    return None


def collect_pfcp(proto, message, pending, scope, association_witnesses, udp, *,
                 identity_sockets=None, identity_scope=None, node_ids=None):
    kind = _unambiguous(proto, 'pfcp.msg_type')
    identity_exchange = NODE_ID_MESSAGE_TYPES.get(kind)
    if identity_exchange and identity_sockets is not None:
        message['_pfcpIdentitySockets'] = dict(zip(('source', 'target'), identity_sockets))
    sequence = _unambiguous(proto, 'pfcp.seqno')
    if not (sequence.isascii() and sequence.isdecimal() and len(sequence) <= 8 and int(sequence) < 2**24):
        return
    observed = {'sequence': sequence}
    for key, field_name in (('seid', 'pfcp.seid'), ('cause', 'pfcp.cause'), ('fSeidIpv4', 'pfcp.f_seid.ipv4')):
        value = _unambiguous(proto, field_name)
        if value:
            observed[key] = value
    message['pfcp'] = observed
    if (message['transport'] != 'UDP' or _unambiguous(proto, 'pfcp.version') != '1'
            or not all(message[key] for key in ('src', 'src_port', 'dst', 'dst_port'))
            or message['sourceKey'] == message['targetKey']):
        return
    if kind in ('5', '6', '7', '8'):
        # TS 29.244 V17.9.0 7.4.4.1–7.4.4.4: Setup and Update advertise sender features.
        features = {ie.get('show') for group in proto for ie in group
                    if ie.get('name') == 'pfcp.ie_type' and ie.get('show') in ('43', '89')}
        if features == {'43'}:
            association_witnesses[message['id']] = (UP, None, 'PFCP UP Function Features IE')
        elif features == {'89'}:
            association_witnesses[message['id']] = (CP, None, 'PFCP CP Function Features IE')
    if identity_exchange and identity_sockets is not None and identity_scope is not None:
        # A Node ID speaks for its sender on this message. Only a matched,
        # accepted exchange may supply the other side's declaration.
        identity_method, request = identity_exchange
        id_groups = _top_level_ies(proto, '60')
        identity = _sender_node_id(id_groups[0], message, node_ids) if len(id_groups) == 1 else None
        if id_groups and identity is None:
            message['_pfcpInvalidNodeId'] = True
        if identity:
            message['_pfcpNodeIds'] = {'source': identity}
        if not request:
            causes = _top_level_ies(proto, '19')
            message['_pfcpIdentityAccepted'] = (
                len(causes) == 1 and causes[0].get('size') == '5'
                and _unambiguous(causes[0], 'pfcp.ie_len') == '1'
                and _unambiguous(causes[0], 'pfcp.cause') == '1'
            )
        if identity_method == 'session-node-id':
            message['_pfcpIdentitySession'] = _session_correlation_seid(proto, request)
        sockets = tuple(socket['label'] for socket in identity_sockets)
        peers = sockets if request else sockets[::-1]
        exchange = pending.setdefault((identity_scope, peers, identity_method, sequence), ([], []))
        exchange[0 if request else 1].append((message, _whole_pdu_digest(proto, udp)))
    request = kind in DIRECTIONAL_PAIRS
    method = kind if request else RESPONSE_TO_REQUEST.get(kind)
    if not method:
        return
    sender, receiver = message['sourceKey'], message['targetKey']
    peers = (sender, receiver) if request else (receiver, sender)
    exchange = pending.setdefault((scope, peers, method, sequence), ([], []))
    exchange[0 if request else 1].append((message, _whole_pdu_digest(proto, udp)))


def _one_message_or_retransmissions(observations):
    if len(observations) == 1:
        return True
    if not observations:
        return False
    first_digest = observations[0][1]
    return first_digest is not None and all(digest == first_digest for _, digest in observations)


def pfcp_role_witnesses(pending):
    witnesses = {}
    for (_, _, method, _), (requests, responses) in pending.items():
        # TS 29.244 requires retransmissions to preserve the original PFCP message.
        if not (_one_message_or_retransmissions(requests) and _one_message_or_retransmissions(responses)):
            continue
        response = min((message for message, _ in responses), key=lambda message: message['order'])
        if any(request['order'] >= response['order'] for request, _ in requests):
            continue
        if method in ('association-node-id', 'release-node-id', 'session-node-id'):
            if not response.get('_pfcpIdentityAccepted') or any(
                    message.get('_pfcpInvalidNodeId') for message, _ in requests + responses):
                continue
            if method == 'session-node-id':
                seid = response.get('_pfcpIdentitySession')
                if seid is None or seid != requests[0][0].get('_pfcpIdentitySession'):
                    continue
            _bind_node_ids(requests, responses)
            continue
        _, source_role, target_role, basis = DIRECTIONAL_PAIRS[method]
        for request, _ in requests:
            witnesses[request['id']] = (source_role, target_role, basis, response['order'][0])
    return witnesses


def _bind_node_ids(requests, responses):
    for own, peer in ((requests, responses), (responses, requests)):
        peer_id = peer[0][0].get('_pfcpNodeIds', {}).get('source')
        if peer_id is None:
            continue
        for message, _ in own:
            node_ids = message.setdefault('_pfcpNodeIds', {})
            if node_ids.get('source', {}).get('value') != peer_id['value']:
                node_ids['target'] = peer_id

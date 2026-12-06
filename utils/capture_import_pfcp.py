"""Observed PFCP fields and role witnesses for private capture imports."""
import hashlib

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


def collect_pfcp(proto, message, pending, scope, association_witnesses, udp):
    kind = _unambiguous(proto, 'pfcp.msg_type')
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
        _, source_role, target_role, basis = DIRECTIONAL_PAIRS[method]
        for request, _ in requests:
            witnesses[request['id']] = (source_role, target_role, basis, response['order'][0])
    return witnesses

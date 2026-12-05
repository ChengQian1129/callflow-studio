"""Observed PFCP fields and role witnesses for private capture imports."""
from lab_capture import fields


CP = 'PFCP CP function'
UP = 'PFCP UP function'
# The request directions follow 3GPP TS 29.244 V17.9.0 clauses 7.5.2-7.5.9.
SESSION_PAIRS = {
    '50': ('51', CP, UP, 'PFCP Session Establishment exchange'),
    '52': ('53', CP, UP, 'PFCP Session Modification exchange'),
    '54': ('55', CP, UP, 'PFCP Session Deletion exchange'),
    '56': ('57', UP, CP, 'PFCP Session Report exchange'),
}
RESPONSE_TO_REQUEST = {response: request for request, (response, _, _, _) in SESSION_PAIRS.items()}


def _unambiguous(proto, name):
    values = {node.get('show', '') for node in fields(proto, name)}
    return next(iter(values)) if len(values) == 1 else ''


def collect_pfcp(proto, message, pending, scope):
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
    request = kind in SESSION_PAIRS
    method = kind if request else RESPONSE_TO_REQUEST.get(kind)
    if not method:
        return
    sender, receiver = message['sourceKey'], message['targetKey']
    peers = (sender, receiver) if request else (receiver, sender)
    exchange = pending.setdefault((scope, peers, method, sequence), ([], []))
    exchange[0 if request else 1].append(message)


def pfcp_role_witnesses(pending):
    witnesses = {}
    for (_, _, method, _), (requests, responses) in pending.items():
        if len(requests) != 1 or len(responses) != 1:
            continue
        request, = requests
        response, = responses
        if request['order'] >= response['order']:
            continue
        _, source_role, target_role, basis = SESSION_PAIRS[method]
        witnesses[request['id']] = (source_role, target_role, basis, response['order'][0])
    return witnesses

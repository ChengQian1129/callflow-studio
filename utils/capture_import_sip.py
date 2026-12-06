"""SIP transaction observations extracted from one decoded capture."""
from ipaddress import ip_address
from collections import defaultdict
import re

from lab_capture import field, fields


def sip_message_sockets(proto, layers, transport, node_ids):
    statuses = [node.get('show', '') for node in fields(proto, 'sip.Status-Code')]
    methods = [node.get('show', '') for node in fields(proto, 'sip.Method')]
    is_request = len(methods) == 1 and bool(methods[0]) and not statuses
    if not is_request and (methods or len(statuses) != 1 or not re.fullmatch(r'[1-6][0-9]{2}', statuses[0])):
        return None
    networks = [layer for layer in layers if layer.get('name') in ('ip', 'ipv6')]
    transports = [layer for layer in layers if layer.get('name') in ('tcp', 'udp', 'sctp')]
    if len(networks) != 1 or len(transports) != 1 or transports[0] is not transport:
        return None
    network, = networks
    protocol = transport.get('name')
    if protocol not in ('tcp', 'udp', 'sctp') or layers.index(network) >= layers.index(transport):
        return None
    sockets = []
    for side in ('src', 'dst'):
        addresses = fields(network, f'{network.get("name")}.{side}')
        ports = fields(transport, f'{protocol}.{side}port')
        if len(addresses) != 1 or len(ports) != 1:
            return None
        address_field, = addresses
        port_field, = ports
        try:
            address = ip_address(address_field.get('show', ''))
        except ValueError:
            return None
        port = port_field.get('show', '')
        if address.is_unspecified or address.is_multicast or not re.fullmatch(r'[0-9]{1,5}', port) or not 1 <= int(port) <= 65535:
            return None
        host = f'[{address}]' if address.version == 6 else str(address)
        sockets.append({'label': f'{host}:{port}', 'transport': protocol.upper(),
                        'fieldIds': [node_ids[address_field], node_ids[port_field]]})
    return (None if is_request else statuses[0]), sockets


def via_hops(proto):
    hops = []
    for header in fields(proto, 'sip.Via'):
        hop = None
        for child in header:
            name = child.get('name')
            if name == 'sip.Via.transport':
                if hop is not None:
                    hops.append(hop)
                hop = {'sip.Via.transport': child.get('show', '').upper()}
            elif name in ('sip.Via.sent-by.address', 'sip.Via.sent-by.port', 'sip.Via.branch'):
                if hop is None:
                    hop = {}
                if name in hop:
                    return []
                hop[name] = child.get('show', '')
        if hop is not None:
            hops.append(hop)
    return [(hop.get('sip.Via.branch', ''), hop.get('sip.Via.sent-by.address', '').lower(),
             hop.get('sip.Via.sent-by.port', ''), hop.get('sip.Via.transport', '')) for hop in hops]


def collect_sip(proto, message, groups, scope):
    method = field(proto, 'sip.CSeq.method')
    cseq = field(proto, 'sip.CSeq.seq')
    request_method = field(proto, 'sip.Method')
    status = field(proto, 'sip.Status-Code')
    if not method or not cseq:
        return
    message['sip'] = {'method': method, 'cseq': cseq}
    call_ids = {node.get('show', '') for node in fields(proto, 'sip.Call-ID')}
    call_id = next(iter(call_ids)) if len(call_ids) == 1 else ''
    if call_id and len(call_id) <= 512:
        message['sip']['callId'] = call_id
    if status:
        if not re.fullmatch(r'[1-6][0-9]{2}', status):
            return
        message['sip']['status'] = status
    elif request_method != method:
        return
    vias = via_hops(proto)
    if not vias:
        return
    branch, host, port, via_transport = vias[0]
    from_tag = field(proto, 'sip.from.tag')
    to_tag = field(proto, 'sip.to.tag')
    if (not branch.startswith('z9hG4bK') or not (host and call_id and from_tag)
            or not cseq.isascii() or not cseq.isdecimal() or len(cseq) > 10):
        return
    caller, callee = field(proto, 'sip.from.addr'), field(proto, 'sip.to.addr')
    # A response echoes the request's Via values (RFC 3261 §8.2.6.2).
    # Use the advertised transport as capture evidence alongside sent-by.
    key = (scope, branch, host, (port, via_transport), call_id, cseq, method, from_tag)
    uri = field(proto, 'sip.r-uri')
    if caller and callee:
        message['_sipSession'] = {
            'key': key, 'from': (from_tag, caller), 'to': (to_tag, callee), 'uri': uri,
            'vias': tuple(vias),
            'credentials': bool(fields(proto, 'sip.Authorization') or fields(proto, 'sip.Proxy-Authorization')),
            'statusField': next(iter(fields(proto, 'sip.Status-Code')), None),
        }
    if method == 'ACK':
        return
    # The response may come through a local shim. Request-side peer identity
    # still distinguishes conflicting observations of a reused transaction key.
    signature = (uri, to_tag, message['sourceKey'], message['targetKey'], tuple(vias))
    groups.setdefault(key, []).append((message, to_tag, signature))
    if ((method == 'INVITE' or (not status and method != 'CANCEL')) and caller and callee
            and all(hop_branch.startswith('z9hG4bK') and hop_host for hop_branch, hop_host, _, _ in vias)):
        message['_sipPath'] = {
            'dialog': (scope, call_id, from_tag, cseq, method,
                       to_tag if method != 'INVITE' else '', caller, callee),
            'vias': tuple(vias), 'caller': caller, 'callee': callee,
        }


def scope_sip_vlans(messages, groups):
    observed = defaultdict(set)
    tagged_messages = []
    for message in messages:
        if not (call_id := message.get('sip', {}).get('callId')):
            continue
        location = message['packetLocations'][0]
        call = (location.get('sectionNumber'), location['interfaceId'], call_id)
        tags = message.pop('_udpTcpPathVlans', ())
        if tags and all(isinstance(tag, int) for tag in tags):
            observed[call].add(tags)
        tagged_messages.append((message, call, tags))

    # Separate calls with affirmative evidence of distinct tagged domains.
    # A sole tag and untagged copies can be two views of one SIP exchange.
    contested_calls = {call for call, tags in observed.items() if len(tags) > 1}
    scopes = {}
    for message, call, tags in tagged_messages:
        ambiguous = tags and tags[0] == 'unresolved'
        if call not in contested_calls and not ambiguous:
            continue
        scopes[message['id']] = scope = (*call[:2], tags)
        message['_udpTcpPathVlans'] = tags
        for field_name, key in (('_sipSession', 'key'), ('_sipPath', 'dialog')):
            if evidence := message.get(field_name):
                evidence[key] = (scope, *evidence[key][1:])
    if not scopes:
        return groups
    scoped_groups = {}
    for key, entries in groups.items():
        for entry in entries:
            scope = scopes.get(entry[0]['id'], key[0])
            scoped_groups.setdefault((scope, *key[1:]), []).append(entry)
    return scoped_groups


def link_sip_transactions(groups):
    for observations in groups.values():
        requests = [(message, tag, signature) for message, tag, signature in observations
                    if 'status' not in message['sip']]
        if not requests or len({signature for _, _, signature in requests}) != 1:
            continue
        request, to_tag, request_signature = requests[0]
        request_vias = request_signature[-1]
        responses = [message for message, tag, signature in observations if 'status' in message['sip']
                     and signature[-1] == request_vias and message['order'] > request['order']
                     and (not to_tag or tag == to_tag)]
        statuses = sorted({message['sip']['status'] for message in responses
                           if int(message['sip']['status']) >= 200})
        members = [*(item[0] for item in requests), *responses]
        for message in members:
            message['sip'].update(transactionId=request['id'], finalStatuses=statuses, transactionSize=len(members))
        for repeated, _, _ in requests[1:]:
            repeated['sip']['retransmissionOf'] = request['id']
        if not statuses:
            for message, _, _ in requests:
                message['warnings'].append('No final SIP response was matched in this capture.')


def matching_rewritten_response(received, sent, responses):
    def witnesses(request):
        data = request['_sipSession']
        for response in responses.get(request['id'], ()):
            observed = response['_sipSession']
            if (observed['vias'] == data['vias'] and observed['from'] == data['from']
                    and observed['to'][0] and observed['to'][1] == data['to'][1]
                    and (response['sourceKey'], response['targetKey']) == (request['targetKey'], request['sourceKey'])):
                yield (observed['to'][0], response['sip']['status']), response['order']

    downstream = {}
    for key, order in witnesses(sent):
        downstream.setdefault(key, order)
    return any(key in downstream and downstream[key] < order for key, order in witnesses(received))


def label_sip_participants(messages):
    def frame(message):
        return message['packetLocations'][0]['frame']

    def witness(message, side):
        participant = message['nodeParticipants'][side]
        return {'id': participant['id'], 'label': participant['label'], 'frame': frame(message),
                'messageId': message['id']}

    requests, rewritten_candidates, responses, members = {}, {}, {}, []
    for message in messages:
        path = message.pop('_sipPath', None)
        observed = message.pop('_sipMessageSockets', None)
        sip = message.get('sip', {})
        status = observed[0] if observed else sip.get('status')
        if status:
            message['sipParticipants'] = {
                'responseSender': {**witness(message, 'source'), 'status': status},
            }
            if observed:
                source, target = observed[1]
                message['sipParticipants']['responseSender']['socket'] = source
                message['sipParticipants']['responseReceiver'] = {**witness(message, 'target'), 'socket': target}
        elif observed:
            source, target = observed[1]
            message['sipParticipants'] = {'requestHop': {'source': source, 'target': target}}
        transaction = sip.get('transactionId')
        if transaction and sip.get('method') == 'INVITE' and message.get('_sipSession'):
            if int(sip.get('status', '0')) >= 200:
                responses.setdefault(transaction, []).append(message)
        if path and transaction:
            members.append((message, path))
            if transaction == message['id']:
                requests.setdefault((path['dialog'], path['vias']), []).append(message)
                if sip['method'] == 'INVITE':
                    rewritten_candidates.setdefault((path['dialog'][:-1], path['vias']), []).append(message)

    links = {}
    for message, path in members:
        if message['id'] != message['sip']['transactionId'] or len(path['vias']) < 2:
            continue
        # RFC 3261 section 16.6 adds one Via ahead of the existing values.
        # The remaining hops must retain their advertised transports.
        parent = requests.get((path['dialog'], path['vias'][1:]), ())
        if not parent and message['sip']['method'] == 'INVITE' and not message['_sipSession']['to'][0]:
            candidates = rewritten_candidates.get((path['dialog'][:-1], path['vias'][1:]), ())
            if len(candidates) == 1:
                received = candidates[0]
                if (not received['_sipSession']['to'][0] and received['order'] < message['order']
                        and received['targetKey'] == message['sourceKey']
                        and received['transport'] == message['transport']
                        and matching_rewritten_response(received, message, responses)):
                    parent = candidates
        if len(parent) == 1:
            received = parent[0]
            same_node = received['nodeParticipants']['target']['id'] == message['nodeParticipants']['source']['id']
            same_socket = (received['targetKey'] == message['sourceKey']
                           and received['transport'] == message['transport'])
            if received['order'] < message['order'] and (same_socket or same_node):
                links[message['id']] = {'received': witness(received, 'target'), 'sent': witness(message, 'source')}

    for message, path in members:
        sip = message['sip']
        if sip['method'] == 'INVITE':
            participants = message.setdefault('sipParticipants', {})
            participants.update(caller=path['caller'], callee=path['callee'])
            if sip['transactionId'] in links:
                participants['forwarder'] = links[sip['transactionId']]
        elif message['id'] in links:
            message.setdefault('sipParticipants', {})['forwarder'] = links[message['id']]

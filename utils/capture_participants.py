"""Capture-local endpoint identity, declarations and wire observations."""
from collections import defaultdict
import hashlib
from ipaddress import ip_address
import json
import re

from lab_capture import fields


CONFIG_LIMIT = 64 * 1024
NODE_ROLES = {
    'AMF', 'gNB', 'ng-eNB', 'NG-RAN', 'UE', 'SMF', 'UPF', 'NRF', 'NSSF',
    'AUSF', 'UDM', 'UDR', 'PCF', 'BSF', 'SCP', 'SEPP', 'AF', 'SC', 'SMSF',
    'P-CSCF', 'I-CSCF', 'S-CSCF', 'IMS-AS', 'SBC', 'MGCF', 'MGW',
    'MME', 'eNB', 'SGW-C', 'SGW-U', 'PGW-C', 'PGW-U', 'PCRF', 'HSS',
}
SCOPE_KEYS = {'protocol', 'transport', 'port', 'peerAddress', 'peerPort',
              'sectionNumber', 'interfaceId', 'connection'}
RLS_ROLES = {'uplink': ('UE', 'gNB'), 'downlink': ('gNB', 'UE')}


def _address(value):
    if not isinstance(value, str) or '%' in value:
        raise ValueError('Node mapping requires an IPv4 or IPv6 address.')
    try:
        parsed = ip_address(value)
    except ValueError:
        raise ValueError('Node mapping requires an IPv4 or IPv6 address.') from None
    if parsed.is_unspecified or parsed.is_multicast:
        raise ValueError('Node mapping requires a specific unicast address.')
    return str(parsed)


def _label(value):
    if (not isinstance(value, str) or not 1 <= len(value) <= 72
            or value != value.strip() or not value.isprintable()
            or value.lower().startswith('unknown')):
        raise ValueError('Node labels must be printable, 1-72 characters, and distinct from Unknown.')
    try:
        ip_address(value)
    except ValueError:
        return value
    raise ValueError('Use a node name as the label.')


def _endpoint_rule(entry):
    if not isinstance(entry, dict) or not entry.keys() <= SCOPE_KEYS | {'address'}:
        raise ValueError('Invalid endpoint fields in the topology JSON.')
    result = {'address': _address(entry.get('address'))}
    for key in SCOPE_KEYS.intersection(entry):
        value = entry[key]
        if key == 'peerAddress':
            result[key] = _address(value)
        elif key in ('port', 'peerPort'):
            if type(value) is not int or not 1 <= value <= 65535:
                raise ValueError('Topology ports must be integers from 1 to 65535.')
            result[key] = str(value)
        elif key == 'transport':
            if value not in ('TCP', 'UDP', 'SCTP'):
                raise ValueError('Topology transport must be TCP, UDP or SCTP.')
            result[key] = value
        elif not isinstance(value, str) or not re.fullmatch(r'[A-Za-z0-9/_:-]{1,48}', value):
            raise ValueError('Invalid topology selector.')
        else:
            result[key] = value
    return result


def _json_object(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError('Repeated key in topology JSON.')
    return result


def _topology(text):
    try:
        data = json.loads(text, object_pairs_hook=_json_object)
    except (json.JSONDecodeError, RecursionError):
        raise ValueError('Invalid topology JSON.') from None
    if (not isinstance(data, dict) or data.get('version') != 1
            or not data.keys() <= {'version', 'nodes', 'pcapSha256', 'sipErrorOrigins'}
            or not isinstance(data.get('nodes'), list)):
        raise ValueError('Topology JSON requires version 1 and a nodes array.')
    pcap = data.get('pcapSha256')
    if pcap is not None and (not isinstance(pcap, str) or not re.fullmatch(r'[a-f0-9]{64}', pcap)):
        raise ValueError('Invalid topology capture SHA-256.')
    declarations, ids = [], set()
    for node in data['nodes']:
        if not isinstance(node, dict) or not node.keys() <= {'id', 'name', 'role', 'endpoints'}:
            raise ValueError('Invalid node fields in the topology JSON.')
        identity, role, endpoints = node.get('id'), node.get('role'), node.get('endpoints')
        if (not isinstance(identity, str) or not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.-]{0,63}', identity)
                or identity in ids or not isinstance(endpoints, list) or not endpoints):
            raise ValueError('Topology nodes require unique IDs and at least one endpoint.')
        if role is not None and (not isinstance(role, str) or role not in NODE_ROLES):
            raise ValueError('Invalid network-function role in the topology JSON.')
        ids.add(identity)
        name = _label(node.get('name'))
        declarations.extend({'id': identity, 'label': name, 'role': role, **_endpoint_rule(entry)}
                            for entry in endpoints)
    origins = data.get('sipErrorOrigins', [])
    if not isinstance(origins, list) or len(origins) > 128:
        raise ValueError('Invalid SIP error origin evidence.')
    response_frames = set()
    for origin in origins:
        if (not isinstance(origin, dict) or set(origin) != {
                'requestFrame', 'responseFrame', 'nodeId', 'side', 'evidenceSha256'}
                or not pcap
                or type(origin['requestFrame']) is not int or type(origin['responseFrame']) is not int
                or not 1 <= origin['requestFrame'] < origin['responseFrame'] <= 250_000
                or not isinstance(origin['nodeId'], str) or origin['nodeId'] not in ids
                or origin['side'] not in ('calling', 'called')
                or not isinstance(origin['evidenceSha256'], str)
                or not re.fullmatch(r'[a-f0-9]{64}', origin['evidenceSha256'])
                or origin['responseFrame'] in response_frames):
            raise ValueError('Invalid or conflicting SIP error origin evidence.')
        response_frames.add(origin['responseFrame'])
    return declarations, pcap, origins


def _hosts(text):
    declarations = []
    for number, line in enumerate(text.splitlines(), 1):
        line = line.partition('#')[0].strip()
        if not line:
            continue
        try:
            endpoint, name = line.split(maxsplit=1)
            try:
                selector = {'address': _address(endpoint)}
            except ValueError:
                scoped = re.fullmatch(r'(?:\[([^\]]+)\]|([^:]+)):([0-9]{1,5})', endpoint)
                if not scoped:
                    raise
                ipv6, ipv4, port = scoped.groups()
                address = _address(ipv6 or ipv4)
                if (':' in address) != bool(ipv6):
                    raise ValueError('Use IP:port or [IPv6]:port for a scoped hosts entry.')
                selector = _endpoint_rule({'address': address, 'port': int(port)})
            declarations.append({'id': str(number), 'label': _label(name), 'role': None, **selector})
        except ValueError as error:
            raise ValueError(f'Invalid hosts entry on line {number}. {error}') from None
    return declarations, None, []


def parse_node_config(source):
    if source is None:
        return None
    if not isinstance(source, dict) or source.keys() != {'filename', 'text'}:
        raise ValueError('Select a topology JSON or hosts file.')
    filename, text = source['filename'], source['text']
    if (not isinstance(filename, str) or not filename or len(filename) > 180
            or '/' in filename or '\\' in filename or not filename.isprintable()
            or not isinstance(text, str) or not text):
        raise ValueError('Select a topology JSON or hosts file.')
    try:
        raw = text.encode('utf-8')
    except UnicodeError:
        raise ValueError('Node mapping must use UTF-8 text.') from None
    if len(raw) > CONFIG_LIMIT:
        raise ValueError('Node mapping exceeds 64 KiB.')
    text = text.removeprefix('\ufeff')
    kind = 'topology' if filename.lower().endswith('.json') else 'hosts'
    declarations, pcap, origins = (_topology if kind == 'topology' else _hosts)(text)
    if not 1 <= len(declarations) <= 512:
        raise ValueError('Node mapping requires 1-512 endpoint declarations.')
    return {'filename': filename, 'kind': kind, 'sha256': hashlib.sha256(raw).hexdigest(),
            'pcapSha256': pcap, 'declarations': declarations,
            **({'sipErrorOrigins': origins} if origins else {})}


def ngap_roles(proto):
    # TS 38.413 clauses 8.6.1-8.6.3 and 8.7.1 define the directed procedures.
    if fields(proto, 'ngap.NGSetupRequest_element'):
        ran = 'gNB' if fields(proto, 'ngap.globalGNB_ID_element') else 'NG-RAN'
        if fields(proto, 'ngap.globalNgENB_ID_element'):
            ran = 'ng-eNB'
        return ran, 'AMF', 'NG Setup request'
    if fields(proto, 'ngap.NGSetupResponse_element') or fields(proto, 'ngap.NGSetupFailure_element'):
        return 'AMF', 'NG-RAN', 'NG Setup outcome'
    if fields(proto, 'ngap.InitialUEMessage_element') or fields(proto, 'ngap.UplinkNASTransport_element'):
        return 'NG-RAN', 'AMF', 'Uplink NGAP NAS transport'
    if fields(proto, 'ngap.DownlinkNASTransport_element'):
        return 'AMF', 'NG-RAN', 'Downlink NGAP NAS transport'
    return None


def _selectors(message, direction, carrier):
    local, peer = ('src', 'dst') if direction == 'source' else ('dst', 'src')
    transport = message['transport']
    location = message['packetLocations'][0]
    connection = ''
    if transport == 'TCP' and message['tcp_stream']:
        connection = 'tcp:' + message['tcp_stream']
    elif transport == 'SCTP' and carrier and carrier.get('association'):
        connection = 'sctp:' + carrier['association']['index']
    try:
        address, remote = _address(message[local]), _address(message[peer])
    except ValueError:
        return None
    local_port, peer_port = message[local + '_port'], message[peer + '_port']
    if (address, local_port) == (remote, peer_port):
        return None
    return {'address': address, 'peerAddress': remote, 'port': local_port,
            'peerPort': peer_port, 'transport': transport,
            'protocol': 'NGAP' if carrier is not None else message['protocol'],
            'sectionNumber': location.get('sectionNumber') or '0',
            'interfaceId': location.get('interfaceId') or '0', 'connection': connection}


def _endpoint_key(message, side, selectors, map_witnesses):
    if selectors is None:
        return (side, message['packetLocations'][0]['frame'])
    key = tuple(selectors.values())
    if message['id'] in map_witnesses:
        return ('reviewed-map', *key)
    return key


def _specific_roles(roles):
    roles = set(roles)
    for generic, family in (
        ('NG-RAN', {'gNB', 'ng-eNB'}),
        ('PFCP CP function', {'SMF', 'SGW-C', 'PGW-C'}),
        ('PFCP UP function', {'UPF', 'SGW-U', 'PGW-U'}),
    ):
        if roles.intersection(family):
            roles.discard(generic)
    return roles


def _radio_participants(message, radio, context_ids):
    scope = radio.get('scope')
    reason = radio.get('unresolved')
    if scope and len(context_ids[scope]) > 1:
        reason = 'Conflicting UEIds in the NR radio context'
    direction = radio.get('direction')
    if not reason:
        message['direction'] = direction
    roles = ('UE', 'gNB') if direction == 'uplink' else ('gNB', 'UE')
    for side, role in zip(('source', 'target'), roles):
        key = ('nr-radio-observation', message['id'], side)
        if reason:
            yield side, key, (key, None, {'status': 'unresolved', 'reason': reason})
        else:
            yield side, key, ((*scope, role), role, {'status': 'observed', 'role': role,
                'evidence': {'basis': 'NR radio direction (' + radio['directionField'] + ')',
                             'messageId': message['id'], 'frame': message['packetLocations'][0]['frame']}})


def resolve_participants(messages, ngap_witnesses, node_config, *, pfcp_witnesses=None, map_witnesses=None):
    map_witnesses = map_witnesses or {}
    by_id = {message['id']: message for message in messages}
    declarations = defaultdict(list)
    for rule in (node_config or {}).get('declarations', ()):
        declarations[rule['address']].append(rule)
    radio_context_ids = defaultdict(set)
    for message in messages:
        radio = message.get('nrRadio')
        if radio and radio.get('scope') and radio.get('ueId') is not None:
            radio_context_ids[radio['scope']].add(radio['ueId'])
    votes = defaultdict(dict)
    for message in messages:
        ngap = message.get('ngap')
        roles = ngap_witnesses.get(message['id']) if ngap and ngap.get('association') else None
        roles = roles or (pfcp_witnesses or {}).get(message['id']) or map_witnesses.get(message['id'])
        rls_direction = message.get('rlsRadio', {}).get('direction')
        if rls_direction in RLS_ROLES:
            roles = (*RLS_ROLES[rls_direction], 'UERANSIM RLS channel and UDP endpoints')
        if roles is None:
            continue
        for side, role in zip(('source', 'target'), roles[:2]):
            selectors = _selectors(message, side, ngap)
            if selectors:
                votes[_endpoint_key(message, side, selectors, map_witnesses)].setdefault(role, {
                    'basis': roles[2], 'messageId': message['id'],
                    'frame': message['packetLocations'][0]['frame'],
                    **({'peerFrame': roles[3]} if len(roles) > 3 else {}),
                })

    cache = {}
    bindings = []
    instance_roles = defaultdict(set)
    for message in messages:
        carrier = message.get('ngap') if message['protocol'] == 'NGAP' else None
        carrier_id = message['decoderOccurrence'].get('carrierId')
        if observed := message.pop('analysisParticipants', None):
            namespace, sides = observed
            location = message['packetLocations'][0]
            scope = (location.get('sectionNumber', ''), location['interfaceId'], namespace)
            keys = {}
            for side, (identity, label, witness, field_id) in zip(('source', 'target'), sides):
                key = ('analysis-observation', message['id'], side)
                keys[side] = key
                cache[key] = ((*scope, identity), label, {'status': 'observed', 'evidence': {
                    'basis': witness, 'messageId': message['id'], 'frame': location['frame'], 'fieldId': field_id,
                }})
            bindings.append((message, keys, None))
            continue
        radio = message.get('nrRadio')
        radio_carrier = message
        if message['protocol'] == 'NAS-5GS' and carrier_id in by_id:
            radio_carrier = by_id[carrier_id]
            carrier = radio_carrier.get('ngap')
            radio = radio_carrier.get('nrRadio')
        keys = {}
        if radio:
            for side, key, binding in _radio_participants(message, radio, radio_context_ids):
                keys[side] = key
                cache[key] = binding
            bindings.append((message, keys, None))
            continue
        rls = radio_carrier.get('rlsRadio')
        radio_witness = None
        if rls and 'direction' in rls:
            message['direction'] = rls['direction']
            radio_witness = {'basis': 'UERANSIM RLS ' + rls['direction'] + ' channel and UDP endpoints',
                             'messageId': radio_carrier['id'], 'frame': radio_carrier['packetLocations'][0]['frame']}
        for side in ('source', 'target'):
            if rls and 'unresolved' in rls:
                key = ('rls-observation', message['id'], side)
                keys[side] = key
                cache[key] = (key, None, {'status': 'unresolved', 'reason': rls['unresolved']})
                continue
            selectors = _selectors(radio_carrier if rls else message, side, carrier)
            key = _endpoint_key(message, side, selectors, map_witnesses)
            keys[side] = key
            if key not in cache:
                wire = votes.get(key, {})
                roles = _specific_roles(wire)
                role = next(iter(roles)) if len(roles) == 1 else None
                evidence = wire.get(role)
                matching_rules = [rule for rule in declarations.get(selectors['address'], ()) if all(
                    selectors.get(field) == value for field, value in rule.items() if field in SCOPE_KEYS)
                ] if selectors else []
                if node_config and node_config['kind'] == 'hosts':
                    matching_rules = [rule for rule in matching_rules if 'port' in rule] or matching_rules
                matches = {(rule['id'], rule['label'], rule['role']) for rule in matching_rules}
                declared = next(iter(matches)) if len(matches) == 1 else None
                declared_role = declared[2] if declared else None
                combined_roles = _specific_roles(roles | ({declared_role} if declared_role else set()))
                conflict = len(matches) > 1 or len(combined_roles) > 1
                if conflict:
                    cache[key] = (key, None, {'status': 'unresolved', 'reason': 'Conflicting node evidence'})
                elif declared:
                    identity, name, _ = declared
                    # A hosts name is an endpoint alias. Only topology IDs can join sockets.
                    scoped = any({'transport', 'port'} <= rule.keys() or 'connection' in rule
                                 for rule in matching_rules)
                    lane = ('node', identity) if node_config['kind'] == 'topology' and scoped else key
                    if node_config['kind'] == 'hosts' and 'port' in matching_rules[0]:
                        # The declaration names this local socket. Other addresses,
                        # ports, transports and capture interfaces stay distinct.
                        lane = ('hosts-port', identity, selectors['sectionNumber'], selectors['interfaceId'],
                                selectors['transport'], selectors['protocol'])
                    resolved_role = next(iter(combined_roles), None)
                    if lane != key and resolved_role:
                        instance_roles[lane].add(resolved_role)
                    cache[key] = (lane, name, {'status': 'observed' if evidence and role == resolved_role else 'declared',
                        'role': resolved_role, 'evidence': evidence,
                        'declaration': {'filename': node_config['filename'], 'sha256': node_config['sha256'],
                                        'id': identity}})
                elif evidence:
                    cache[key] = (key, role, {'status': 'observed', 'role': role, 'evidence': evidence})
                else:
                    cache[key] = (key, None, {'status': 'unresolved', 'reason': 'No scoped node evidence'})
        bindings.append((message, keys, radio_witness))

    conflicts = {lane for lane, roles in instance_roles.items() if len(_specific_roles(roles)) > 1}
    endpoint_labels, used_labels = {}, set()
    unknown = 0
    for message, keys, radio_witness in bindings:
        projected = {}
        for side, key in keys.items():
            lane, label, proof = cache[key]
            if lane in conflicts:
                lane, label, proof = key, None, {'status': 'unresolved', 'reason': 'Conflicting node evidence'}
            if radio_witness and proof['status'] == 'observed':
                proof = {**proof, 'evidence': radio_witness}
            if lane not in endpoint_labels:
                if label is None:
                    unknown += 1
                    label = f'Unknown {unknown}'
                base, suffix = label, 2
                while label in used_labels:
                    label = f'{base} ({suffix})'
                    suffix += 1
                used_labels.add(label)
                endpoint_labels[lane] = (str(len(endpoint_labels) + 1), label)
            node_id, label = endpoint_labels[lane]
            message[side] = label
            projected[side] = {'id': node_id, 'label': label, **proof}
        message['nodeParticipants'] = projected
        roles = [projected[side].get('role') for side in ('source', 'target')]
        if message['protocol'] in ('NGAP', 'NAS-5GS'):
            if roles[0] in ('gNB', 'ng-eNB', 'NG-RAN') and roles[1] == 'AMF':
                message['direction'] = 'uplink'
            elif roles[1] in ('gNB', 'ng-eNB', 'NG-RAN') and roles[0] == 'AMF':
                message['direction'] = 'downlink'
    return {identity: label for identity, label in endpoint_labels.values()}

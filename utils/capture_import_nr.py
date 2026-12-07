"""Project direction and capture-local NR radio contexts from DLT 149."""
from hashlib import sha256

from lab_capture import field, fields


NR_RADIO_PROFILE = 'nr-radio-dlt149'
NR_RADIO_OPTIONS = (
    '-o', 'uat:user_dlts:"User 2 (DLT=149)","udp","0","","0",""',
    '--enable-heuristic', 'mac_nr_udp',
    '--enable-heuristic', 'rlc_nr_udp',
    '--enable-heuristic', 'pdcp_nr_udp',
)
NR_CONTEXTS = {
    'pdcp-nr': 'pdcp-nr.configuration',
    'rlc-nr': 'rlc-nr.context',
    'mac-nr': 'mac-nr.context',
}
NR_RADIO_ENCAPSULATION = '47'
_RADIO_DIRECTIONS = {'0': 'uplink', '1': 'downlink'}
_FRAME_TAGS = {
    'mac-nr': (3, {2: 2, 3: 2, 4: 2, 5: 1, 6: 1, 7: 4}),
    'rlc-nr': (2, {2: 1, 3: 2, 4: 1, 5: 1}),
    'pdcp-nr': (1, {2: 1, 3: 1, 4: 1, 5: 1, 6: 2, 7: 0, 8: 1, 9: 0, 10: 0,
                    11: 1, 12: 0, 13: 0, 14: 2, 15: 0, 16: 1, 17: 0}),
}


def nr_radio_envelope(packet, location):
    if location['encapsulationType'] != NR_RADIO_ENCAPSULATION:
        return None
    udp = packet.findall('proto[@name="udp"]')
    outer = [node for node in packet.findall('proto') if node.get('name') in NR_CONTEXTS]
    if (len(udp) != 1 or len(outer) != 1 or packet.find('proto[@name="user_dlt"]') is None
            or field(udp[0], 'udp.srcport') != '48879' or field(udp[0], 'udp.dstport') != '57005'):
        return None
    payload = fields(udp[0], 'udp.payload')
    original = payload[0].get('value', '') if len(payload) == 1 else ''
    return outer[0], _framing(outer[0].get('name'), original), original


def _framing(layer, hex_payload):
    """Check the UDP capture metadata defined in Wireshark's v4.6.9 headers."""
    fixed_size, widths = _FRAME_TAGS[layer]
    try:
        # The complete fixed header and every valid tag fit in 64 bytes.
        data = bytes.fromhex(hex_payload[:128])
    except ValueError:
        return None
    prefix = layer.encode('ascii')
    if not data.startswith(prefix):
        return None
    start = len(prefix)
    position = start + fixed_size
    tags = {}
    while position < len(data):
        tag = data[position]
        position += 1
        if tag == 1 and position < len(data):
            if layer == 'mac-nr':
                return {'direction': data[start + 1], 'rntiType': data[start + 2], 'rnti': tags.get(2), 'ueId': tags.get(3)}
            if layer == 'rlc-nr':
                return {'direction': tags.get(2), 'ueId': tags.get(3), 'bearerType': tags.get(4),
                        'bearerId': tags.get(5)}
            return {'direction': tags.get(3), 'ueId': tags.get(6), 'plane': data[start],
                    'bearerId': tags.get(5)}
        if tag not in widths or tag in tags or position + widths[tag] > len(data):
            return None
        end = position + widths[tag]
        tags[tag] = int.from_bytes(data[position:end], 'big')
        position = end
    return None


def _context_values(proto, name, suffix):
    key = name + '.' + suffix
    return {node.get('show', '') for root in proto.findall(f'field[@name="{NR_CONTEXTS[name]}"]')
            for node in fields(root, key)}


def _number(values):
    if len(values) != 1:
        return None
    value, = values
    try:
        return int(value, 16 if value.lower().startswith('0x') else 10)
    except ValueError:
        return None


def nr_radio_observation(proto, parents, location, envelope, epochs):
    """Select the first usable direction along this occurrence's carrier chain."""
    layers = {}
    parent = proto
    while parent is not None:
        if parent.tag == 'proto' and parent.get('name') in NR_CONTEXTS:
            name = parent.get('name')
            if name in layers:
                return {'unresolved': 'Ambiguous NR radio carrier'}
            layers[name] = parent
        parent = parents.get(parent)
    if not layers:
        return None
    outer = next(reversed(layers))
    outer_proto, wire, original = envelope
    if layers[outer] is not outer_proto:
        return None
    if wire is None:
        return {'unresolved': 'Invalid NR capture metadata'}
    if wire['direction'] is None:
        return {'unresolved': 'No NR radio direction in this carrier'}
    if str(wire['direction']) not in _RADIO_DIRECTIONS:
        return {'unresolved': 'Conflicting or invalid NR radio direction'}

    directions = {outer: _RADIO_DIRECTIONS[str(wire['direction'])]}
    ue_ids = set()
    invalid_ue_id = False
    setup = bool(fields(proto, 'nr-rrc.rrcSetupRequest_element'))
    for name in NR_CONTEXTS.keys() & layers.keys():
        layer = layers[name]
        values = _context_values(layer, name, 'direction')
        if values:
            if len(values) != 1 or not values <= _RADIO_DIRECTIONS.keys():
                return {'unresolved': 'Conflicting or invalid NR radio direction'}
            direction = _RADIO_DIRECTIONS[next(iter(values))]
            if name == outer and direction != directions[outer]:
                return {'unresolved': 'Conflicting or invalid NR radio direction'}
            directions[name] = direction
        if not (setup and name == 'mac-nr'):
            ids = _context_values(layer, name, 'ueid')
            if ids:
                ue_id = _number(ids)
                if ue_id is None or not 1 <= ue_id <= 65535:
                    invalid_ue_id = True
                else:
                    ue_ids.add(ue_id)
    if wire['ueId'] and not (setup and outer == 'mac-nr'):
        ue_ids.add(wire['ueId'])
    if len(set(directions.values())) != 1:
        return {'unresolved': 'Conflicting or invalid NR radio direction'}
    direction_layer = next(name for name in NR_CONTEXTS if name in directions)
    direction = {'direction': directions[direction_layer], 'directionField': direction_layer + '.direction'}
    if invalid_ue_id or len(ue_ids) > 1:
        return {**direction, 'identityConflict': 'Conflicting or invalid NR radio UEId'}

    ue_id = next(iter(ue_ids), None)
    identity = ue_id
    if outer == 'mac-nr':
        identity = wire['rnti']
        if wire['rntiType'] != 3 or not identity or identity > 65519:
            return {**direction, 'identityConflict': 'No scoped NR C-RNTI'}
        decoded = _context_values(outer_proto, outer, 'rnti')
        if decoded and _number(decoded) != identity:
            return {**direction, 'identityConflict': 'Conflicting NR C-RNTI'}
    elif not wire['ueId']:
        return {**direction, 'identityConflict': 'No scoped NR radio UEId'}

    scope = ('nr-radio', location.get('sectionNumber') or '0', location['interfaceId'] or '0', outer, identity)
    epoch, previous_record, release_seen = epochs.get(scope, (0, None, False))
    if setup and direction['direction'] == 'uplink':
        # Only a timestamp- and byte-identical capture record reuses the epoch.
        at = location['timeEpoch']
        record = (at, sha256(original.encode('utf-8')).digest()) if at != '0' else None
        if record is None or record != previous_record:
            epoch = location['frame']
            epochs[scope] = (epoch, record, False)
    elif proto.get('name') == 'nr-rrc' and direction['direction'] == 'downlink':
        # 38.331 V17.9.0 §§5.3.3.4 and 5.3.8. A new Setup after Release
        # starts a new context even if the capture missed the uplink request.
        # Only the Setup changes lanes, so Release retransmissions stay together.
        if release_seen and fields(proto, 'nr-rrc.rrcSetup_element'):
            epoch = location['frame']
            epochs[scope] = (epoch, None, False)
        elif fields(proto, 'nr-rrc.rrcRelease_element'):
            epochs[scope] = (epoch, previous_record, True)
    return {**direction, 'scope': (*scope, epoch), 'ueId': ue_id}


def is_bearer_pdu(proto):
    name = proto.get('name')
    if name not in ('rlc-nr', 'pdcp-nr') or proto.get('hide') == 'yes':
        return False
    return (_context_values(proto, name, 'bearer-type' if name == 'rlc-nr' else 'plane')
            or any(fields(proto, name + '.' + key) for key in
                   ('tm.data', 'am.sn', 'am.ack-sn', 'um.sn', 'seq-num', 'control-pdu-type')))


def bearer_observation(proto, parents, location, envelope, epochs):
    name = proto.get('name')
    radio = nr_radio_observation(proto, parents, location, envelope, epochs)
    result = {'direction': (radio or {}).get('direction', 'unknown')}
    outer, wire, _ = envelope
    if radio and 'scope' in radio:
        result['scope'] = '|'.join(map(str, radio['scope']))
        if radio['ueId'] is not None:
            result['ueId'] = str(radio['ueId'])

    def context(suffix):
        return _number(_context_values(proto, name, suffix))

    def sequence(suffix):
        return _number({node.get('show', '') for node in fields(proto, name + '.' + suffix)})

    bearer_id = context('bearer-id')
    if name == 'rlc-nr':
        kind = context('bearer-type')
        bearer_type = {4: 'SRB', 5: 'DRB'}.get(kind)
        sn = sequence('am.sn')
        if sn is None:
            sn = sequence('um.sn')
        status = sequence('am.ack-sn')
        if status is not None:
            result['ackSn'] = status
            result['nackSn'] = [int(node.get('show')) for node in fields(proto, 'rlc-nr.am.nack-sn')
                                if (node.get('show') or '').isdecimal()]
        if proto is outer and (wire is None or wire['bearerType'] != kind):
            bearer_type = None
    else:
        plane = context('plane')
        bearer_type = {1: 'SRB', 2: 'DRB'}.get(plane)
        sn = sequence('seq-num')
        if (count := sequence('fmc')) is not None:
            result['firstMissingCount'] = count
        if any(node.get('show') in ('1', 'true', 'True') for node in fields(proto, 'pdcp-nr.sequence-analysis.repeated-frame')):
            result['repeated'] = True
        if proto is outer and (wire is None or wire['plane'] != plane):
            bearer_type = None
    if sn is not None:
        result['sn'] = sn
    if bearer_type:
        result['bearerType'] = bearer_type
    if bearer_type and bearer_id is not None and (proto is not outer or wire and wire['bearerId'] == bearer_id):
        result['bearerId'] = str(bearer_id)
    return radio, result

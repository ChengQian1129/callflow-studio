"""Correlate observed N3 tunnels with NGAP PDU session setup exchanges."""
from collections import Counter, defaultdict
from ipaddress import ip_address


_SETUP = {
    ('initiatingMessage', 'PDUSessionResourceSetupRequest'):
        ('request', 'PDUSessionResourceSetupItemSUReq_element', 'PDUSessionResourceSetupRequestTransfer_element'),
    ('successfulOutcome', 'PDUSessionResourceSetupResponse'):
        ('response', 'PDUSessionResourceSetupItemSURes_element', 'PDUSessionResourceSetupResponseTransfer_element'),
}
_PATH_CHANGE = ('PDUSessionResourceModify', 'PDUSessionResourceRelease',
                'UEContextRelease', 'Handover', 'PathSwitch')


def _one(parent, name, *, descendant=False):
    query = './/' if descendant else './'
    nodes = parent.findall(f'{query}field[@name="{name}"]')
    return nodes[0] if len(nodes) == 1 else None


def _teid(node):
    if node is None:
        return None
    value = node.get('value', '')
    if len(value) != 8:
        return None
    try:
        return int(value, 16) or None
    except ValueError:
        return None


def gtpu_teid(proto):
    message = _one(proto, 'gtp.message')
    return _teid(_one(proto, 'gtp.teid')) if message is not None and message.get('value') == 'ff' else None


def _ngap_tunnel(transfer, request, node_ids):
    if request:
        ies = [ie for ie in transfer.findall('.//field[@name="ngap.ProtocolIE_Field_element"]')
               if any(node.get('show') == '139' for node in ie.findall('./field[@name="ngap.id"]'))]
        if len(ies) != 1:
            return None
        container = _one(ies[0], 'ngap.UPTransportLayerInformation', descendant=True)
    else:
        info = _one(transfer, 'ngap.dLQosFlowPerTNLInformation_element')
        container = _one(info, 'ngap.uPTransportLayerInformation') if info is not None else None
    tunnel = _one(container, 'ngap.gTPTunnel_element') if container is not None else None
    if tunnel is None:
        return None
    address = _one(tunnel, 'ngap.transportLayerAddress')
    teid = _one(tunnel, 'ngap.gTP_TEID')
    if address is None or not (identifier := _teid(teid)):
        return None
    try:
        endpoint = ip_address(bytes.fromhex(address.get('value', '')))
    except ValueError:
        return None
    if endpoint.is_unspecified or endpoint.is_multicast:
        return None
    return str(endpoint), identifier, node_ids[teid]


def _reset_targets(kind, name, body):
    # TS 38.413 V17.4.0 §8.7.4.2 and §8.7.4.4: each list item may
    # identify one UE by either ID or both. An empty item identifies none.
    if (kind, name) == ('initiatingMessage', 'NGReset'):
        reset_type = _one(body, 'ngap.ResetType', descendant=True)
        if reset_type is None:
            return ()
        if reset_type.get('show') == '0' and _one(reset_type, 'ngap.nG_Interface') is not None:
            return None
        items = _one(reset_type, 'ngap.partOfNG_Interface') if reset_type.get('show') == '1' else None
    elif (kind, name) == ('successfulOutcome', 'NGResetAcknowledge'):
        items = _one(body, 'ngap.UE_associatedLogicalNG_connectionList', descendant=True)
    else:
        return ()
    if items is None:
        return ()
    item_name = 'ngap.UE_associatedLogicalNG_connectionItem_element'
    entries = items.findall(f'./field[@name="{item_name}"]')
    wrappers = items.findall('./field[@name=""]')
    if wrappers:
        if entries:
            return ()
        entries = [_one(wrapper, item_name) for wrapper in wrappers]
        if any(entry is None for entry in entries):
            return ()
    if items.get('show') != str(len(entries)):
        return ()
    targets = []
    for entry in entries:
        ids = []
        for side, maximum in (('RAN', 2**32 - 1), ('AMF', 2**40 - 1)):
            fields = entry.findall(f'./field[@name="ngap.{side}_UE_NGAP_ID"]')
            if not fields:
                ids.append(None)
                continue
            value = fields[0].get('show', '')
            if (len(fields) != 1 or not 1 <= len(value) <= 13 or not value.isascii()
                    or not value.isdecimal() or not 0 <= int(value) <= maximum):
                break
            ids.append(str(int(value)))
        if len(ids) == 2 and any(value is not None for value in ids):
            targets.append(tuple(ids))
    return tuple(targets)


def ngap_n3_event(outer, scope, node_ids):
    kind, name, body = outer
    if (kind, name) not in _SETUP:
        if name in ('NGReset', 'NGResetAcknowledge'):
            event = 'reset' if name == 'NGReset' else 'reset-ack'
            return event, scope, _reset_targets(kind, name, body)
        # TS 38.413 V17.4.0 §8.3.3.2 releases the UE context.
        if (kind, name) in (('initiatingMessage', 'UEContextReleaseCommand'),
                            ('successfulOutcome', 'UEContextReleaseComplete')):
            return 'ue-release', scope, {}
        if name.startswith(_PATH_CHANGE):
            return 'change', scope, {}
        return None
    event, item_name, transfer_name = _SETUP[kind, name]
    sessions = []
    for item in body.findall(f'.//field[@name="ngap.{item_name}"]'):
        session = _one(item, 'ngap.pDUSessionID')
        if session is None:
            continue
        transfer = _one(item, f'ngap.{transfer_name}', descendant=True)
        tunnel = _ngap_tunnel(transfer, event == 'request', node_ids) if transfer is not None else None
        sessions.append((session.get('show', ''), tunnel))
    counts = Counter(session for session, _ in sessions)
    return event, scope, {session: tunnel for session, tunnel in sessions
                          if counts[session] == 1 and session.isascii() and session.isdecimal()}


def ngap_n3_bindings(messages, *, relay_epochs=None):
    """Return only PDUs on a uniquely confirmed, active directed tunnel."""
    pending = {}
    active = {}
    tunnels = defaultdict(dict)
    matched = {}
    reset_requests = {}
    # The latest association-wide or UE-specific boundary defines the NAS
    # relay epoch. A reused ID pair cannot connect witnesses across it.
    context_boundaries = {}

    def clear(key):
        if previous := active.pop(key, None):
            for path in previous:
                del tunnels[path][key]

    for ordinal, message in enumerate(messages, 1):
        if relay_epochs is not None and message.get('protocol') == 'NGAP' and (relay := message.get('_nasRelay')):
            ngap = message['ngap']
            domain = relay[3], ngap['association']['scope']
            ran, amf = ngap.get('ranUeId'), ngap.get('amfUeId')
            if ran is not None and amf is not None:
                relay_epochs[message['id']] = max(context_boundaries.get((*domain, *target), 0)
                                                  for target in ((None, None), (ran, None), (None, amf), (ran, amf)))
        if packet := message.pop('_n3Packet', None):
            scope, teid = packet
            matches = tunnels.get((scope, message['src'], message['dst'], teid), {})
            if len(matches) == 1:
                matched[message['id']], = matches.values()
        if not (event := message.pop('_n3Event', None)):
            continue
        kind, scope, sessions = event
        ngap = message['ngap']
        association = ngap['association']['scope']
        ran, amf = ngap.get('ranUeId'), ngap.get('amfUeId')
        if kind in ('reset', 'reset-ack', 'ue-release', 'change'):
            reset = kind in ('reset', 'reset-ack')
            targets = sessions if reset else ((ran, amf),)
            if reset and targets:
                source, target = message['sourceKey'], message['targetKey']
                if kind == 'reset':
                    reset_requests[scope, association, source, target] = frozenset(targets)
                elif reset_requests.get((scope, association, target, source)) == frozenset(targets):
                    # The request already invalidated its contexts. An ACK
                    # must not invalidate a tunnel established since then.
                    continue
            if relay_epochs is not None and kind != 'change':
                for target in ((None, None),) if targets is None else targets:
                    if targets is None or any(value is not None for value in target):
                        context_boundaries[scope, association, *target] = ordinal
            for key in pending.keys() | active.keys():
                domain, connection, ran_id, amf_id, _ = key
                if scope != domain or connection != association:
                    continue
                if targets is None or any((ran is None or ran == ran_id) and (amf is None or amf == amf_id)
                                          for ran, amf in targets):
                    pending.pop(key, None)
                    clear(key)
            continue
        if ran is None or amf is None:
            continue
        for session, tunnel in sessions.items():
            key = (scope, association, ran, amf, session)
            if kind == 'request':
                clear(key)
                # Until the latest request has a matching reply, neither the
                # old tunnel nor the new one can provide cross-interface evidence.
                previous = pending.get(key)
                if previous is None:
                    pending[key] = (message, tunnel)
                elif (previous[1] is None or tunnel is None or previous[1][:2] != tunnel[:2]
                      or (previous[0]['sourceKey'], previous[0]['targetKey'])
                      != (message['sourceKey'], message['targetKey'])):
                    pending[key] = (None, None)
                continue
            request = pending.pop(key, None)
            if request is None or tunnel is None or request[1] is None:
                continue
            setup, uplink = request
            if (setup['sourceKey'], setup['targetKey']) != (message['targetKey'], message['sourceKey']):
                continue
            up_address, up_teid, _ = uplink
            down_address, down_teid, down_field = tunnel
            if up_address == down_address:
                continue
            up = (scope, down_address, up_address, up_teid)
            down = (scope, up_address, down_address, down_teid)
            active[key] = (up, down)
            tunnels[up][key] = ('source', message, setup, down_field)
            tunnels[down][key] = ('target', message, setup, down_field)
    return matched

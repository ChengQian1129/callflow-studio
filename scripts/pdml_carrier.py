"""Select physical endpoint metadata without borrowing a tunneled layer."""


def gtpu_payload_layers(packet, carrier):
    """Return sibling decode roots inside this exact version-1 G-PDU payload.

    PDML places the inner IP/transport/data beside GTP, whose size covers only
    its header. The length field bounds the PDU; order or frame equality alone
    cannot assign another decoded buffer or another tunnel's payload.
    """
    def number(element, name):
        nodes = [node for node in element.iter('field') if node.get('name') == name]
        if len(nodes) != 1:
            return None
        try:
            value = nodes[0].get('show', '')
            return int(value, 16 if value.lower().startswith('0x') else 10)
        except ValueError:
            return None

    def span(element):
        try:
            start, size = int(element.get('pos')), int(element.get('size'))
            if start >= 0 and size > 0 and not any(node.get('lab-data-source') for node in element.iter()):
                return start, start + size
        except (TypeError, ValueError):
            pass
        return None

    siblings = list(packet)
    if (carrier not in siblings or carrier.get('name') != 'gtp'
            or number(carrier, 'gtp.flags.version') != 1
            or number(carrier, 'gtp.flags.payload') != 1
            or number(carrier, 'gtp.message') != 255):
        return []
    header = span(carrier)
    length = number(carrier, 'gtp.length')
    if not header or length is None or not 0 <= length <= 65535 or header[1] - header[0] < 8:
        return []
    begin, end = header[1], header[0] + 8 + length
    captured = number(packet, 'frame.cap_len')
    if begin >= end or captured is None or end > captured:
        return []
    following = siblings[siblings.index(carrier) + 1:]
    if not following or following[0].get('name') not in ('ip', 'ipv6'):
        return []
    inner = span(following[0])
    if not inner or inner[0] != begin or inner[1] > end:
        return []
    network_length = number(following[0], 'ip.len' if following[0].get('name') == 'ip' else 'ipv6.plen')
    if network_length is None or inner[0] + network_length + (40 if following[0].get('name') == 'ipv6' else 0) != end:
        return []
    result = []
    for sibling in following:
        if sibling.get('name') == 'gtp':
            break
        candidates = list(sibling) if sibling.get('name') == 'fake-field-wrapper' else [sibling]
        if len(candidates) != 1:
            # There is no unique sibling-based field identity for this wrapper.
            continue
        for element in candidates:
            if any(node.get('lab-data-source') for node in element.iter()):
                continue
            bounds = span(element)
            if not bounds and element.get('name') == 'data':
                children = [span(child) for child in element if child.get('name') == 'data.data']
                bounds = children[0] if len(children) == 1 else None
            # A root can fit while a descendant references a reassembled TVB.
            # Keep only trees wholly in this original payload coordinate domain.
            def compatible_coordinates(node):
                position, size = node.get('pos'), node.get('size')
                if position is None and size is None:
                    return True  # Decoder grouping node; no byte ownership claim.
                try:
                    position, size = int(position), int(size)
                    return size >= 0 and begin <= position <= position + size <= end
                except (TypeError, ValueError):
                    return False
            compatible = all(compatible_coordinates(node) for node in element.iter())
            if bounds and compatible and begin <= bounds[0] < bounds[1] <= end:
                result.append((siblings.index(sibling), element))
        bounds = span(sibling)
        if bounds and bounds[0] >= end:
            break
    return result


def gtpu_payload_node(packet, carrier, prefix, build_node):
    layers = gtpu_payload_layers(packet, carrier)
    if not layers:
        return None
    return {'id': 'layer-gtpu-payload-' + prefix, 'type': 'container',
        'label': 'GTP-U user payload · decoded on this carrier', 'isExpanded': True,
        'description': 'Inner protocol fields within this G-PDU byte range in the original frame. '
            'Not a separate transmission or proof of application delivery. Outer endpoints remain unchanged.',
        'children': [build_node(element, prefix + '.payload.' + str(index)) for index, element in layers]}


def without_ipv4_decode_stub(protos):
    """Skip TShark's failed IPv4 wrapper when it decodes IPv6 at the same offset."""
    for index, proto in enumerate(protos[:-1]):
        if proto.get('name') not in ('ip', 'ipv6'):
            continue
        following = protos[index + 1]
        version = proto.find('./field[@name="ip.version"][@show="6"]')
        if (proto.get('name') == 'ip' and following.get('name') == 'ipv6'
                and (position := proto.get('pos')) and position == following.get('pos')
                and version is not None and version.find('.//field[@name="ip.bogus_ip_version"]') is not None
                and not any(node.get('name') in ('ip.src', 'ip.dst') for node in proto.iter('field'))
                and following.find('./field[@name="ipv6.version"][@show="6"]') is not None):
            return protos[:index] + protos[index + 1:]
        break
    return protos


def _physical_layers(packet):
    protos = without_ipv4_decode_stub(list(packet.iter('proto')))
    network = next((p for p in protos if p.get('name') in ('ip', 'ipv6')), None)
    start = protos.index(network) + 1 if network is not None else 0
    envelope = protos[start:]
    next_network = next((i for i, p in enumerate(envelope) if p.get('name') in ('ip', 'ipv6')), len(envelope))
    transport = next((p for p in envelope[:next_network] if p.get('name') in ('tcp', 'udp', 'sctp')), None)
    return network, transport


def physical_carrier_node(packet, carrier, prefix, build_node):
    """Retain original outer headers separately from the tunneled payload."""
    siblings = list(packet)
    if carrier not in siblings:
        return None
    network, transport = _physical_layers(packet)
    selected = [node for node in (network, transport) if node is not None
        and node in siblings and siblings.index(node) < siblings.index(carrier)
        and not any(child.get('lab-data-source') for child in node.iter())]
    if not selected or selected[0] is not network:
        return None
    names = {'ip': 'IPv4', 'ipv6': 'IPv6', 'tcp': 'TCP', 'udp': 'UDP', 'sctp': 'SCTP'}
    return {'id': 'layer-physical-carrier-' + prefix, 'type': 'container',
        'label': 'Outer ' + ' / '.join(names[node.get('name')] for node in selected),
        'isExpanded': True,
        'children': [build_node(node, prefix + '.outer.' + str(siblings.index(node))) for node in selected]}


def physical_carrier(packet):
    network, transport = _physical_layers(packet)
    return carrier_metadata(network, transport), transport


def carrier_metadata(network, transport):
    def value(proto, name):
        if proto is None:
            return ''
        return next((f.get('show', '') for f in proto.iter('field') if f.get('name') == name), '')

    network_name = network.get('name') if network is not None else ''
    transport_name = transport.get('name') if transport is not None else ''
    return {
        'src': value(network, network_name + '.src'),
        'dst': value(network, network_name + '.dst'),
        'src_port': value(transport, transport_name + '.srcport'),
        'dst_port': value(transport, transport_name + '.dstport'),
        'transport': transport_name.upper(),
        'tcp_stream': value(transport, 'tcp.stream') if transport_name == 'tcp' else '',
    }

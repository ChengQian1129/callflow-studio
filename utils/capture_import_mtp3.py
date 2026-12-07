"""Verify a common 24-bit MTP3 routing label without inferring its regional variant."""
from lab_capture import field, fields


def _complete_unitdata(data):
    # ITU-T Q.713 (03/2001), §§2.3–2.4, 4.10 and 4.18.
    if len(data) < 5 or data[0] not in (0x09, 0x11) or data[1] & 0x0f not in (0, 1):
        return False
    extended = data[0] == 0x11
    if extended and (len(data) < 7 or not 1 <= data[2] <= 15):
        return False
    first_pointer, offset = (3, 7) if extended else (2, 5)
    for pointer in range(first_pointer, first_pointer + 3):
        if pointer + data[pointer] != offset or offset >= len(data) or not data[offset]:
            return False
        offset += 1 + data[offset]
    if extended and data[6]:
        if 6 + data[6] != offset:
            return False
        while offset < len(data) and data[offset]:
            if offset + 1 >= len(data):
                return False
            offset += 2 + data[offset + 1]
        return offset == len(data) - 1
    return offset == len(data)


def m2pa_24bit_sccp_matches(raw, mtp3, sccp, start, end):
    routing_start = start - 8
    m2pa_start = routing_start - 17
    chunk_start = m2pa_start - 16
    if not 0 <= chunk_start < start < end <= len(raw):
        return False
    chunk = raw[chunk_start:m2pa_start]
    header = raw[m2pa_start:routing_start]
    if (chunk[0] != 0 or chunk[1] & 3 != 3 or int.from_bytes(chunk[2:4], 'big') != end - chunk_start
            or int.from_bytes(chunk[12:16], 'big') != 5
            or header[:4] != bytes((1, 0, 11, 1)) or int.from_bytes(header[4:8], 'big') != end - m2pa_start):
        return False
    label = raw[routing_start:start]
    if label[0] & 0x0f != 3 or not _complete_unitdata(raw[start:end]):
        return False
    layout = (('mtp3.dpc', 1), ('mtp3.opc', 4))
    for name, offset in layout:
        nodes = fields(mtp3, name)
        expected = int.from_bytes(label[offset:offset + 3], 'little')
        if (len(nodes) != 1 or nodes[0].get('size') != '3'
                or nodes[0].get('pos') != str(routing_start + offset)
                or nodes[0].get('show') != str(expected)):
            return False
    return (field(mtp3, 'mtp3.network_indicator') == f'0x{label[0] >> 6:02x}'
            and field(sccp, 'sccp.message_type') == f'0x{raw[start]:02x}')


def has_competing_sccp_layout(raw, start, end):
    # Q.713 Table 1 assigns types 1 through 20. Validate the complete
    # envelope for UDT and XUDT and leave other assigned types plausible.
    for boundary in (start - 3, start - 2):
        candidate = raw[boundary:end]
        if candidate[0] in (0x09, 0x11):
            if _complete_unitdata(candidate):
                return True
        elif 1 <= candidate[0] <= 20:
            return True
    return False


def without_m2pa_routing(packet):
    mtp3 = packet.find('proto[@name="mtp3"]')
    del packet[list(packet).index(mtp3):]
    return packet


def limit_recovered_m2pa(packet):
    """Retain common routing and SCCP fields without asserting variant details."""
    mtp3, sccp = (packet.find(f'proto[@name="{name}"]') for name in ('mtp3', 'sccp'))
    mtp3.set('showname', 'Message Transfer Part Level 3 (24-bit routing label)')
    routing = ('mtp3.opc', 'mtp3.dpc', 'mtp3.service_indicator', 'mtp3.network_indicator')
    common = [node for node in mtp3.iter('field') if node.get('name') in routing]
    mtp3[:] = common
    for node in common:
        node.attrib.pop('hide', None)
    for node in list(sccp):
        if node.get('name') == '' and node.get('value'):
            # Retain the original parameter octets without a variant-specific
            # field tree under the parameter.
            for detail in list(node):
                node.remove(detail)
        elif node.get('name') not in (
                'sccp.message_type', 'sccp.class', 'sccp.handling', 'sccp.hops', 'sccp.parameter_length',
                'sccp.variable_pointer1', 'sccp.variable_pointer2', 'sccp.variable_pointer3',
                'sccp.optional_pointer', 'sccp.end_optional_param'):
            sccp.remove(node)
    for node in list(packet)[list(packet).index(sccp) + 1:]:
        packet.remove(node)
    return packet

"""Read the physical hop carried by the UERANSIM RLS decoder profile."""
import hashlib
import re

from lab_capture import field, fields


def rls_observation(proto, rls, udp, carrier):
    # UERANSIM v3.3 RlsPduTransmission encodes one complete RRC PDU at byte 26.
    # The decoder's RRC root is a sibling of the RLS envelope in PDML.
    if udp is None or udp.get('name') != 'udp' or not len(proto):
        return None
    payloads = udp.findall('field[@name="udp.payload"]')
    if len(payloads) != 1:
        return None
    payload, = payloads
    try:
        start = int(payload.get('pos', ''))
        size = int(payload.get('size', ''))
        if (start != int(udp.get('pos', '')) + 8 or start != int(rls.get('pos', ''))
                or size != int(rls.get('size', '')) or int(proto.get('pos', '')) != start + 26
                or int(proto.get('size', '')) != size - 26):
            return None
    except ValueError:
        return None

    unresolved = {'unresolved': 'Invalid or conflicting UERANSIM RLS framing'}
    raw = payload.get('value', '')
    try:
        header = bytes.fromhex(raw[:52])
    except ValueError:
        return unresolved
    if (len(header) != 26 or len(raw) != size * 2 or header[:3] != b'\x03\x03\x03'
            or header[4] != 6 or header[13] != 1
            or not 1 <= size - 26 == int.from_bytes(header[22:26], 'big') <= 16384):
        return unresolved

    channel = int.from_bytes(header[18:22], 'big')
    if not 0 <= channel <= 7 or field(rls, 'ueransim_rls.channel') != str(channel):
        return unresolved
    uplink = channel >= 5
    source_port, target_port = carrier['src_port'], carrier['dst_port']
    if (not carrier['src'] or not carrier['dst']
            or any(not re.fullmatch(r'[0-9]{1,5}', port) or not 1 <= int(port) <= 65535
                   for port in (source_port, target_port))
            or (carrier['src'], source_port) == (carrier['dst'], target_port)):
        return {'unresolved': 'UERANSIM RLS UDP endpoints are incomplete or indistinguishable'}
    return {'direction': 'uplink' if uplink else 'downlink'}


def nas_relay_payload(proto, field_name, node_ids):
    witnesses = fields(proto, field_name)
    if len(witnesses) != 1:
        return None
    witness, = witnesses
    raw = witness.get('value', '')
    size = witness.get('size', '')
    if (not re.fullmatch(r'[0-9]{1,5}', size) or not 3 <= int(size) <= 65535
            or len(raw) != 2 * int(size) or not re.fullmatch(r'[0-9a-fA-F]+', raw)):
        return None
    return hashlib.sha256(bytes.fromhex(raw)).digest(), node_ids[witness]

"""Select exact classic-PCAP records without altering packet bytes or timestamps."""
import hashlib


def selected_pcap_frame_map(raw, frames):
    """Bind renumbered download records to the original capture's frame domain."""
    selected = select_pcap_frames(raw, frames)
    if selected is None:
        return None
    return {'schema_version': 1,
            'original_pcap_sha256': hashlib.sha256(raw).hexdigest(),
            'selected_pcap_sha256': hashlib.sha256(selected).hexdigest(),
            'frames': [{'original_frame': original, 'download_frame': index}
                       for index, original in enumerate(sorted(frames), 1)]}


def select_pcap_frames(raw, frames):
    if len(raw) < 24:
        return None
    format_info = {b'\xd4\xc3\xb2\xa1': ('<', 1_000_000),
                   b'\xa1\xb2\xc3\xd4': ('>', 1_000_000),
                   b'\x4d\x3c\xb2\xa1': ('<', 1_000_000_000),
                   b'\xa1\xb2\x3c\x4d': ('>', 1_000_000_000)}.get(raw[:4])
    if format_info is None:
        return None
    byte_order, fractional_precision = format_info
    endian = 'little' if byte_order == '<' else 'big'
    major = int.from_bytes(raw[4:6], endian)
    minor = int.from_bytes(raw[6:8], endian)
    snaplen = int.from_bytes(raw[16:20], endian)
    if (major, minor) != (2, 4) or snaplen == 0:
        return None
    offset = 24
    packet_number = 0
    selected = bytearray(raw[:24])
    found = set()
    while offset < len(raw):
        if len(raw) - offset < 16:
            return None
        fraction = int.from_bytes(raw[offset + 4:offset + 8], endian)
        captured_length = int.from_bytes(raw[offset + 8:offset + 12],
                                         endian)
        original_length = int.from_bytes(raw[offset + 12:offset + 16],
                                         endian)
        if (fraction >= fractional_precision or captured_length > snaplen
                or captured_length > original_length):
            return None
        end = offset + 16 + captured_length
        if end > len(raw):
            return None
        packet_number += 1
        if packet_number in frames:
            selected.extend(raw[offset:end])
            found.add(packet_number)
        offset = end
    if found != frames:
        return None
    return bytes(selected)

"""Read bounded packet-header evidence from a case-bound PCAP artifact."""
from __future__ import annotations

from datetime import datetime, timezone
import hashlib
import ipaddress
import os
import secrets
import struct
import threading
from pathlib import Path


_MAX_RECORD_BYTES = 64 * 1024 * 1024
_MAX_FRAME_NUMBER = 2_000_000
_MAX_SHELL_PCAP_BYTES = 128 * 1024 * 1024
_HASH_CACHE: dict[tuple[str, int, int, int, int], str] = {}
_HASH_CACHE_LOCK = threading.Lock()


def sha256_file(path: Path) -> str:
    stat = path.stat()
    key = (str(path.resolve()), stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns, stat.st_ino)
    with _HASH_CACHE_LOCK:
        cached = _HASH_CACHE.get(key)
    if cached:
        return cached
    digest = hashlib.sha256()
    with path.open('rb') as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b''):
            digest.update(chunk)
    after = path.stat()
    if (after.st_size, after.st_mtime_ns, after.st_ctime_ns, after.st_ino) != (
            stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns, stat.st_ino):
        raise ValueError('pcap_changed_during_verification')
    value = digest.hexdigest()
    with _HASH_CACHE_LOCK:
        if len(_HASH_CACHE) >= 128:
            _HASH_CACHE.pop(next(iter(_HASH_CACHE)))
        _HASH_CACHE[key] = value
    return value


def find_verified_pcap(directory: Path, expected_sha256: str) -> Path:
    if not isinstance(expected_sha256, str) or len(expected_sha256) != 64:
        raise ValueError('invalid_pcap_identity')
    try:
        int(expected_sha256, 16)
    except ValueError as exc:
        raise ValueError('invalid_pcap_identity') from exc

    resolved = directory.resolve()
    if not resolved.is_dir():
        raise ValueError('pcap_unavailable')
    candidates = []
    for path in resolved.iterdir():
        if path.suffix.lower() not in ('.pcap', '.pcapng') or not path.is_file():
            continue
        if path.is_symlink() or path.resolve().parent != resolved:
            continue
        candidates.append(path)
    candidates.sort(key=lambda path: (
        path.name.lower() not in ('signaling.pcap', 'signaling.pcapng'),
        path.name.casefold(),
    ))
    if not candidates:
        raise ValueError('pcap_unavailable')
    for path in candidates:
        if sha256_file(path) == expected_sha256.lower():
            return path
    raise ValueError('pcap_revision_mismatch')


def copy_verified_pcap(directory: Path, expected_sha256: str, destination: Path) -> Path:
    """Copy one hash-bound capture into the agent workspace without following links."""
    source = find_verified_pcap(directory, expected_sha256)
    destination.parent.mkdir(parents=True, exist_ok=True)
    if destination.is_symlink():
        raise ValueError('invalid_workspace_capture_path')
    if destination.is_file():
        if destination.stat().st_size > _MAX_SHELL_PCAP_BYTES or sha256_file(destination) != expected_sha256.lower():
            raise ValueError('workspace_capture_revision_mismatch')
        return destination

    flags = os.O_RDONLY | getattr(os, 'O_BINARY', 0) | getattr(os, 'O_NOFOLLOW', 0)
    try:
        source_fd = os.open(source, flags)
    except OSError as exc:
        raise ValueError('pcap_unavailable') from exc
    temporary = destination.with_name(f'.{destination.name}.{secrets.token_hex(8)}.tmp')
    output_fd = None
    try:
        before = os.fstat(source_fd)
        if before.st_size > _MAX_SHELL_PCAP_BYTES:
            raise ValueError('pcap_too_large_for_shell')
        output_fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        digest = hashlib.sha256()
        with os.fdopen(source_fd, 'rb') as source_stream, os.fdopen(output_fd, 'wb') as output_stream:
            source_fd = output_fd = None
            for chunk in iter(lambda: source_stream.read(1024 * 1024), b''):
                digest.update(chunk)
                output_stream.write(chunk)
            output_stream.flush()
            os.fsync(output_stream.fileno())
            after = os.fstat(source_stream.fileno())
            if (before.st_size, before.st_mtime_ns, before.st_ctime_ns, before.st_ino) != (
                    after.st_size, after.st_mtime_ns, after.st_ctime_ns, after.st_ino):
                raise ValueError('pcap_changed_during_verification')
        if digest.hexdigest() != expected_sha256.lower():
            raise ValueError('pcap_revision_mismatch')
        os.replace(temporary, destination)
        if os.name != 'nt':
            destination.chmod(0o400)
        return destination
    finally:
        if source_fd is not None:
            os.close(source_fd)
        if output_fd is not None:
            os.close(output_fd)
        try:
            temporary.unlink()
        except FileNotFoundError:
            pass


def inspect_pcap_frames(path: Path, frame_numbers: list[int]) -> list[dict]:
    frames = sorted(set(frame_numbers))
    if not frames or len(frames) > 10 or any(
            not isinstance(frame, int) or isinstance(frame, bool)
            or frame < 1 or frame > _MAX_FRAME_NUMBER for frame in frames):
        raise ValueError('invalid_pcap_frame_scope')
    with path.open('rb') as stream:
        found = _inspect_stream(stream, frames)
    missing = [frame for frame in frames if frame not in found]
    if missing:
        raise ValueError('pcap_frame_not_found')
    return [found[frame] for frame in frames]


def inspect_verified_pcap(directory: Path, expected_sha256: str, frame_numbers: list[int]):
    """Hash and inspect the same open file, preventing path replacement between checks."""
    frames = sorted(set(frame_numbers))
    if not frames or len(frames) > 10 or any(
            not isinstance(frame, int) or isinstance(frame, bool)
            or frame < 1 or frame > _MAX_FRAME_NUMBER for frame in frames):
        raise ValueError('invalid_pcap_frame_scope')
    resolved = directory.resolve()
    if not resolved.is_dir():
        raise ValueError('pcap_unavailable')
    candidates = [path for path in resolved.iterdir()
                  if path.suffix.lower() in ('.pcap', '.pcapng') and path.is_file()
                  and not path.is_symlink() and path.resolve().parent == resolved]
    candidates.sort(key=lambda path: (
        path.name.lower() not in ('signaling.pcap', 'signaling.pcapng'), path.name.casefold()))
    for path in candidates:
        flags = os.O_RDONLY | getattr(os, 'O_BINARY', 0) | getattr(os, 'O_NOFOLLOW', 0)
        try:
            descriptor = os.open(path, flags)
        except OSError:
            continue
        with os.fdopen(descriptor, 'rb') as stream:
            before = os.fstat(stream.fileno())
            cache_key = (str(path.resolve()), before.st_size, before.st_mtime_ns,
                         before.st_ctime_ns, before.st_ino)
            with _HASH_CACHE_LOCK:
                digest = _HASH_CACHE.get(cache_key)
            if digest is None:
                hasher = hashlib.sha256()
                for chunk in iter(lambda: stream.read(1024 * 1024), b''):
                    hasher.update(chunk)
                digest = hasher.hexdigest()
            after_hash = os.fstat(stream.fileno())
            if (before.st_size, before.st_mtime_ns, before.st_ctime_ns, before.st_ino) != (
                    after_hash.st_size, after_hash.st_mtime_ns, after_hash.st_ctime_ns, after_hash.st_ino):
                raise ValueError('pcap_changed_during_verification')
            if digest.lower() != expected_sha256.lower():
                continue
            with _HASH_CACHE_LOCK:
                if len(_HASH_CACHE) >= 128:
                    _HASH_CACHE.pop(next(iter(_HASH_CACHE)))
                _HASH_CACHE[cache_key] = digest
            stream.seek(0)
            found = _inspect_stream(stream, frames)
            after_parse = os.fstat(stream.fileno())
            if (after_hash.st_size, after_hash.st_mtime_ns, after_hash.st_ctime_ns, after_hash.st_ino) != (
                    after_parse.st_size, after_parse.st_mtime_ns, after_parse.st_ctime_ns, after_parse.st_ino):
                raise ValueError('pcap_changed_during_inspection')
            missing = [frame for frame in frames if frame not in found]
            if missing:
                raise ValueError('pcap_frame_not_found')
            return path, [found[frame] for frame in frames]
    if not candidates:
        raise ValueError('pcap_unavailable')
    raise ValueError('pcap_revision_mismatch')


def _inspect_stream(stream, frames: list[int]) -> dict[int, dict]:
    magic = stream.read(4)
    stream.seek(0)
    if magic in (b'\xd4\xc3\xb2\xa1', b'\xa1\xb2\xc3\xd4',
                 b'\x4d\x3c\xb2\xa1', b'\xa1\xb2\x3c\x4d'):
        return _read_classic_pcap(stream, set(frames))
    if magic == b'\x0a\x0d\x0d\x0a':
        return _read_pcapng(stream, set(frames))
    raise ValueError('unsupported_pcap_format')


def _read_classic_pcap(stream, wanted: set[int]) -> dict[int, dict]:
    header = stream.read(24)
    if len(header) != 24:
        raise ValueError('invalid_pcap_header')
    magic = header[:4]
    endian, scale = {
        b'\xd4\xc3\xb2\xa1': ('<', 1_000_000),
        b'\xa1\xb2\xc3\xd4': ('>', 1_000_000),
        b'\x4d\x3c\xb2\xa1': ('<', 1_000_000_000),
        b'\xa1\xb2\x3c\x4d': ('>', 1_000_000_000),
    }[magic]
    major, _minor, _zone, _sigfigs, _snaplen, link_type = struct.unpack(endian + 'HHIIII', header[4:])
    if major != 2:
        raise ValueError('unsupported_pcap_version')
    output, number = {}, 0
    file_size = os.fstat(stream.fileno()).st_size
    while wanted - output.keys():
        record = stream.read(16)
        if not record:
            break
        if len(record) != 16:
            raise ValueError('truncated_pcap_record')
        seconds, fraction, captured, original = struct.unpack(endian + 'IIII', record)
        number += 1
        if number in wanted:
            data = _read_packet_data(stream, captured)
            output[number] = _packet_summary(
                number, seconds + fraction / scale, captured, original, link_type, data)
        else:
            if captured > _MAX_RECORD_BYTES:
                raise ValueError('pcap_record_too_large')
            if stream.tell() + captured > file_size:
                raise ValueError('truncated_pcap_record')
            stream.seek(captured, 1)
    return output


def _read_pcapng(stream, wanted: set[int]) -> dict[int, dict]:
    output, number = {}, 0
    endian = None
    interfaces: list[tuple[int, float, int]] = []
    while wanted - output.keys():
        block_start = stream.tell()
        type_bytes = stream.read(4)
        if not type_bytes:
            break
        if len(type_bytes) != 4:
            raise ValueError('truncated_pcapng_block')
        if type_bytes == b'\x0a\x0d\x0d\x0a':
            stream.seek(block_start + 8)
            byte_order = stream.read(4)
            if byte_order == b'\x4d\x3c\x2b\x1a':
                endian = '<'
            elif byte_order == b'\x1a\x2b\x3c\x4d':
                endian = '>'
            else:
                raise ValueError('invalid_pcapng_byte_order')
            stream.seek(block_start + 4)
        if endian is None:
            raise ValueError('invalid_pcapng_section')
        length_data = stream.read(4)
        if len(length_data) != 4:
            raise ValueError('truncated_pcapng_block')
        block_length = struct.unpack(endian + 'I', length_data)[0]
        if block_length < 12 or block_length > _MAX_RECORD_BYTES + 1024:
            raise ValueError('invalid_pcapng_block_length')
        remainder = stream.read(block_length - 8)
        if len(remainder) != block_length - 8:
            raise ValueError('truncated_pcapng_block')
        if struct.unpack(endian + 'I', remainder[-4:])[0] != block_length:
            raise ValueError('pcapng_block_length_mismatch')
        block_type = struct.unpack(endian + 'I', type_bytes)[0]
        body = remainder[:-4]

        if block_type == 0x0A0D0D0A:
            interfaces = []
        elif block_type == 1 and len(body) >= 8:
            link_type = struct.unpack(endian + 'H', body[:2])[0]
            snaplen = struct.unpack(endian + 'I', body[4:8])[0]
            resolution = _pcapng_timestamp_resolution(body[8:], endian)
            interfaces.append((link_type, resolution, snaplen))
        elif block_type == 6 and len(body) >= 20:
            interface_id, high, low, captured, original = struct.unpack(endian + 'IIIII', body[:20])
            data = body[20:20 + captured]
            if len(data) != captured:
                raise ValueError('truncated_pcapng_packet')
            number += 1
            if number in wanted:
                link_type, resolution, _snaplen = _pcapng_interface(interfaces, interface_id)
                ticks = (high << 32) | low
                output[number] = _packet_summary(
                    number, ticks / resolution, captured, original, link_type, data)
        elif block_type == 2 and len(body) >= 20:
            interface_id, _drops, seconds, fraction, captured, original = struct.unpack(endian + 'HHIIII', body[:20])
            data = body[20:20 + captured]
            if len(data) != captured:
                raise ValueError('truncated_pcapng_packet')
            number += 1
            if number in wanted:
                link_type, resolution, _snaplen = _pcapng_interface(interfaces, interface_id)
                output[number] = _packet_summary(
                    number, seconds + fraction / resolution, captured, original, link_type, data)
        elif block_type == 3 and len(body) >= 4:
            original = struct.unpack(endian + 'I', body[:4])[0]
            link_type, _resolution, snaplen = _pcapng_interface(interfaces, 0)
            captured = min(original, snaplen, len(body) - 4)
            data = body[4:4 + captured]
            number += 1
            if number in wanted:
                output[number] = _packet_summary(number, None, captured, original, link_type, data)
    return output


def _pcapng_interface(interfaces: list[tuple[int, float, int]], interface_id: int):
    if interface_id < 0 or interface_id >= len(interfaces):
        raise ValueError('invalid_pcapng_interface')
    return interfaces[interface_id]


def _pcapng_timestamp_resolution(options: bytes, endian: str) -> float:
    offset, resolution = 0, 1_000_000
    while offset + 4 <= len(options):
        code, length = struct.unpack(endian + 'HH', options[offset:offset + 4])
        offset += 4
        if code == 0:
            break
        value = options[offset:offset + length]
        if len(value) != length:
            break
        if code == 9 and length == 1:
            exponent = value[0]
            if (exponent & 0x7f) > (63 if exponent & 0x80 else 18):
                raise ValueError('invalid_pcapng_timestamp_resolution')
            resolution = (2 ** (exponent & 0x7f)) if exponent & 0x80 else (10 ** exponent)
        offset += (length + 3) & ~3
    return float(resolution)


def _read_packet_data(stream, captured: int) -> bytes:
    if captured > _MAX_RECORD_BYTES:
        raise ValueError('pcap_record_too_large')
    data = stream.read(captured)
    if len(data) != captured:
        raise ValueError('truncated_pcap_record')
    return data


def _packet_summary(number: int, timestamp: float | None, captured: int, original: int,
                    link_type: int, data: bytes) -> dict:
    try:
        timestamp_utc = datetime.fromtimestamp(timestamp, timezone.utc).isoformat() if timestamp is not None else None
    except (OverflowError, OSError, ValueError) as exc:
        raise ValueError('invalid_packet_timestamp') from exc
    result = {
        'frame': number,
        'timestamp_utc': timestamp_utc,
        'captured_length_bytes': captured,
        'original_length_bytes': original,
        'link_type': {1: 'Ethernet', 113: 'Linux cooked capture v1',
                      276: 'Linux cooked capture v2', 101: 'Raw IP'}.get(link_type, str(link_type)),
        'network': None,
        'transport': None,
    }
    offset, ether_type = 0, None
    if link_type == 1 and len(data) >= 14:
        ether_type = struct.unpack('!H', data[12:14])[0]
        offset = 14
        while ether_type in (0x8100, 0x88a8, 0x9100) and len(data) >= offset + 4:
            ether_type = struct.unpack('!H', data[offset + 2:offset + 4])[0]
            offset += 4
    elif link_type == 113 and len(data) >= 16:
        ether_type = struct.unpack('!H', data[14:16])[0]
        offset = 16
    elif link_type == 276 and len(data) >= 20:
        ether_type = struct.unpack('!H', data[:2])[0]
        offset = 20
    elif link_type in (12, 101, 228, 229) and data:
        ether_type = 0x0800 if data[0] >> 4 == 4 else 0x86dd if data[0] >> 4 == 6 else None
    if ether_type == 0x0800:
        _decode_ipv4(result, data, offset)
    elif ether_type == 0x86dd:
        _decode_ipv6(result, data, offset)
    return result


def _decode_ipv4(result: dict, data: bytes, offset: int) -> None:
    if len(data) < offset + 20 or data[offset] >> 4 != 4:
        return
    header_length = (data[offset] & 0x0f) * 4
    if header_length < 20 or len(data) < offset + header_length:
        return
    total_length = struct.unpack('!H', data[offset + 2:offset + 4])[0]
    protocol = data[offset + 9]
    source = str(ipaddress.ip_address(data[offset + 12:offset + 16]))
    target = str(ipaddress.ip_address(data[offset + 16:offset + 20]))
    result['network'] = {'version': 4, 'source': source, 'target': target,
                         'protocol': _ip_protocol_name(protocol), 'length_bytes': total_length}
    _decode_transport(result, data, offset + header_length, protocol)


def _decode_ipv6(result: dict, data: bytes, offset: int) -> None:
    if len(data) < offset + 40 or data[offset] >> 4 != 6:
        return
    payload_length = struct.unpack('!H', data[offset + 4:offset + 6])[0]
    protocol = data[offset + 6]
    source = str(ipaddress.ip_address(data[offset + 8:offset + 24]))
    target = str(ipaddress.ip_address(data[offset + 24:offset + 40]))
    result['network'] = {'version': 6, 'source': source, 'target': target,
                         'protocol': _ip_protocol_name(protocol), 'length_bytes': payload_length + 40}
    _decode_transport(result, data, offset + 40, protocol)


def _decode_transport(result: dict, data: bytes, offset: int, protocol: int) -> None:
    if protocol == 6 and len(data) >= offset + 20:
        source, target = struct.unpack('!HH', data[offset:offset + 4])
        data_offset = (data[offset + 12] >> 4) * 4
        if data_offset < 20:
            return
        flags = data[offset + 13]
        result['transport'] = {
            'protocol': 'TCP', 'source_port': source, 'target_port': target,
            'header_length_bytes': data_offset,
            'flags': [name for bit, name in ((0x02, 'SYN'), (0x10, 'ACK'), (0x01, 'FIN'),
                                             (0x04, 'RST'), (0x08, 'PSH'), (0x20, 'URG'))
                      if flags & bit],
        }
    elif protocol == 17 and len(data) >= offset + 8:
        source, target, length = struct.unpack('!HHH', data[offset:offset + 6])
        result['transport'] = {
            'protocol': 'UDP', 'source_port': source, 'target_port': target,
            'length_bytes': length,
        }
    elif protocol == 132 and len(data) >= offset + 12:
        source, target, verification_tag = struct.unpack('!HHI', data[offset:offset + 8])
        result['transport'] = {
            'protocol': 'SCTP', 'source_port': source, 'target_port': target,
            'verification_tag': f'0x{verification_tag:08x}',
            'header_length_bytes': 12,
        }
    elif protocol in (1, 58):
        result['transport'] = {'protocol': 'ICMPv4' if protocol == 1 else 'ICMPv6'}


def _ip_protocol_name(protocol: int) -> str:
    return {1: 'ICMP', 6: 'TCP', 17: 'UDP', 41: 'IPv6', 47: 'GRE',
            132: 'SCTP',
            50: 'ESP', 58: 'ICMPv6'}.get(protocol, str(protocol))

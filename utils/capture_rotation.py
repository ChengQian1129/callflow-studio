"""Stage an ordered set of original capture parts and verify its decode input."""
from contextlib import closing
from fractions import Fraction
import hashlib
from itertools import zip_longest
import os
from pathlib import Path
import struct
import subprocess

from pcapng import FileScanner
from pcapng.blocks import EnhancedPacket, ObsoletePacket, SectionHeader, SimplePacket
from pcapng.exceptions import PcapngLoadError

from utils.capture_filesystem import decoder_path


MAX_ROTATION_PARTS = 32
MAX_CAPTURE_PACKETS = 250_000
PCAPNG_SECTION = b'\x0a\x0d\x0d\x0a'
PCAPNG_BYTE_ORDER = {b'\x4d\x3c\x2b\x1a': '<', b'\x1a\x2b\x3c\x4d': '>'}
PCAPNG_MINIMUM_BLOCK_LENGTH = {
    0x0A0D0D0A: 28,  # Section Header
    1: 20,  # Interface Description
    2: 32,  # Obsolete Packet
    3: 16,  # Simple Packet
    6: 32,  # Enhanced Packet
}
PCAP_FORMATS = {
    b'\xd4\xc3\xb2\xa1': ('<', 1_000_000),
    b'\xa1\xb2\xc3\xd4': ('>', 1_000_000),
    b'\x4d\x3c\xb2\xa1': ('<', 1_000_000_000),
    b'\xa1\xb2\x3c\x4d': ('>', 1_000_000_000),
}


def mergecap_path(decoder):
    if not decoder:
        return None
    executable = Path(decoder).resolve()
    path = executable.with_name('mergecap.exe' if executable.suffix.lower() == '.exe' else 'mergecap')
    return path if path.is_file() else None


def capture_name(filename):
    return Path(filename.replace('\\', '/')).name[:180] or 'capture.pcap'


def _pcap_packets(stream, file_size, byte_order, ticks_per_second):
    # Classic PCAP has one 24-byte file header followed by 16-byte record headers.
    header = stream.read(24)
    link_type, = struct.unpack_from(byte_order + 'I', header, 20)
    packet_header = struct.Struct(byte_order + 'IIII')
    while stream.tell() < file_size:
        seconds, ticks, captured_length, original_length = packet_header.unpack(stream.read(packet_header.size))
        if ticks >= ticks_per_second or captured_length > file_size - stream.tell():
            raise ValueError('Invalid PCAP packet header.')
        packet = stream.read(captured_length)
        if len(packet) != captured_length:
            raise ValueError('Truncated PCAP packet data.')
        timestamp = seconds + Fraction(ticks, ticks_per_second)
        yield timestamp, link_type, captured_length, original_length, packet


def _timestamp_option(options, name, default):
    if name not in options:
        return default
    values = options.get_all_raw(name)
    if len(values) != 1 or len(values[0]) != len(default):
        raise ValueError('Invalid PCAPNG interface timestamp option.')
    return values[0]


def _pcapng_packets(stream, file_size):
    blocks = iter(FileScanner(stream))
    byte_order = None
    while (offset := stream.tell()) < file_size:
        # FileScanner decodes one block at a time but also treats a missing
        # payload or trailer at EOF as iteration end. Bound and verify each block.
        header = stream.read(12)
        if header[:4] == PCAPNG_SECTION:
            byte_order = PCAPNG_BYTE_ORDER.get(header[8:12])
        if byte_order is None or len(header) < 12:
            raise ValueError('Incomplete PCAPNG block header or missing section.')
        block_type, block_length = struct.unpack_from(byte_order + 'II', header)
        minimum_length = PCAPNG_MINIMUM_BLOCK_LENGTH.get(block_type, 12)
        if block_length < minimum_length or block_length % 4 or block_length > file_size - offset:
            raise ValueError('Invalid PCAPNG block length.')
        stream.seek(offset)
        block = next(blocks, None)
        if block is None or stream.tell() != offset + block_length:
            raise ValueError('Incomplete PCAPNG block.')
        if isinstance(block, SectionHeader) and block.version[0] != 1:
            raise ValueError('Unsupported PCAPNG section version.')
        if not isinstance(block, (EnhancedPacket, ObsoletePacket, SimplePacket)):
            continue
        interface = block.interface
        packet = block.packet_data
        # Access the exact on-disk original length. The public packet_len property
        # falls back to the length of packet_data when the recorded value is zero.
        original_length = block._decoded['packet_len']
        if isinstance(block, SimplePacket):
            captured_length = min(original_length, interface.snaplen or original_length)
            if block_length != 16 + ((captured_length + 3) & ~3):
                raise ValueError('Invalid PCAPNG simple packet length.')
            timestamp = None
        else:
            captured_length = block._decoded['captured_len']
            resolution, = _timestamp_option(interface.options, 'if_tsresol', b'\x06')
            ticks_per_second = (2 if resolution & 128 else 10) ** (resolution & 127)
            seconds = _timestamp_option(interface.options, 'if_tsoffset', bytes(8))
            offset_seconds, = struct.unpack(byte_order + 'q', seconds)
            ticks = (block.timestamp_high << 32) | block.timestamp_low
            timestamp = offset_seconds + Fraction(ticks, ticks_per_second)
        if len(packet) != captured_length:
            raise ValueError('Truncated PCAPNG packet data.')
        # Mergecap may renumber interfaces. The effective link type must match.
        yield timestamp, interface.link_type, captured_length, original_length, packet


def capture_packets(path, max_bytes):
    with path.open('rb') as stream:
        file_size = os.fstat(stream.fileno()).st_size
        if file_size > max_bytes:
            raise ValueError('A capture exceeds the configured size limit.')
        magic = stream.read(4)
        stream.seek(0)
        if magic in PCAP_FORMATS:
            yield from _pcap_packets(stream, file_size, *PCAP_FORMATS[magic])
        elif magic == PCAPNG_SECTION:
            yield from _pcapng_packets(stream, file_size)
        else:
            raise ValueError('Select a classic PCAP or PCAPNG file.')


def pcapng_sections(path, check_limits):
    """Return exact byte ranges and packet counts for a multi-section PCAPNG."""
    sections = []
    with path.open('rb') as stream:
        if stream.read(4) != PCAPNG_SECTION:
            return sections
        stream.seek(0)
        size = os.fstat(stream.fileno()).st_size
        start = count = total_packets = 0
        byte_order = None
        while (offset := stream.tell()) < size:
            check_limits()
            header = stream.read(12)
            if header[:4] == PCAPNG_SECTION:
                if offset:
                    sections.append((start, offset, count))
                start, count = offset, 0
                byte_order = PCAPNG_BYTE_ORDER.get(header[8:12])
            if byte_order is None or len(header) != 12:
                raise ValueError('Invalid PCAPNG section header.')
            kind, length = struct.unpack_from(byte_order + 'II', header)
            if (length < PCAPNG_MINIMUM_BLOCK_LENGTH.get(kind, 12) or length % 4
                    or offset + length > size):
                raise ValueError('Invalid PCAPNG block length.')
            stream.seek(offset + length - 4)
            if stream.read(4) != header[4:8]:
                raise ValueError('Invalid PCAPNG block trailer.')
            if kind in (2, 3, 6):
                count += 1
                total_packets += 1
                if total_packets > MAX_CAPTURE_PACKETS:
                    raise ValueError('The capture contains too many packets.')
        if sections:
            sections.append((start, size, count))
    return sections


def verify_join(parts, joined, max_bytes):
    """Verify record order and bytes, and derive the frame ranges for each part."""
    counts = [0] * len(parts)

    def originals():
        for index, part in enumerate(parts):
            with closing(capture_packets(part, max_bytes)) as packets:
                for record in packets:
                    counts[index] += 1
                    yield record

    with closing(originals()) as source_packets, closing(capture_packets(joined, max_bytes)) as joined_packets:
        for count, (source, derived) in enumerate(zip_longest(source_packets, joined_packets), 1):
            if source != derived or count > MAX_CAPTURE_PACKETS:
                raise ValueError('The joined capture could not be matched to its original parts.')
    if not all(counts):
        raise ValueError('Every part must contain at least one packet.')
    return counts


def stage_rotation(uploaded, expected, directory, joined, merger, max_bytes, timeout, capture_format):
    records, paths = [], []
    for ordinal, ((name, stream), part) in enumerate(zip(uploaded, expected, strict=True), 1):
        if capture_name(name) != part['filename']:
            raise ValueError('Select the same capture parts in the recorded order.')
        path = directory / f'{ordinal}.capture'
        digest, size = hashlib.sha256(), 0
        with path.open('xb') as target:
            while block := stream.read(1024 * 1024):
                size += len(block)
                if size > part['size']:
                    raise ValueError('A capture part is larger than the reserved upload.')
                digest.update(block)
                target.write(block)
        if size != part['size']:
            raise ValueError('A capture part is incomplete.')
        with path.open('rb') as source:
            fmt = capture_format(source.read(24))
        paths.append(path)
        records.append({**part, 'part': ordinal, 'format': fmt, 'sha256': digest.hexdigest()})
    try:
        # mergecap records the input arguments in the joined capture header.
        # Keep them stable across retries in different staging directories.
        result = subprocess.run([str(merger), '-a', '-w', decoder_path(joined), *(path.name for path in paths)],
                                cwd=decoder_path(directory), capture_output=True, timeout=timeout, check=False)
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise ValueError('The server could not join the capture parts.') from exc
    if result.returncode or not joined.is_file():
        raise ValueError('The server could not join these capture parts.')
    if joined.stat().st_size > max_bytes:
        raise ValueError('The joined capture exceeds the configured upload limit.')
    first_frame = 1
    try:
        counts = verify_join(paths, joined, max_bytes)
    except (OSError, PcapngLoadError, KeyError, AttributeError, RuntimeError, struct.error) as exc:
        raise ValueError('The joined capture could not be verified.') from exc
    for record, count in zip(records, counts, strict=True):
        record.update(firstFrame=first_frame, frameCount=count)
        first_frame += count
    return records


def rotation_frame_sources(job, frames):
    if not job.get('rotationParts'):
        return None
    sources = []
    for part in job['rotationParts']:
        first = part['firstFrame']
        selected = [frame - first + 1 for frame in frames if first <= frame < first + part['frameCount']]
        if selected:
            sources.append({key: part[key] for key in ('part', 'filename', 'format', 'sha256')}
                           | {'frames': selected, 'url': f"/api/capture-imports/{job['id']}/parts/{part['part']}"})
    return sources

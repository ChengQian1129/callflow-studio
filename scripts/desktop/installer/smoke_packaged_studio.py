"""Verify the bundled installer, native application, decoder and cleanup on Windows CI."""

import argparse
import ipaddress
import json
import os
from pathlib import Path
import struct
import subprocess
from tempfile import TemporaryDirectory
import time

from build_windows_installer import sha256
from smoke_windows_installer import START_SHORTCUT, USER_DATA, registration, require


def checksum(data):
    total = sum(struct.unpack(f'!{len(data) // 2}H', data))
    while total > 0xffff:
        total = (total & 0xffff) + (total >> 16)
    return total ^ 0xffff


def write_classic_pcap(path, *frames, link_type=1):
    header = struct.pack('<IHHIIII', 0xa1b2c3d4, 2, 4, 0, 0, 65535, link_type)
    records = (struct.pack('<IIII', index, 0, len(frame), len(frame)) + frame
               for index, frame in enumerate(frames, 1))
    path.write_bytes(header + b''.join(records))


def write_probes(classic, multi_section):
    source = ipaddress.IPv4Address('192.0.2.10').packed
    target = ipaddress.IPv4Address('198.51.100.20').packed
    ip = struct.pack('!BBHHHBBH4s4s', 0x45, 0, 28, 1, 0, 64, 1, 0, source, target)
    echo = struct.pack('!BBHHH', 8, 0, 0, 7, 1)
    frame = (bytes.fromhex('0200000000020200000000010800') + ip[:10]
             + struct.pack('!H', checksum(ip)) + ip[12:] + echo[:2]
             + struct.pack('!H', checksum(echo)) + echo[4:])
    write_classic_pcap(classic, frame)

    def block(kind, body):
        length = len(body) + 12
        return struct.pack('<II', kind, length) + body + struct.pack('<I', length)

    section = (block(0x0a0d0d0a, struct.pack('<IHHq', 0x1a2b3c4d, 1, 0, -1))
               + block(1, struct.pack('<HHI', 1, 0, 65535))
               + block(6, struct.pack('<IIIII', 0, 0, 1_000_000, len(frame), len(frame))
                       + frame + bytes(-len(frame) % 4)))
    multi_section.write_bytes(section * 2)


def write_http2_probe(path):
    source = ipaddress.IPv4Address('192.0.2.10').packed
    target = ipaddress.IPv4Address('198.51.100.20').packed
    # Cleartext HTTP/2 preface, empty SETTINGS, and an END_HEADERS | END_STREAM
    # GET request using HPACK static entries for :method, :scheme and :path.
    payload = (b'PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n'
               + bytes.fromhex('000000040000000000 000003010500000001 828684'))
    tcp = struct.pack('!HHIIBBHHH', 45670, 7777, 1, 1, 0x50, 0x18, 65535, 0, 0)
    pseudo = struct.pack('!4s4sBBH', source, target, 0, 6, len(tcp) + len(payload))
    tcp_checksum = checksum(pseudo + tcp + payload + bytes(len(payload) % 2))
    tcp = tcp[:16] + struct.pack('!H', tcp_checksum) + tcp[18:]
    ip = struct.pack('!BBHHHBBH4s4s', 0x45, 0, 20 + len(tcp) + len(payload),
                     1, 0, 64, 6, 0, source, target)
    frame = (bytes.fromhex('0200000000020200000000010800') + ip[:10]
             + struct.pack('!H', checksum(ip)) + ip[12:] + tcp + payload)
    write_classic_pcap(path, frame)


def write_ss7_probe(path):
    source = ipaddress.IPv4Address('192.0.2.10').packed
    target = ipaddress.IPv4Address('198.51.100.20').packed
    frames = []
    for sequence, (opc, called_pointer) in enumerate(((0x0921, 3), (0x21, 1), (0x030921, 3)), 1):
        # NI 2, SCCP service, DPC 0x123456 and SLS 28. The first OPC mimics
        # a malformed ITU UDT, the third also allows an unverified Japan type.
        routing = bytes.fromhex('83 563412') + opc.to_bytes(3, 'little') + b'\x1c'
        # Q.713 class-0 UDT. The second frame points into its fixed header.
        sccp = bytes((0x09, 0, called_pointer, 5, 7)) + bytes.fromhex('028506 028507 01ab')
        m2pa = (struct.pack('!BBBBIII', 1, 0, 11, 1, 17 + len(routing) + len(sccp), 0, sequence)
                + b'\x00' + routing + sccp)
        chunk = struct.pack('!BBHIHHI', 0, 3, 16 + len(m2pa), sequence, 1, sequence, 5) + m2pa
        packet = struct.pack('!HHII', 34670, 35777, 42, 0) + chunk + bytes(-len(chunk) % 4)
        crc = 0xffffffff
        for octet in packet:
            crc ^= octet
            for _ in range(8):
                crc = (crc >> 1) ^ (0x82f63b78 if crc & 1 else 0)
        packet = packet[:8] + struct.pack('<I', crc ^ 0xffffffff) + packet[12:]
        ip = struct.pack('!BBHHHBBH4s4s', 0x45, 0, 20 + len(packet), sequence,
                         0, 64, 132, 0, source, target)
        frames.append(bytes.fromhex('0200000000020200000000010800') + ip[:10]
                      + struct.pack('!H', checksum(ip)) + ip[12:] + packet)
    write_classic_pcap(path, *frames)


def write_radio_probe(path):
    frames = []
    for identity in (1, 2):
        # TS 38.331 UL-CCCH RRCSetupRequest: c1, randomValue (39 bits),
        # establishmentCause mo-Signalling (3), and a zero spare bit.
        request = ((1 << 44) | (identity << 5) | (3 << 1)).to_bytes(6, 'big')
        # DLT 149 carries a synthetic UDP header and RLC-NR TM/UL/SRB0
        # framing. The UEId tag is explicitly zero in both records.
        payload = b'rlc-nr' + bytes.fromhex('0100 0200 030000 0401 0500 01') + request
        frames.append(struct.pack('!HHHH', 48879, 57005, 8 + len(payload), 0) + payload)
    write_classic_pcap(path, *frames, link_type=149)


def exercise(setup, playwright, scratch):
    install = scratch / 'Installed Studio'
    capture = scratch / 'probe.pcap'
    multi_section = scratch / 'two-sections.pcapng'
    http2 = scratch / 'http2.pcap'
    ss7 = scratch / 'ss7.pcap'
    radio = scratch / 'radio.pcap'
    write_probes(capture, multi_section)
    write_http2_probe(http2)
    write_ss7_probe(ss7)
    write_radio_probe(radio)
    setup_hash = sha256(setup)
    require(setup.with_suffix('.exe.sha256').read_text(encoding='ascii').split()[0] == setup_hash,
            'Setup checksum mismatch.')
    USER_DATA.mkdir()
    sentinel = USER_DATA / 'keep-project.txt'
    sentinel.write_text('Callflow test project', encoding='utf-8')
    try:
        try:
            subprocess.run(f'"{setup}" /S /D={install}', check=True, timeout=180)
            require(registration() == str(install), 'Setup did not register the installed application.')
            require(START_SHORTCUT.is_file(), 'Setup did not create its Start Menu shortcut.')
            manifest = json.loads((install / 'manifest.json').read_bytes())
            for relative, expected in manifest['files'].items():
                require(sha256(install / relative) == expected, f'Installed file differs: {relative}')
            print(f'Verified {len(manifest["files"])} installed payload files. Setup SHA-256 {setup_hash}', flush=True)
            driver = Path(__file__).with_name('smoke_packaged_studio.mjs')
            subprocess.run(['node', str(driver), str(playwright), str(install), str(capture),
                            str(multi_section), str(http2), str(ss7), str(radio), str(scratch)],
                           check=True, timeout=150)
        finally:
            uninstall = install / 'Uninstall Callflow Studio.exe'
            if registration() == str(install) and uninstall.is_file():
                subprocess.run([str(uninstall), '/S'], check=True, timeout=90)
                deadline = time.monotonic() + 60
                while install.exists() and time.monotonic() < deadline:
                    time.sleep(0.25)
        require(not install.exists() and registration() is None and not START_SHORTCUT.exists(),
                'Uninstall left program files, registration or the Start Menu shortcut.')
        require(sentinel.read_text(encoding='utf-8') == 'Callflow test project', 'Uninstall changed user data.')
        print('Uninstalled the packaged Studio and preserved the project sentinel.', flush=True)
    finally:
        sentinel.unlink(missing_ok=True)
        USER_DATA.rmdir()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('setup', type=Path)
    parser.add_argument('playwright', type=Path)
    args = parser.parse_args()
    require(os.environ.get('GITHUB_ACTIONS') == 'true' and registration() is None
            and not USER_DATA.exists() and not START_SHORTCUT.exists(), 'Use a clean Windows CI profile.')
    with TemporaryDirectory(prefix='callflow-setup-') as scratch:
        exercise(args.setup.resolve(), args.playwright.resolve(), Path(scratch))


if __name__ == '__main__':
    main()


import struct
import tempfile
import unittest
from pathlib import Path

from lab_capture import field
from utils.capture_import import CaptureImportError, _decode_sections, _pdml_packets
from utils.capture_rotation import pcapng_sections


def block(kind, body, order):
    length = len(body) + 12
    return struct.pack(order + 'II', kind, length) + body + struct.pack(order + 'I', length)


def section(order, packet_count):
    header = block(0x0A0D0D0A, struct.pack(order + 'IHHq', 0x1A2B3C4D, 1, 0, -1), order)
    interface = block(1, struct.pack(order + 'HHI', 1, 0, 65535), order)
    packet = block(3, struct.pack(order + 'I', 4) + b'data', order)
    return header + interface + packet * packet_count


class CaptureSectionsTests(unittest.TestCase):
    def test_scans_mixed_byte_order_and_rejects_bad_trailers(self):
        with tempfile.TemporaryDirectory() as work:
            path = Path(work) / 'capture.pcapng'
            first, empty, last = section('<', 2), section('>', 0), section('>', 1)
            path.write_bytes(first)
            self.assertEqual(pcapng_sections(path, lambda: None), [])
            path.write_bytes(first + empty + last)
            boundary = len(first) + len(empty)
            self.assertEqual(pcapng_sections(path, lambda: None), [
                (0, len(first), 2), (len(first), boundary, 0), (boundary, path.stat().st_size, 1),
            ])
            path.write_bytes(path.read_bytes()[:-1] + b'\xff')
            with self.assertRaisesRegex(ValueError, 'block trailer'):
                pcapng_sections(path, lambda: None)

    def test_rebases_sparse_decode_using_original_packet_count(self):
        with tempfile.TemporaryDirectory() as work:
            root = Path(work)
            original, output = root / 'original', root / 'result.pdml'
            first, last = section('<', 2), section('>', 2)
            original.write_bytes(first + last)
            decoded_sections = []

            def decode(capture, pdml):
                decoded_sections.append(capture.read_bytes())
                pdml.write_text('''<pdml><packet><proto name="geninfo">
                    <field name="num" show="2" value="2"/></proto>
                    <proto name="frame" showname="Frame 2: 4 bytes">
                    <field name="frame.section_number" show="1"/>
                    <field name="frame.number" show="2"/></proto>
                    <proto name="http2"><field name="http2.request_in" show="1" showname="Request in: 1"/>
                    <field name="http2.streamid" show="1"/></proto></packet></pdml>''', encoding='utf-8')
                return True

            ranges = pcapng_sections(original, lambda: None)
            fields = {'num', 'frame.number', 'http2.request_in'}
            with self.assertRaisesRegex(CaptureImportError, 'decoded frame count'):
                _decode_sections(original, ranges, output, root, decode, fields, lambda: None, 10000, sparse=False)
            decoded_sections.clear()
            self.assertTrue(_decode_sections(original, ranges, output, root, decode, fields,
                                             lambda: None, 10000, sparse=True))
            self.assertEqual(decoded_sections, [first, last])
            with output.open('rb') as stream:
                one, two = _pdml_packets(stream)
            self.assertEqual([field(one, 'frame.number'), field(two, 'frame.number')], ['2', '4'])
            self.assertEqual(field(two, 'frame.section_number'), '2')
            self.assertEqual(field(two, 'http2.request_in'), '3')
            self.assertEqual(field(two, 'http2.streamid'), '1')
            self.assertEqual(original.read_bytes(), first + last)

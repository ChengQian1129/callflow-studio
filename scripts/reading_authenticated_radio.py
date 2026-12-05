"""Bind derived radio decoding to the independently audited original capture.

No plaintext or missing radio message is inferred from an NGAP/NAS observation.
"""
from __future__ import annotations
import hashlib
import json
from pathlib import Path


def _need(value, reason):
    if not value:
        raise ValueError('Invalid authenticated radio decode: ' + reason)


def _sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


class AuthenticatedRadioDecode:
    def __init__(self, directory, pdml, declaration):
        self.messages, self.seen = {}, set()
        self.enabled = declaration is not None
        if not self.enabled:
            return
        _need(declaration.get('schema_version') == 1, 'unsupported receipt')
        artifacts = {}
        for key in ('manifest', 'decode_review', 'pdcp_audit', 'decoder', 'authenticated_map', 'pdml'):
            ref = declaration.get(key, {})
            path = Path(ref.get('path', ''))
            path = path if path.is_absolute() else directory / path
            _need(path.is_file() and _sha(path) == ref.get('sha256'), key + ' changed')
            artifacts[key] = path
        _need(artifacts['pdml'].resolve() == pdml.resolve(), 'different PDML')
        review = json.loads(artifacts['decode_review'].read_text())
        audit = json.loads(artifacts['pdcp_audit'].read_text())
        manifest = json.loads(artifacts['manifest'].read_text())
        _need(review.get('artifact_kind') == 'independent_source_capability_and_radio_decode'
              and audit.get('artifact_kind') == 'independent_source_radio_epoch_audit'
              and review.get('passed') is True and audit.get('passed') is True,
              'radio audit incomplete')
        _need(review['manifest']['sha256'] == audit['manifest']['sha256']
              == declaration['manifest']['sha256'], 'different execution')
        _need(_sha(directory / 'signaling.pcap') == audit['capture']['sha256']
              == manifest['capture']['sha256'], 'different PCAP')
        for key in ('pdcp_audit', 'decoder', 'authenticated_map', 'pdml'):
            _need(review['artifacts'][key]['sha256'] == declaration[key]['sha256'],
                  'unbound ' + key)
        for row in audit['messages']:
            frame = row['frame']
            _need(type(frame) is int and frame > 0 and frame not in self.messages,
                  'duplicate or invalid frame')
            self.messages[frame] = row
        _need(len(self.messages) == audit['verified_srb1_frames'], 'audit count differs')

    def check_packet(self, packet):
        def fields(name):
            return packet.findall('.//field[@name="' + name + '"]')
        wire, plain = fields('ueransim_rls.pdcp_wire'), fields('ueransim_rls.audited_sdu')
        if not wire and not plain:
            return None
        frame = int(fields('frame.number')[0].get('show'))
        # Wireshark emits hidden, empty protocol-registration stubs beside the
        # decoded tree (and inside capability containers). They are not PDUs.
        radio = [p for p in packet.findall('.//proto[@name="nr-rrc"]') if list(p)]
        # Without an authenticated decode receipt, only original wire is readable.
        if not self.enabled:
            _need(not plain and not radio, 'plaintext without proof')
            return None
        row = self.messages.get(frame)
        _need(row and len(wire) == len(plain) == len(radio) == 1,
              'missing/ambiguous authenticated observation')
        _need(wire[0].get('value', '').lower() == row['wire_pdu']
              and plain[0].get('value', '').lower() == row['derived_sdu'],
              'wire or derived SDU differs')
        channels = fields('ueransim_rls.channel')
        _need(len(channels) == 1 and int(channels[0].get('show'), 0)
              == (0x107 if row['direction'] == 'ul' else 0x103), 'direction differs')
        for element in radio[0].iter():
            element.set('lab-data-source', 'authenticated-srb1')
        plain[0].set('lab-data-source', 'authenticated-srb1')
        self.seen.add(frame)
        return row

    def finish(self):
        _need(not self.enabled or self.seen == set(self.messages), 'audited frames missing from decode')

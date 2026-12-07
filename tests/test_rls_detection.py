from copy import deepcopy
import io
import unittest

from utils.capture_import import RLS_PROFILE, _auto_decoder_probe
from utils.capture_participants import _radio_relay_bindings


class RlsDetectionTest(unittest.TestCase):
    def test_retains_verified_envelope_with_malformed_inner_fields(self):
        for decoded_channel, ports, expected in (
            (1, (4997, 5062), [1, 1]),
            (3, (4997, 5062), [1, 0]),
            (1, (5062, 4997), [1, 0]),
        ):
            with self.subTest(decoded_channel=decoded_channel, ports=ports):
                wire = bytearray(27)
                wire[:3] = bytes((3, 3, 3))
                wire[4], wire[13], wire[21], wire[25] = 6, 1, 1, 1
                document = f'''<pdml><packet>
                  <proto name="frame"><field name="frame.number" show="1"/></proto>
                  <proto name="ip">
                    <field name="ip.src" show="192.0.2.1"/>
                    <field name="ip.dst" show="192.0.2.2"/>
                  </proto>
                  <proto name="udp" pos="34">
                    <field name="udp.srcport" show="{ports[0]}"/>
                    <field name="udp.dstport" show="{ports[1]}"/>
                    <field name="udp.payload" pos="42" size="27" value="{wire.hex()}"/>
                  </proto>
                  <proto name="ueransim_rls" pos="42" size="27">
                    <field name="ueransim_rls.channel" show="{decoded_channel}"/>
                  </proto>
                  <proto name="nr-rrc" pos="68" size="1">
                    <field name="nr-rrc.systemInformation_element"/>
                  </proto>
                  <proto name="_ws.malformed"/>
                </packet></pdml>'''
                observed = _auto_decoder_probe(
                    io.BytesIO(document.encode()), lambda: False, (RLS_PROFILE,),
                )
                self.assertEqual(observed[RLS_PROFILE], expected)


class RadioRelayTest(unittest.TestCase):
    def test_requires_two_unique_copies_in_opposite_directions_on_the_same_ue_context(self):
        domain = ('1', '0', ('7',))
        context = {'ranUeId': '3', 'amfUeId': '9'}

        def binding(frame, protocol, direction, digest):
            radio = protocol == 'RRC'
            ran_side = 'target' if radio == (direction == 'uplink') else 'source'
            keys = dict.fromkeys(('source', 'target'), 'peer')
            keys[ran_side] = 'radio' if radio else 'core'
            return ({'id': f'f{frame}', 'order': [frame], 'timestamp': str(frame / 100),
                     'protocol': protocol, 'ngap': context.copy(),
                     '_nasRelay': (direction, digest, f'ie{frame}', domain)}, keys, None)

        rows = [
            binding(1, 'RRC', 'uplink', b'up'),
            binding(2, 'NGAP', 'uplink', b'up'),
            binding(3, 'NGAP', 'downlink', b'down'),
            binding(4, 'RRC', 'downlink', b'down'),
        ]
        self.assertEqual(_radio_relay_bindings(deepcopy(rows)), {'radio': ('core', {
            'basis': 'Bidirectional RRC and NGAP NAS relay', 'messageId': 'f2', 'fieldId': 'ie2',
            'frame': 2, 'peerFrame': 1,
        })})

        duplicate = binding(5, 'NGAP', 'uplink', b'up')
        other_core = binding(6, 'NGAP', 'downlink', b'another')
        other_core[1]['target'] = 'other core'
        conflicting = rows + [other_core, binding(7, 'RRC', 'downlink', b'another')]
        for scenario, candidate in (
            ('one direction', rows[:-1]),
            ('duplicate payload', rows + [duplicate]),
            ('conflicting peer', conflicting),
            ('different UE', deepcopy(rows)),
            ('different VLAN', deepcopy(rows)),
            ('out of order', deepcopy(rows)),
            ('stale copy', deepcopy(rows)),
        ):
            with self.subTest(scenario=scenario):
                if scenario == 'different UE':
                    candidate[2][0]['ngap']['amfUeId'] = '10'
                elif scenario == 'different VLAN':
                    candidate[2][0]['_nasRelay'] = ('downlink', b'down', 'ie3', ('1', '0', ('8',)))
                elif scenario == 'out of order':
                    candidate[0][0]['order'] = [8]
                elif scenario == 'stale copy':
                    candidate[3][0]['timestamp'] = '2.5'
                self.assertEqual(_radio_relay_bindings(deepcopy(candidate)), {})

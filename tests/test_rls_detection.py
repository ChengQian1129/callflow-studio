from copy import deepcopy
import io
import unittest
from xml.etree.ElementTree import fromstring

from utils.capture_import import RLS_PROFILE, _auto_decoder_probe
from utils.capture_import_n3 import ngap_n3_event
from utils.capture_participants import _radio_relay_bindings, resolve_participants


class RlsDetectionTest(unittest.TestCase):
    def test_retains_verified_envelope_with_malformed_inner_fields(self):
        for decoded_channel, ports, expected in (
            (1, (4997, 5062), [1, 1]),
            (1, (47639, 5062), [1, 1]),
            (1, (47639, 0), [1, 0]),
            (1, (4997, 4997), [1, 1]),
            (3, (4997, 5062), [1, 0]),
            (1, (5062, 4997), [1, 1]),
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
        expected = {'radio': ('core', {
            'basis': 'Bidirectional RRC and NGAP NAS relay', 'messageId': 'f2', 'fieldId': 'ie2',
            'frame': 2, 'peerFrame': 1,
            'downlink': {'messageId': 'f3', 'fieldId': 'ie3', 'frame': 3, 'peerFrame': 4},
        })}
        self.assertEqual(_radio_relay_bindings(deepcopy(rows), {}), (expected, set()))

        duplicate = binding(5, 'NGAP', 'uplink', b'up')
        other_core = binding(6, 'NGAP', 'downlink', b'another')
        other_core[1]['target'] = 'other core'
        conflicting = rows + [other_core, binding(7, 'RRC', 'downlink', b'another')]
        both_cores = binding(8, 'NGAP', 'downlink', b'another')
        ambiguous = [*conflicting, both_cores]
        both_cores[0]['order'] = [5]
        both_cores[0]['timestamp'] = '0.05'
        self.assertEqual(_radio_relay_bindings(deepcopy(conflicting), {}), ({}, {'radio'}))
        self.assertEqual(_radio_relay_bindings(deepcopy(ambiguous), {}), ({}, {'radio'}))
        far_core = deepcopy(ambiguous)
        far_core[-3][0]['timestamp'] = '2.0'
        self.assertEqual(_radio_relay_bindings(far_core, {}), (expected, set()))

        for scenario, candidate in (
            ('one direction', rows[:-1]),
            ('duplicate payload', rows + [duplicate]),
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
                self.assertEqual(_radio_relay_bindings(deepcopy(candidate), {}), ({}, set()))


    def test_relay_projection_keeps_radio_endpoint_when_instance_evidence_is_unsafe(self):
        def message(frame, direction, digest, *, association=None):
            if association is None:
                endpoint = ('192.0.2.1', '14000', '192.0.2.2', '4997')
                roles = ('UE', 'gNB')
            else:
                endpoint = ('192.0.2.2', '38412', '192.0.2.3', '38412')
                roles = ('NG-RAN', 'AMF')
            if direction == 'downlink':
                endpoint = endpoint[2:] + endpoint[:2]
                roles = roles[::-1]
            row = {
                'id': f'f{frame}', 'order': [frame, 0], 'timestamp': str(frame / 100),
                'packetLocations': [{'frame': frame, 'interfaceId': '0'}],
                'decoderOccurrence': {'id': f'f{frame}'},
                'sourceKey': 'ran' if direction == 'uplink' else 'amf',
                'targetKey': 'amf' if direction == 'uplink' else 'ran',
                'protocol': 'RRC' if association is None else 'NGAP',
                'transport': 'UDP' if association is None else 'SCTP',
                **dict(zip(('src', 'src_port', 'dst', 'dst_port'), endpoint)),
                '_nasRelay': (direction, digest, f'ie{frame}', ('1', '0', ())),
            }
            if association is None:
                ran_side = 'target' if direction == 'uplink' else 'source'
                row['rlsRadio'] = {'direction': direction}
                row['_rlsSockets'] = {ran_side: {'label': '192.0.2.2:4997', 'transport': 'UDP',
                                               'fieldIds': [f'ip{frame}', f'port{frame}']}}
            else:
                row['ngap'] = {'association': {'index': association, 'scope': association}, 'ranUeId': '3', 'amfUeId': '9'}
            return row, roles

        rows = [
            message(1, 'uplink', b'up'), message(2, 'uplink', b'up', association='1'),
            message(3, 'downlink', b'down', association='1'), message(4, 'downlink', b'down'),
        ]
        ambiguous = rows + [
            message(5, 'uplink', b'uncertain'),
            message(6, 'uplink', b'uncertain', association='1'),
            message(7, 'uplink', b'uncertain', association='2'),
        ]
        def boundary(kind, name, body, association='1', ue='3'):
            row, roles = message(5, 'downlink', b'unused', association=association)
            row['ngap']['ranUeId'] = ue
            del row['_nasRelay']
            row['_n3Event'] = ngap_n3_event((kind, name, fromstring(f'<field>{body}</field>')), ('1', '0', ()), {})
            return row, roles

        release = boundary('successfulOutcome', 'UEContextReleaseComplete', '')
        reset = boundary('initiatingMessage', 'NGReset',
                         '<field name="ngap.ResetType" show="0"><field name="ngap.nG_Interface"/></field>')
        partial = ('<field name="ngap.ResetType" show="1"><field name="ngap.partOfNG_Interface" show="1">'
                   '<field name="ngap.UE_associatedLogicalNG_connectionItem_element">'
                   '<field name="ngap.RAN_UE_NGAP_ID" show="{ue}"/></field></field></field>')
        reset_this_ue = boundary('initiatingMessage', 'NGReset', partial.format(ue=3))
        reset_other_ue = boundary('initiatingMessage', 'NGReset', partial.format(ue=4))
        reset_other_association = boundary('initiatingMessage', 'NGReset', partial.format(ue=3), association='2')
        separate_epochs = [*rows[:2], release, message(6, 'downlink', b'down', association='1'),
                           message(7, 'downlink', b'down')]
        cases = (
            ('uninterrupted', rows, True),
            ('ambiguous peers', ambiguous, False),
            ('released', separate_epochs, False),
            ('complete reset', [*separate_epochs[:2], reset, *separate_epochs[3:]], False),
            ('targeted reset', [*separate_epochs[:2], reset_this_ue, *separate_epochs[3:]], False),
            ('different UE reset', [*separate_epochs[:2], reset_other_ue, *separate_epochs[3:]], True),
            ('different association reset', [*separate_epochs[:2], reset_other_association, *separate_epochs[3:]], True),
            ('both after release', [release, message(6, 'uplink', b'up'),
                                    message(7, 'uplink', b'up', association='1'),
                                    message(8, 'downlink', b'down', association='1'),
                                    message(9, 'downlink', b'down')], True),
        )
        for name, candidate, merged in cases:
            with self.subTest(name=name):
                items = deepcopy(candidate)
                messages = [row for row, _ in items]
                resolve_participants(messages, {row['id']: (*roles, 'NGAP NAS transport')
                                                for row, roles in items if 'ngap' in row}, None)
                radio = next(row for row in messages if row['protocol'] == 'RRC')
                ngap = next(row for row in messages if row['protocol'] == 'NGAP' and row['sourceKey'] == 'ran')
                ran = radio['nodeParticipants']['target']
                core = ngap['nodeParticipants']['source']
                self.assertEqual(ran['id'] == core['id'], merged)
                self.assertEqual(ran['role'], 'gNB')
                self.assertEqual(ran['observedSocket']['label'], '192.0.2.2:4997')
                if merged:
                    self.assertEqual(ran['evidence']['downlink']['frame'], messages[-2]['order'][0])
                    self.assertEqual(ran['evidence']['downlink']['peerFrame'], messages[-1]['order'][0])
                    self.assertEqual(core['role'], 'gNB')
                    self.assertEqual(core['roleEvidence'], ran['evidence'])
                else:
                    self.assertEqual(core['role'], 'NG-RAN')
                    self.assertNotIn('roleEvidence', core)
                    if name == 'ambiguous peers':
                        self.assertEqual(ran['reason'], 'Conflicting node evidence')
                    self.assertNotIn('downlink', ran['evidence'])

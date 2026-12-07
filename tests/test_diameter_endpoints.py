"""Verify scoped Diameter identities and roles through the shared importer."""

from io import BytesIO
import json
from pathlib import Path
from subprocess import TimeoutExpired
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from utils.capture_import import CaptureImportStore, decode_pdml
from utils.capture_participants import parse_node_config


def packet(frame, command, request, extra_avps='', *, transaction=None):
    source, target = ('192.0.2.1', '192.0.2.2') if request else ('192.0.2.2', '192.0.2.1')
    source_port, target_port = (41401, 41402) if request else (41402, 41401)
    name = 'ims' if request else 'subscriber'
    avps = {'Origin-Host': name + '.example.test', 'Origin-Realm': 'example.test'}
    if not request:
        avps['Result-Code'] = '2001'
    if command == 302:
        avps.update({'Public-Identity': 'sip:user@example.test'} if request
                    else {'Server-Name': 'sip:serving.example.test'})
    application = {302: 16777216, 316: 16777251, 317: 16777251}.get(command, 0)
    if command in (316, 317):
        avps['Session-Id'] = 'example.test;123;456'
    transaction = command if transaction is None else transaction
    fields = {
        'version': '0x01', 'applicationId': application, 'cmd.code': command,
        'flags.request': str(request), 'flags.error': 'False', 'flags.proxyable': str(application != 0),
        'hopbyhopid': f'0x{transaction:08x}', 'endtoendid': f'0x{transaction:08x}',
    }
    header = ''.join(f'<field name="diameter.{key}" show="{value}"/>' for key, value in fields.items())
    body = ''.join(f'<field name="diameter.avp"><field name="diameter.{key}" show="{value}"/></field>'
                   for key, value in avps.items())
    return f'''<packet>
      <proto name="frame"><field name="frame.number" show="{frame}"/></proto>
      <proto name="ip"><field name="ip.src" show="{source}"/><field name="ip.dst" show="{target}"/></proto>
      <proto name="tcp">
        <field name="tcp.srcport" show="{source_port}"/><field name="tcp.dstport" show="{target_port}"/>
        <field name="tcp.stream" show="1"/>
      </proto>
      <proto name="diameter">{header}{body}{extra_avps}</proto>
    </packet>'''


def decode(packets, config=None):
    with TemporaryDirectory() as directory:
        output = Path(directory)
        pdml = BytesIO(('<pdml>' + ''.join(packets) + '</pdml>').encode())
        decode_pdml(pdml, output, node_config=config)
        return json.loads((output / 'index.json').read_bytes())['messages']


def avp_3gpp(code, name, value):
    return f'''<field name="diameter.avp">
      <field name="diameter.avp.code" show="{code}"/>
      <field name="diameter.avp.vendorId" show="10415"/>
      <field name="diameter.{name}" show="{value}"/>
    </field>'''


class DiameterEndpointTests(unittest.TestCase):
    def test_conflicting_topology_preserves_distinct_diameter_peers(self):
        config = parse_node_config({'filename': 'topology.json', 'text': json.dumps({
            'version': 1,
            'nodes': [{'id': 'same', 'name': 'Same device', 'endpoints': [
                {'address': '192.0.2.1', 'port': 41401, 'transport': 'TCP'},
                {'address': '192.0.2.2', 'port': 41402, 'transport': 'TCP'},
            ]}],
        })})
        messages = decode([packet(1, 257, True), packet(2, 257, False),
                           packet(3, 302, True), packet(4, 302, False)], config)
        source = messages[2]['nodeParticipants']['source']
        target = messages[2]['nodeParticipants']['target']
        self.assertNotEqual(source['id'], target['id'])
        for node, host, role in ((source, 'ims.example.test', 'I-CSCF'),
                                 (target, 'subscriber.example.test', 'HSS')):
            self.assertEqual(node['reason'], 'Conflicting node evidence')
            self.assertNotIn('declaration', node)
            self.assertEqual(node['observedIdentity']['host'], host)
            self.assertEqual(node['role'], role)

    def test_profile_probe_timeout_keeps_support_inconclusive(self):
        profiles = {
            'confirmed': ('s1ap', ('confirmed',)),
            'unavailable': ('s1ap', ('unavailable',)),
            'indeterminate': ('diameter', ('indeterminate',)),
        }

        def verify(args, **options):
            if args[-1] == 'indeterminate':
                raise TimeoutExpired(args, options['timeout'])
            output = 'S1 Application Protocol\tS1AP\ts1ap\n' if args[-1] == 'confirmed' else ''
            return SimpleNamespace(returncode=0, stdout=output)

        with TemporaryDirectory() as directory:
            store = CaptureImportStore(directory, 'tshark')
            self.addCleanup(store.workers.shutdown)
            with patch.dict('utils.capture_import.DECODER_PROFILES', profiles, clear=True), \
                    patch('utils.capture_import.subprocess.run', side_effect=verify) as probe:
                self.assertEqual(store._verified_profiles(), ['confirmed'])
                self.assertEqual(store.inconclusive_profiles, {'indeterminate'})
                self.assertEqual(store._verified_profiles(), ['confirmed'])
                self.assertEqual(probe.call_count, 3)

    def test_conflicting_aliases_keep_socket_identity_and_role(self):
        config = parse_node_config({'filename': 'hosts.txt',
                                    'text': '192.0.2.1:41401 Alias one\n192.0.2.1:41401 Alias two\n'})
        packets = [packet(1, 257, True), packet(2, 257, False),
                   packet(3, 302, True), packet(4, 302, False)]
        messages = decode(packets, config)
        for pair, side in ((messages[2], 'source'), (messages[3], 'target')):
            node = pair['nodeParticipants'][side]
            self.assertEqual(node['reason'], 'Conflicting node evidence')
            self.assertNotIn('declaration', node)
            self.assertEqual(node['observedSocket']['label'], '192.0.2.1:41401')
            self.assertEqual(node['observedIdentity']['host'], 'ims.example.test')
            self.assertEqual(node['role'], 'I-CSCF')
            self.assertEqual(node['evidence']['frame'], 1)
            self.assertEqual(node['roleEvidence']['frame'], 3)

    def test_matched_watchdog_names_peers_and_supports_a_separate_role_exchange(self):
        messages = decode([packet(1, 280, True), packet(2, 280, False),
                           packet(3, 302, True), packet(4, 302, False)])
        request = messages[2]['nodeParticipants']
        self.assertEqual(request['source']['observedIdentity']['host'], 'ims.example.test')
        self.assertEqual(request['source']['evidence']['basis'], 'Diameter Device Watchdog Origin-Host')
        self.assertEqual(request['source']['evidence']['peerFrame'], 2)
        self.assertEqual(request['source']['role'], 'I-CSCF')
        self.assertEqual(request['source']['roleEvidence']['frame'], 3)
        self.assertEqual(request['target']['role'], 'HSS')

    def test_unmatched_watchdog_does_not_name_either_peer(self):
        answer = packet(2, 280, False).replace('name="tcp.stream" show="1"', 'name="tcp.stream" show="2"')
        messages = decode([packet(1, 280, True), answer, packet(3, 302, True), packet(4, 302, False)])
        for node in messages[2]['nodeParticipants'].values():
            self.assertIn('observedSocket', node)
            self.assertNotIn('observedIdentity', node)
            self.assertNotIn('role', node)

    def test_update_location_uses_interface_indicator_for_serving_role(self):
        for flag, role in ((2, 'MME'), (0, 'SGSN')):
            with self.subTest(role=role):
                request = packet(3, 316, True, avp_3gpp(1405, 'ULR-Flags', flag))
                messages = decode([packet(1, 257, True), packet(2, 257, False), request, packet(4, 316, False)])
                nodes = messages[-1]['nodeParticipants']
                self.assertEqual((nodes['source']['role'], nodes['target']['role']), ('HSS', role))
                self.assertEqual(nodes['target']['roleEvidence']['basis'], 'Diameter Update Location exchange')

    def test_cancel_location_without_serving_indicator_keeps_hss_role(self):
        request = packet(3, 317, True, avp_3gpp(1420, 'Cancellation-Type', 2))
        messages = decode([packet(1, 257, True), packet(2, 257, False), request, packet(4, 317, False)])
        nodes = messages[-1]['nodeParticipants']
        self.assertIn('observedIdentity', nodes['source'])
        self.assertNotIn('role', nodes['source'])
        self.assertEqual(nodes['target']['role'], 'HSS')
        self.assertEqual(nodes['target']['roleEvidence']['basis'], 'Diameter Cancel Location exchange')

    def test_multiple_serving_roles_keep_the_shared_peers_identity(self):
        mme = [packet(3, 316, True, avp_3gpp(1405, 'ULR-Flags', 2)), packet(4, 316, False)]
        sgsn = [packet(5, 316, True, avp_3gpp(1405, 'ULR-Flags', 0), transaction=2),
                packet(6, 316, False, transaction=2)]
        messages = decode([packet(1, 257, True), packet(2, 257, False), *mme, *sgsn])
        nodes = messages[-1]['nodeParticipants']
        self.assertEqual(nodes['source']['role'], 'HSS')
        self.assertEqual(nodes['target']['observedIdentity']['host'], 'ims.example.test')
        self.assertEqual(nodes['target']['observedSocket']['label'], '192.0.2.1:41401')
        self.assertNotIn('role', nodes['target'])
        self.assertNotIn('procedureRole', messages[0]['nodeParticipants']['source'])
        for pair, role, frames in ((messages[2:4], 'MME', {3, 4}), (messages[4:6], 'SGSN', {5, 6})):
            for message, side in zip(pair, ('source', 'target'), strict=True):
                serving = message['nodeParticipants'][side]
                self.assertNotIn('role', serving)
                self.assertEqual(serving['procedureRole']['name'], role)
                evidence = serving['roleEvidence']
                self.assertEqual({evidence['frame'], evidence['peerFrame']}, frames)

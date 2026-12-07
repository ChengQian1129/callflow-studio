"""Verify scoped Diameter identities and roles through the shared importer."""

from io import BytesIO
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from utils.capture_import import decode_pdml
from utils.capture_participants import parse_node_config


def packet(frame, command, request):
    source, target = ('192.0.2.1', '192.0.2.2') if request else ('192.0.2.2', '192.0.2.1')
    source_port, target_port = (41401, 41402) if request else (41402, 41401)
    name = 'ims' if request else 'subscriber'
    avps = {'Origin-Host': name + '.example.test', 'Origin-Realm': 'example.test'}
    if not request:
        avps['Result-Code'] = '2001'
    if command == 302:
        avps.update({'Public-Identity': 'sip:user@example.test'} if request
                    else {'Server-Name': 'sip:serving.example.test'})
    application = 16777216 if command == 302 else 0
    fields = {
        'version': '0x01', 'applicationId': application, 'cmd.code': command,
        'flags.request': str(request), 'flags.error': 'False', 'flags.proxyable': str(command == 302),
        'hopbyhopid': f'0x{command:08x}', 'endtoendid': f'0x{command:08x}',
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
      <proto name="diameter">{header}{body}</proto>
    </packet>'''


def decode(packets, config=None):
    with TemporaryDirectory() as directory:
        output = Path(directory)
        pdml = BytesIO(('<pdml>' + ''.join(packets) + '</pdml>').encode())
        decode_pdml(pdml, output, node_config=config)
        return json.loads((output / 'index.json').read_bytes())['messages']


class DiameterEndpointTests(unittest.TestCase):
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

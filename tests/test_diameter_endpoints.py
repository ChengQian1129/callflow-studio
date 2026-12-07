"""Verify that conflicting names cannot erase captured Diameter evidence."""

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
    application = 0 if command == 257 else 16777216
    fields = {
        'version': '0x01', 'applicationId': application, 'cmd.code': command,
        'flags.request': str(request), 'flags.error': 'False',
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


class DiameterEndpointTests(unittest.TestCase):
    def test_conflicting_aliases_keep_socket_identity_and_role(self):
        config = parse_node_config({'filename': 'hosts.txt',
                                    'text': '192.0.2.1:41401 Alias one\n192.0.2.1:41401 Alias two\n'})
        packets = [packet(1, 257, True), packet(2, 257, False),
                   packet(3, 302, True), packet(4, 302, False)]
        with TemporaryDirectory() as directory:
            output = Path(directory)
            decode_pdml(BytesIO(('<pdml>' + ''.join(packets) + '</pdml>').encode()), output, node_config=config)
            messages = json.loads((output / 'index.json').read_bytes())['messages']
        for pair, side in ((messages[2], 'source'), (messages[3], 'target')):
            node = pair['nodeParticipants'][side]
            self.assertEqual(node['reason'], 'Conflicting node evidence')
            self.assertNotIn('declaration', node)
            self.assertEqual(node['observedSocket']['label'], '192.0.2.1:41401')
            self.assertEqual(node['observedIdentity']['host'], 'ims.example.test')
            self.assertEqual(node['role'], 'I-CSCF')
            self.assertEqual(node['evidence']['frame'], 1)
            self.assertEqual(node['roleEvidence']['frame'], 3)

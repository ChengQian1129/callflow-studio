from unittest import TestCase
from xml.etree.ElementTree import fromstring

from utils.capture_import_n3 import ngap_n3_bindings, ngap_n3_event


class N3ResetTests(TestCase):
    def test_reset_scope(self):
        partial = ('<field name="ngap.partOfNG_Interface" show="2">'
                   '<field name="" show="Item 0">'
                   '<field name="ngap.UE_associatedLogicalNG_connectionItem_element">'
                   '<field name="ngap.AMF_UE_NGAP_ID" show="101"/>'
                   '</field></field><field name="" show="Item 1">'
                   '<field name="ngap.UE_associatedLogicalNG_connectionItem_element"/></field>'
                   '</field>')
        for kind, name, body, remaining in (
            ('initiatingMessage', 'NGReset', f'<field name="ngap.ResetType" show="1">{partial}</field>',
             {'same-2', 'other-1'}),
            ('successfulOutcome', 'NGResetAcknowledge',
             partial.replace('ngap.partOfNG_Interface', 'ngap.UE_associatedLogicalNG_connectionList'),
             {'same-2', 'other-1'}),
            ('initiatingMessage', 'NGReset',
             '<field name="ngap.ResetType" show="0"><field name="ngap.nG_Interface" show="0"/></field>',
             {'other-1'}),
            ('successfulOutcome', 'NGResetAcknowledge', '', {'same-1', 'same-2', 'other-1'}),
        ):
            with self.subTest(kind=kind, name=name, body=body):
                scope = ('0', '0', ())
                messages = []
                peers = [('same-1', 'same', '1', 11), ('same-2', 'same', '2', 12), ('other-1', 'other', '1', 13)]
                for identity, association, ue, teid in peers:
                    ngap = {'association': {'scope': association}, 'ranUeId': ue, 'amfUeId': str(100 + int(ue))}
                    messages.extend([
                        {'id': identity + '-request', 'ngap': ngap, 'sourceKey': 'amf', 'targetKey': 'gnb',
                         '_n3Event': ('request', scope, {'1': ('192.0.2.1', teid, 'up')})},
                        {'id': identity + '-response', 'ngap': ngap, 'sourceKey': 'gnb', 'targetKey': 'amf',
                         '_n3Event': ('response', scope, {'1': ('192.0.2.2', teid, 'down')})},
                    ])
                messages.append({
                    'id': 'reset', 'ngap': {'association': {'scope': 'same'}},
                    '_n3Event': ngap_n3_event((kind, name, fromstring('<field>' + body + '</field>')), scope, {}),
                })
                messages.extend({'id': identity, 'src': '192.0.2.2', 'dst': '192.0.2.1', '_n3Packet': (scope, teid)}
                                for identity, _, _, teid in peers)
                self.assertEqual(set(ngap_n3_bindings(messages)), remaining)

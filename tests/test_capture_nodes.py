"""Run the shared importer against synthetic, decoder-shaped PDML."""

from io import BytesIO
import json
from pathlib import Path
import re
from tempfile import TemporaryDirectory
import unittest
from xml.etree import ElementTree as ET

from utils.capture_import import decode_pdml
from utils.capture_participants import parse_node_config, ran_setup_observation


def packet(frame, protocol, message, *, vlan=10, association="1"):
    return f"""<packet>
      <proto name="frame">
        <field name="frame.number" show="{frame}"/>
        <field name="frame.interface_id" show="1"/>
      </proto>
      <proto name="vlan"><field name="vlan.id" show="{vlan}"/></proto>
      <proto name="ip">
        <field name="ip.src" show="192.0.2.1"/>
        <field name="ip.dst" show="192.0.2.2"/>
      </proto>
      <proto name="sctp">
        <field name="sctp.srcport" show="31001"/>
        <field name="sctp.dstport" show="32002"/>
        <field name="sctp.assoc_index" show="{association}"/>
      </proto>
      <proto name="{protocol}">
        <field name="{protocol}.{protocol.upper()}_PDU">
          <field name="{protocol}.initiatingMessage_element">
            <field name="{protocol}.initiatingMessagevalue_element">
              <field name="{protocol}.{message}_element"/>
            </field>
          </field>
        </field>
      </proto>
    </packet>"""


def radio_packet(frame, name, direction, *, interface=0, ue_id=0, inner='', decoded_direction=None, rnti=0x4601):
    wire = b'mac-nr' + bytes((1, direction, 3, 2)) + rnti.to_bytes(2, 'big') + bytes((3, 0, ue_id, 1, 0))
    rrc = f'<proto name="nr-rrc"><field name="nr-rrc.{name}_element"/></proto>'
    if inner:
        rrc = f'<proto name="rlc-nr"><field name="rlc-nr.context">{inner}</field>{rrc}</proto>'
    return f'''<packet>
        <proto name="frame"><field name="frame.number" show="{frame}"/>
            <field name="frame.encap_type" show="47"/>
            <field name="frame.interface_id" show="{interface}"/></proto>
        <proto name="user_dlt"/>
        <proto name="udp"><field name="udp.srcport" show="48879"/>
            <field name="udp.dstport" show="57005"/>
            <field name="udp.payload" value="{wire.hex()}"/></proto>
        <proto name="mac-nr"><field name="mac-nr.context">
            <field name="mac-nr.direction" show="{direction if decoded_direction is None else decoded_direction}"/>
            </field>{rrc}
        </proto></packet>'''


class CaptureNodeTests(unittest.TestCase):
    def decode(self, *packets, node_config=None):
        source = BytesIO(("<pdml>" + "".join(packets) + "</pdml>").encode())
        with TemporaryDirectory() as directory:
            output = Path(directory)
            decode_pdml(source, output, node_config=node_config)
            index = json.loads((output / "index.json").read_bytes())
        return [row["nodeParticipants"] for row in index["messages"]]

    def test_http2_retains_tcp_fields_only_from_an_unambiguous_packet(self):
        def packet_with_tcp(frame, network, source_port):
            return f'''<packet>
                <proto name="frame"><field name="frame.number" show="{frame}"/></proto>
                {network}
                <proto name="tcp">
                    <field name="tcp.stream" show="{frame}"/>
                    <field name="tcp.srcport" show="{source_port}"/>
                    <field name="tcp.dstport" show="7777"/>
                </proto>
                <proto name="http2"><field name="http2.stream">
                    <field name="http2.streamid" show="1"/>
                    <field name="http2.type" show="1"/>
                    <field name="http2.headers.method" show="GET"/>
                </field></proto>
            </packet>'''

        ipv6 = '''<proto name="ipv6"><field name="ipv6.src" show="2001:db8::1"/>
            <field name="ipv6.dst" show="2001:db8::2"/></proto>'''
        ipv4 = '''<proto name="ip"><field name="ip.src" show="192.0.2.1"/>
            <field name="ip.dst" show="192.0.2.2"/></proto>'''
        direct, multiple_networks, invalid_port = self.decode(
            packet_with_tcp(1, ipv6, 45670),
            packet_with_tcp(2, ipv4 + ipv6, 45670),
            packet_with_tcp(3, ipv6, 0),
        )
        for side, expected in (('source', '[2001:db8::1]:45670'), ('target', '[2001:db8::2]:7777')):
            node = direct[side]
            self.assertNotIn('role', node)
            self.assertEqual(node['observedSocket']['label'], expected)
            self.assertEqual(node['observedSocket']['transport'], 'TCP')
            self.assertEqual(len(node['observedSocket']['fieldIds']), 2)
            self.assertTrue(all(field.startswith('frame-1.') for field in node['observedSocket']['fieldIds']))
        for observation in (multiple_networks, invalid_port):
            for node in observation.values():
                self.assertNotIn('role', node)
                self.assertNotIn('observedSocket', node)

    def test_nr_identity_conflict_preserves_only_independently_observed_roles(self):
        def mac(frame, ue_id, direction, *, interface=0, decoded_direction=None, inner=''):
            return radio_packet(frame, 'rrcSetupComplete', direction, interface=interface,
                                ue_id=ue_id, decoded_direction=decoded_direction, inner=inner)

        one, two, separate, ambiguous = self.decode(
            mac(1, 1, 0), mac(2, 2, 1), mac(3, 1, 0, interface=1),
            mac(4, 1, 0, decoded_direction=1),
        )
        self.assertEqual([one['source']['role'], one['target']['role']], ['UE', 'gNB'])
        self.assertEqual([two['source']['role'], two['target']['role']], ['gNB', 'UE'])
        for frame, observation in enumerate((one, two), 1):
            for node in observation.values():
                self.assertEqual(node['reason'], 'Conflicting UEIds in the NR radio context')
                self.assertEqual(node['evidence']['frame'], frame)
        self.assertEqual(len({node['id'] for row in (one, two, separate) for node in row.values()}), 6)
        self.assertEqual(separate['source']['role'], 'UE')
        self.assertNotIn('reason', separate['source'])
        for node in ambiguous.values():
            self.assertEqual(node['status'], 'unresolved')
            self.assertNotIn('role', node)

        inner = '<field name="rlc-nr.ueid" show="2"/>'
        normal, disputed_identity, disputed_direction = self.decode(
            mac(1, 1, 0), mac(2, 1, 0, inner=inner),
            mac(3, 1, 0, inner=inner + '<field name="rlc-nr.direction" show="1"/>'),
        )
        for side, role in (('source', 'UE'), ('target', 'gNB')):
            node = disputed_identity[side]
            self.assertEqual(node['role'], role)
            self.assertEqual(node['evidence']['frame'], 2)
            self.assertEqual(node['reason'], 'Conflicting or invalid NR radio UEId')
            self.assertNotEqual(node['id'], normal[side]['id'])
            self.assertEqual(disputed_direction[side]['status'], 'unresolved')
            self.assertNotIn('role', disputed_direction[side])

    def test_downlink_setup_after_release_starts_a_new_radio_context(self):
        rows = self.decode(
            radio_packet(1, 'rrcSetupRequest', 0),
            radio_packet(2, 'rrcSetup', 1),
            radio_packet(3, 'rrcRelease', 1),
            radio_packet(4, 'rrcRelease', 1),
            radio_packet(5, 'rrcSetup', 1, interface=1),
            radio_packet(6, 'rrcSetup', 1),
            radio_packet(7, 'rrcSetup', 1),
            radio_packet(8, 'rrcSetupComplete', 0),
            radio_packet(9, 'rrcRelease', 0),
            radio_packet(10, 'rrcSetup', 1),
        )
        lane = [next(node['id'] for node in row.values() if node['role'] == 'UE') for row in rows]
        self.assertEqual(len(set(lane[:4])), 1)
        self.assertEqual(len(set(lane[5:])), 1)
        self.assertEqual(len({lane[0], lane[4], lane[5]}), 3)

    def test_nr_without_scoped_rnti_retains_roles_and_uses_separate_lanes(self):
        rows = self.decode(
            radio_packet(1, 'rrcSetup', 1, rnti=0),
            radio_packet(2, 'rrcSetupComplete', 0, rnti=0),
            radio_packet(3, 'rrcSetup', 1, rnti=0, decoded_direction=0),
        )
        for frame, roles in ((1, ['gNB', 'UE']), (2, ['UE', 'gNB'])):
            nodes = rows[frame - 1]
            self.assertEqual([nodes[side]['role'] for side in ('source', 'target')], roles)
            self.assertTrue(all(node['reason'] == 'No scoped NR C-RNTI' and node['evidence']['frame'] == frame
                                for node in nodes.values()))
        self.assertEqual(len({node['id'] for row in rows[:2] for node in row.values()}), 4)
        self.assertTrue(all('role' not in node for node in rows[2].values()))

    def test_nr_system_information_does_not_join_a_ue_context(self):
        broadcast = radio_packet(1, 'systemInformation', 1, rnti=0)
        setup = radio_packet(2, 'rrcSetup', 1, rnti=0x4601)
        rows = self.decode(broadcast, setup)
        self.assertEqual(rows[0]['source']['role'], 'gNB')
        self.assertEqual(rows[0]['target']['role'], 'UE')
        self.assertEqual(rows[0]['source']['reason'], 'No scoped NR C-RNTI')
        self.assertEqual(rows[0]['target']['reason'], 'No scoped NR C-RNTI')
        self.assertNotEqual(rows[0]['source']['id'], rows[1]['source']['id'])
        self.assertNotEqual(rows[0]['target']['id'], rows[1]['target']['id'])
        self.assertNotEqual(rows[0]['source']['id'], rows[1]['source']['id'])
        self.assertEqual(rows[1]['source']['role'], 'gNB')

    def test_xn_setup_declares_only_the_scoped_global_ng_ran_node_id(self):
        def observe(identity, *, procedure="17"):
            proto = ET.fromstring(f"""
              <proto name="xnap"><field name="xnap.XnAP_PDU">
                <field name="xnap.initiatingMessage_element">
                  <field name="xnap.procedureCode" show="{procedure}"/>
                  <field name="xnap.initiatingMessage_value_element">
                    <field name="xnap.XnSetupRequest_element" testId="setup">
                      <field name="xnap.protocolIEs"><field>
                        <field name="xnap.ProtocolIE_Field_element">
                          <field name="xnap.id" show="14"/>
                          <field name="xnap.protocolIE_Field_value_element">
                            <field name="xnap.GlobalNG_RANNode_ID" testId="identity">{identity}</field>
                          </field>
                        </field>
                      </field></field>
                    </field>
                  </field>
                </field>
              </field></proto>""")
            return ran_setup_observation(proto, {node: node.get("testId") for node in proto.iter()})

        gnb = """<field name="xnap.gNB_element">
          <field name="xnap.plmn_id" value="99f907"/>
          <field name="xnap.gnb_id" show="0">
            <field name="per.bit_string_length" show="28"/><field name="xnap.gnb_ID" value="0000b000"/>
          </field>
        </field>"""
        enb = """<field name="xnap.ng_eNB_element">
          <field name="xnap.plmn_id" value="130062"/>
          <field name="xnap.enb_id"><field name="xnap.enb_ID_shortmacro" value="000040"/></field>
        </field>"""
        self.assertEqual(observe(gnb), ("setup", ("999-70 / gNB 2816 (28 bits)", "gNB", "Global NG-RAN Node ID", "identity")))
        self.assertEqual(observe(enb), ("setup", ("310-260 / ng-eNB Short Macro 1", "ng-eNB", "Global NG-RAN Node ID", "identity")))
        for invalid in ("", gnb + enb, gnb.replace('show="28"', 'show="21"'),
                        gnb.replace("99f907", "99f9f7"), gnb.replace("0000b000", "0000b001")):
            with self.subTest(identity=invalid):
                self.assertEqual(observe(invalid), ("setup", None))
        self.assertIsNone(observe(gnb, procedure="6"))

    def test_x2_setup_scopes_global_enb_ids_to_distinct_sctp_peers(self):
        def setup(frame, *, response=False, association="3", identifier="0019d0", ppid="27"):
            body = "X2SetupResponse" if response else "X2SetupRequest"
            kind = "successfulOutcome" if response else "initiatingMessage"
            source, target = ("2", "1") if response else ("1", "2")
            srcport, dstport = ("32002", "31001") if response else ("31001", "32002")
            global_id = f"""
              <field name="x2ap.protocolIEs"><field>
                <field name="x2ap.ProtocolIE_Field_element">
                  <field name="x2ap.id" show="21"/>
                  <field name="x2ap.protocolIE_Field_value_element">
                    <field name="x2ap.GlobalENB_ID_element">
                      <field name="x2ap.pLMN_Identity" value="99f907"/>
                      <field name="x2ap.eNB_ID"><field name="x2ap.macro_eNB_ID" value="{identifier}"/></field>
                    </field>
                  </field>
                </field>
              </field></field>""" if identifier else ""
            return f"""<packet>
              <proto name="frame"><field name="frame.number" show="{frame}"/></proto>
              <proto name="ip">
                <field name="ip.src" show="192.0.2.{source}"/><field name="ip.dst" show="192.0.2.{target}"/>
              </proto>
              <proto name="sctp">
                <field name="sctp.srcport" show="{srcport}"/><field name="sctp.dstport" show="{dstport}"/>
                <field name="sctp.assoc_index" show="{association}"/>
                <field name="sctp.chunk" pos="40">
                  <field name="sctp.chunk_type" show="0"/><field name="sctp.chunk_length" show="38"/>
                  <field name="sctp.data_payload_proto_id" show="{ppid}"/>
                  <field name="sctp.data_b_bit" show="True"/><field name="sctp.data_e_bit" show="True"/>
                </field>
              </proto>
              <proto name="x2ap" pos="56" size="22">
                <field name="x2ap.X2AP_PDU" pos="56" size="22">
                  <field name="x2ap.{kind}_element">
                    <field name="x2ap.procedureCode" show="6"/>
                    <field name="x2ap.{kind}_value_element">
                      <field name="x2ap.{body}_element">{global_id}</field>
                    </field>
                  </field>
                </field>
              </proto>
            </packet>"""

        request = setup(1)
        for response, target, conflict in (
            (setup(2, response=True, identifier="0019e0"), "999-70 / Macro 414", False),
            (setup(2, response=True, identifier="0019e0", association="4"), None, False),
            (setup(2, response=True, identifier="0019e0", association="65535"), None, False),
            (setup(2, response=True, identifier="0019e1"), None, False),
            (setup(2, response=True, identifier=None), None, False),
            (setup(2, response=True), None, True),
        ):
            with self.subTest(target=target, conflict=conflict, response=response):
                participants, _ = self.decode(request, response)
                source, peer = participants["source"], participants["target"]
                self.assertNotEqual(source["id"], peer["id"])
                for side, node in enumerate((source, peer)):
                    self.assertEqual(node["role"], "eNB")
                    self.assertEqual(node["observedSocket"]["label"], ("192.0.2.1:31001", "192.0.2.2:32002")[side])
                    self.assertEqual(node.get("reason"), "Conflicting node evidence" if conflict else None)
                self.assertEqual(source.get("observedNodeId", {}).get("value"), None if conflict else "999-70 / Macro 413")
                self.assertEqual(peer.get("observedNodeId", {}).get("value"), target)
        def handover(frame, *, association="3"):
            return (setup(frame, association=association, identifier=None)
                    .replace('show="6"', 'show="0"')
                    .replace("X2SetupRequest_element", "HandoverRequest_element"))

        for before, after, scope, expected in (
            ((request, setup(2, response=True, identifier="0019e0")), (), "3", (413, 414)),
            ((request,), (), "3", (413, None)),
            ((request, setup(2, response=True)), (), "3", (None, None)),
            ((request,), (), "4", (None, None)),
            ((), (setup(4),), "3", (None, None)),
        ):
            with self.subTest(inherited=expected, association=scope, messages_before=len(before)):
                observed = self.decode(*before, handover(3, association=scope), *after)[len(before)]
                self.assertNotEqual(observed["source"]["id"], observed["target"]["id"])
                for node, identity in zip(observed.values(), expected, strict=True):
                    self.assertEqual(node["observedSocket"]["transport"], "SCTP")
                    self.assertEqual(node.get("role"), "eNB" if before and scope == "3" else None)
                    self.assertEqual(node.get("observedNodeId", {}).get("value"),
                                     f"999-70 / Macro {identity}" if identity is not None else None)

        unbound, = self.decode(setup(1, ppid="3"))
        self.assertNotIn("observedNodeId", unbound["source"])
        self.assertNotIn("role", unbound["source"])

    def test_pfcp_instance_conflict_retains_unambiguous_wire_function(self):
        def association_setup(frame, feature):
            feature_ie = f'<field><field name="pfcp.ie_type" show="{feature}"/></field>' if feature else ""
            return f"""<packet>
              <proto name="frame"><field name="frame.number" show="{frame}"/></proto>
              <proto name="ip">
                <field name="ip.src" show="192.0.2.1"/>
                <field name="ip.dst" show="192.0.2.2"/>
              </proto>
              <proto name="udp">
                <field name="udp.srcport" show="31001"/>
                <field name="udp.dstport" show="32002"/>
              </proto>
              <proto name="pfcp">
                <field name="pfcp.version" show="1"/>
                <field name="pfcp.msg_type" show="5"/>
                <field name="pfcp.seqno" show="{frame}"/>
                {feature_ie}
              </proto>
            </packet>"""

        config = parse_node_config({
            "filename": "topology.json",
            "text": json.dumps({"version": 1, "nodes": [
                {"id": instance, "name": instance, "role": "SMF", "endpoints": [
                    {"address": "192.0.2.1", "port": 31001, "transport": "UDP", "protocol": "PFCP"},
                ]} for instance in ("smf-one", "smf-two")
            ]}),
        })
        for features, expected in (((89,), "PFCP CP function"), ((None,), None), ((89, 43), None)):
            with self.subTest(features=features):
                packets = [association_setup(frame, feature) for frame, feature in enumerate(features, 1)]
                for row in self.decode(*packets, node_config=config):
                    source = row["source"]
                    self.assertEqual(source["reason"], "Conflicting node evidence")
                    self.assertEqual(source.get("role"), expected)
                    self.assertNotIn("declaration", source)
                    self.assertEqual(source["observedSocket"]["label"], "192.0.2.1:31001")
                    if expected:
                        self.assertEqual(source["status"], "observed")
                        self.assertEqual(source["evidence"]["basis"], "PFCP CP Function Features IE")
                        self.assertEqual(source["evidence"]["frame"], 1)

    def test_ngap_amf_requires_matching_handshakes_on_distinct_associations(self):
        def response(frame, *, association, peer_port, vlan=10, pointer="00", name="amf.example"):
            payload = f"""
              <field name="ngap.NGSetupResponse_element">
                <field name="ngap.AMFName" show="{name}"/>
                <field name="ngap.ServedGUAMIList" show="1">
                  <field name="ngap.ServedGUAMIItem_element">
                    <field name="ngap.gUAMI_element">
                      <field name="ngap.pLMNIdentity" value="99f907"/>
                      <field name="ngap.aMFRegionID" value="02"/>
                      <field name="ngap.aMFSetID" value="0040"/>
                      <field name="ngap.aMFPointer" value="{pointer}"/>
                    </field>
                  </field>
                </field>
              </field>"""
            return (packet(frame, "ngap", "NGSetupResponse", vlan=vlan, association=association)
                    .replace("initiatingMessagevalue", "successfulOutcome_value")
                    .replace("initiatingMessage", "successfulOutcome")
                    .replace("32002", str(peer_port))
                    .replace('<field name="ngap.NGSetupResponse_element"/>', payload))

        first = response(1, association="1", peer_port=32002)
        cases = (
            ("matching independent handshakes", {}, True),
            ("same association, different peer path", {"association": "1"}, False),
            ("different VLAN", {"vlan": 20}, False),
            ("conflicting GUAMI", {"pointer": "04"}, False),
            ("missing valid GUAMI", {"pointer": ""}, False),
        )
        for scenario, changes, merged in cases:
            with self.subTest(scenario=scenario):
                second = response(2, **({"association": "2", "peer_port": 32003} | changes))
                one, two = (row["source"] for row in self.decode(first, second))
                self.assertEqual(one["role"], "AMF")
                self.assertEqual(two["role"], "AMF")
                self.assertEqual(one["id"] == two["id"], merged)
                if merged:
                    self.assertEqual(one["evidence"]["peerFrame"], 2)
                    self.assertEqual(two["evidence"]["peerFrame"], 1)
                else:
                    self.assertNotIn("peerFrame", one["evidence"])
                    self.assertNotIn("peerFrame", two["evidence"])

    def test_role_evidence_stays_with_its_association_and_vlan(self):
        for protocol, setup, roles in (
            ("f1ap", "F1SetupRequest", ("gNB-DU", "gNB-CU")),
            ("e1ap", "BearerContextSetupRequest", ("gNB-CU-CP", "gNB-CU-UP")),
        ):
            with self.subTest(protocol=protocol):
                witness, same_path, other_vlan, other_association = self.decode(
                    packet(1, protocol, setup),
                    packet(2, protocol, "ErrorIndication"),
                    packet(3, protocol, "ErrorIndication", vlan=20),
                    packet(4, protocol, "ErrorIndication", association="2"),
                )
                for side, role, socket in zip(
                    ("source", "target"), roles, ("192.0.2.1:31001", "192.0.2.2:32002")
                ):
                    self.assertEqual(witness[side]["role"], role)
                    self.assertEqual(same_path[side]["id"], witness[side]["id"])
                    self.assertEqual(same_path[side]["role"], role)
                    for unbound in (other_vlan, other_association):
                        self.assertNotEqual(unbound[side]["id"], witness[side]["id"])
                        self.assertNotIn("role", unbound[side])
                        self.assertRegex(unbound[side]["label"], rf"^{re.escape(socket)}(?: \([0-9]+\))?$")
                        self.assertTrue(unbound[side]["evidence"]["fieldId"])

    def test_direct_pdu_retains_role_when_association_is_unavailable(self):
        row, = self.decode(packet(1, "f1ap", "F1SetupRequest", association="65535"))
        for side, role in (("source", "gNB-DU"), ("target", "gNB-CU")):
            self.assertEqual(row[side]["role"], role)
            self.assertEqual(row[side]["reason"], "SCTP association unavailable")
            self.assertTrue(row[side]["evidence"]["fieldId"])

    def test_conflicting_aliases_preserve_observed_sockets(self):
        config = parse_node_config({
            "filename": "hosts.txt",
            "text": "192.0.2.1:31001 RAN one\n192.0.2.1:31001 RAN two\n",
        })
        row, = self.decode(packet(1, "xnap", "XnSetupRequest"), node_config=config)
        source, target = row["source"], row["target"]
        self.assertEqual(source["reason"], "Conflicting node evidence")
        self.assertEqual(source["label"], "192.0.2.1:31001")
        self.assertEqual(target["label"], "192.0.2.2:32002")
        self.assertNotEqual(source["id"], target["id"])
        for node in (source, target):
            self.assertEqual(node["status"], "observed")
            self.assertTrue(node["evidence"]["fieldId"])
            self.assertNotIn("declaration", node)

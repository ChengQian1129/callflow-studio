"""Run the shared importer against synthetic, decoder-shaped PDML."""

from io import BytesIO
import json
from pathlib import Path
import re
from tempfile import TemporaryDirectory
import unittest

from utils.capture_import import decode_pdml
from utils.capture_participants import parse_node_config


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


class CaptureNodeTests(unittest.TestCase):
    def decode(self, *packets, node_config=None):
        source = BytesIO(("<pdml>" + "".join(packets) + "</pdml>").encode())
        with TemporaryDirectory() as directory:
            output = Path(directory)
            decode_pdml(source, output, node_config=node_config)
            index = json.loads((output / "index.json").read_bytes())
        return [row["nodeParticipants"] for row in index["messages"]]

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

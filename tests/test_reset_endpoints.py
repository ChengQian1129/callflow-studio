"""Verify role evidence and address fallback for NGAP and S1AP."""

from io import BytesIO
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from utils.capture_import import decode_pdml


def packet(protocol, message, frame, *, association="1", kind="initiatingMessage", malformed=False):
    error = '<proto name="_ws.malformed"/>' if malformed else ""
    value = "initiatingMessagevalue" if kind == "initiatingMessage" else kind + "_value"
    return f'''<packet>
      <proto name="frame"><field name="frame.number" show="{frame}"/></proto>
      <proto name="ip">
        <field name="ip.src" show="192.0.2.1"/>
        <field name="ip.dst" show="192.0.2.2"/>
      </proto>
      <proto name="sctp">
        <field name="sctp.srcport" show="41001"/>
        <field name="sctp.dstport" show="41002"/>
        <field name="sctp.assoc_index" show="{association}"/>
      </proto>
      <proto name="{protocol}"><field name="{protocol}.{protocol.upper()}_PDU">
        <field name="{protocol}.{kind}_element">
          <field name="{protocol}.{value}_element">
            <field name="{protocol}.{message}_element">{error}</field>
          </field>
        </field>
      </field></proto>
    </packet>'''


def decode(directory, *packets):
    pdml = "<pdml>" + "".join(packets) + "</pdml>"
    output = Path(directory)
    decode_pdml(BytesIO(pdml.encode()), output)
    return json.loads((output / "index.json").read_bytes())["messages"]


class AccessEndpointTests(unittest.TestCase):
    def test_undecoded_vlan_does_not_inherit_untagged_roles(self):
        for protocol, reset in (("ngap", "NGReset"), ("s1ap", "Reset")):
            with self.subTest(protocol=protocol), TemporaryDirectory() as directory:
                ambiguous = packet(protocol, reset, 2).replace(
                    '<proto name="ip">', '<proto name="vlan"/><proto name="ip">',
                )
                witness, observation = decode(directory, packet(protocol, "UplinkNASTransport", 1), ambiguous)
                for side, socket in (("source", "192.0.2.1:41001"), ("target", "192.0.2.2:41002")):
                    node = observation["nodeParticipants"][side]
                    self.assertIn("role", witness["nodeParticipants"][side])
                    self.assertEqual(node["label"], socket)
                    self.assertEqual(node["status"], "observed")
                    self.assertNotIn("role", node)

    def test_conflicting_association_indexes_do_not_inherit_roles(self):
        for protocol, reset in (("ngap", "NGReset"), ("s1ap", "Reset")):
            with self.subTest(protocol=protocol), TemporaryDirectory() as directory:
                ambiguous = packet(protocol, reset, 2).replace(
                    "</proto>\n      <proto name=\"" + protocol + "\"",
                    '<field name="sctp.assoc_index" show="2"/></proto>\n      <proto name="' + protocol + '"',
                )
                witness, observation = decode(directory, packet(protocol, "UplinkNASTransport", 1), ambiguous)
                for side, socket in (("source", "192.0.2.1:41001"), ("target", "192.0.2.2:41002")):
                    node = observation["nodeParticipants"][side]
                    self.assertIn("role", witness["nodeParticipants"][side])
                    self.assertNotEqual(node["id"], witness["nodeParticipants"][side]["id"])
                    self.assertEqual(node["label"], socket)
                    self.assertEqual(node["status"], "observed")
                    self.assertNotIn("role", node)

    def test_reset_preserves_observed_sockets_without_an_association(self):
        for protocol, message in (("ngap", "NGReset"), ("s1ap", "Reset")):
            with self.subTest(protocol=protocol), TemporaryDirectory() as directory:
                rows = decode(directory, packet(protocol, message, 1, association="65535"))
                row, = [item for item in rows if item["protocol"] == protocol.upper()]
                for side, socket in (("source", "192.0.2.1:41001"), ("target", "192.0.2.2:41002")):
                    node = row["nodeParticipants"][side]
                    self.assertEqual(row[side], socket)
                    self.assertEqual(node["label"], socket)
                    self.assertEqual(node["status"], "observed")
                    self.assertNotIn("role", node)
                    self.assertTrue(node["evidence"]["fieldId"])

    def test_bad_pdu_cannot_override_valid_association_roles(self):
        for protocol, roles in (("ngap", ("NG-RAN", "AMF")), ("s1ap", ("eNB", "MME"))):
            for invalid in ({"malformed": True}, {"kind": "successfulOutcome"}):
                with self.subTest(protocol=protocol, invalid=invalid), TemporaryDirectory() as directory:
                    rows = decode(
                        directory,
                        packet(protocol, "UplinkNASTransport", 1),
                        packet(protocol, "DownlinkNASTransport", 2, **invalid),
                    )
                    self.assertEqual(len(rows), 2)
                    for row in rows:
                        nodes = tuple(row["nodeParticipants"][side] for side in ("source", "target"))
                        self.assertEqual(tuple(node.get("role") for node in nodes), roles)
                        self.assertEqual(tuple(node["evidence"]["frame"] for node in nodes), (1, 1))

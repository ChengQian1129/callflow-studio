"""Verify the address fallback for Reset messages without role evidence."""

from io import BytesIO
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from utils.capture_import import decode_pdml


class ResetEndpointTests(unittest.TestCase):
    def test_reset_preserves_observed_sockets_without_an_association(self):
        for protocol, message in (("ngap", "NGReset"), ("s1ap", "Reset")):
            with self.subTest(protocol=protocol), TemporaryDirectory() as directory:
                pdml = f"""<pdml><packet>
                  <proto name="frame"><field name="frame.number" show="1"/></proto>
                  <proto name="ip">
                    <field name="ip.src" show="192.0.2.1"/>
                    <field name="ip.dst" show="192.0.2.2"/>
                  </proto>
                  <proto name="sctp">
                    <field name="sctp.srcport" show="41001"/>
                    <field name="sctp.dstport" show="41002"/>
                    <field name="sctp.assoc_index" show="65535"/>
                  </proto>
                  <proto name="{protocol}"><field name="{protocol}.{protocol.upper()}_PDU">
                    <field name="{protocol}.initiatingMessage_element">
                      <field name="{protocol}.initiatingMessagevalue_element">
                        <field name="{protocol}.{message}_element"/>
                      </field>
                    </field>
                  </field></proto>
                </packet></pdml>"""
                output = Path(directory)
                decode_pdml(BytesIO(pdml.encode()), output)
                rows = json.loads((output / "index.json").read_bytes())["messages"]
                row, = [item for item in rows if item["protocol"] == protocol.upper()]
                for side, socket in (("source", "192.0.2.1:41001"), ("target", "192.0.2.2:41002")):
                    node = row["nodeParticipants"][side]
                    self.assertEqual(row[side], socket)
                    self.assertEqual(node["label"], socket)
                    self.assertEqual(node["status"], "observed")
                    self.assertNotIn("role", node)
                    self.assertTrue(node["evidence"]["fieldId"])

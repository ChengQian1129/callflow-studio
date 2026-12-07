import io
import unittest

from utils.capture_import import RLS_PROFILE, _auto_decoder_probe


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

from copy import deepcopy
import unittest
from xml.etree.ElementTree import fromstring

from utils.capture_import_mtp3 import (
    has_competing_sccp_layout, limit_recovered_m2pa, m2pa_24bit_sccp_matches, without_m2pa_routing,
)


class M2paRoutingTests(unittest.TestCase):
    def test_verified_wire_boundaries_for_unitdata_and_extended_unitdata(self):
        packet = fromstring('''<packet>
          <proto name="m2pa"/>
          <proto name="mtp3">
            <field name=""><field name="mtp3.network_indicator" show="0x02"/></field>
            <field name="">
              <field name="mtp3.opc" pos="37" size="3" show="1" hide="yes"/>
              <field name="mtp3.dpc" pos="34" size="3" show="4098" hide="yes"/>
              <field name="mtp3.sls" pos="40" size="1" show="28"/>
            </field>
          </proto>
          <proto name="sccp">
            <field name="sccp.message_type" show="0x09"/>
            <field name="" value="8506"><field name="sccp.variant_specific"/></field>
          </proto>
          <proto name="gsm_map"/>
        </packet>''')
        routing = bytes.fromhex('830210000100001c')
        unitdata = bytes.fromhex('090003050702850602850701ab')
        extended = bytes.fromhex('11010e0406080902850602850701ab1004c17adfcc00')

        def read(data):
            payload = bytes.fromhex('01000b01') + (17 + len(routing) + len(data)).to_bytes(4, 'big')
            payload += bytes(9) + routing + data
            chunk = bytes.fromhex('0003') + (16 + len(payload)).to_bytes(2, 'big')
            return chunk + bytes(8) + bytes.fromhex('00000005') + payload

        for data in (unitdata, extended):
            with self.subTest(type=data[0]):
                candidate = deepcopy(packet)
                mtp3 = candidate.find('proto[@name="mtp3"]')
                sccp = candidate.find('proto[@name="sccp"]')
                sccp.find('field[@name="sccp.message_type"]').set('show', f'0x{data[0]:02x}')
                original = read(data)
                self.assertTrue(m2pa_24bit_sccp_matches(original, mtp3, sccp, 41, len(original)))
                self.assertFalse(has_competing_sccp_layout(original, 41, len(original)))
                controls = {
                    'incorrect PPID': (15, 2),
                    'incorrect length': (23, 0),
                    'wrong SCCP variable pointer': (44, 1),
                    'wrong routing source': (37, 2),
                }
                if data == extended:
                    controls['invalid optional pointer'] = (47, 6)
                    controls['missing terminator'] = (len(original) - 1, 1)
                    controls['truncated optional parameter'] = (len(original) - 6, 20)
                for label, (offset, value) in controls.items():
                    with self.subTest(label=label):
                        mutated = bytearray(original)
                        mutated[offset] = value
                        self.assertFalse(m2pa_24bit_sccp_matches(mutated, mtp3, sccp, 41, len(mutated)))

                source_code = mtp3.find('.//field[@name="mtp3.opc"]')
                # Keep the wide candidate consistent with the bytes while
                # leaving a valid shorter-layout SCCP type at each boundary.
                for offset in (38, 39):
                    competing = bytearray(original)
                    competing[offset] = 3
                    source_code.set('show', str(int.from_bytes(competing[37:40], 'little')))
                    self.assertTrue(m2pa_24bit_sccp_matches(competing, mtp3, sccp, 41, len(competing)))
                    self.assertTrue(has_competing_sccp_layout(competing, 41, len(competing)))
                    competing[offset] = 9
                    self.assertFalse(has_competing_sccp_layout(competing, 41, len(competing)))
                source_code.set('show', '1')

                limit_recovered_m2pa(candidate)
                self.assertIsNone(candidate.find('proto[@name="gsm_map"]'))
                self.assertIsNone(mtp3.find('.//field[@name="mtp3.sls"]'))
                self.assertIsNone(sccp.find('.//field[@name="sccp.variant_specific"]'))
                self.assertEqual(mtp3.find('field[@name="mtp3.opc"]').get('show'), '1')
                self.assertEqual(mtp3.find('field[@name="mtp3.dpc"]').get('show'), '4098')

        self.assertEqual([layer.get('name') for layer in without_m2pa_routing(packet)], ['m2pa'])

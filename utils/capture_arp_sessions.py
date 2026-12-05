"""Correlate captured Ethernet/IPv4 ARP exchanges without inferring cache state."""

from ipaddress import IPv4Address
import re


MAC = re.compile(r'(?:[0-9a-f]{2}:){5}[0-9a-f]{2}')
BROADCAST = 'ff:ff:ff:ff:ff:ff'
ZERO_MAC = '00:00:00:00:00:00'


class ArpSessions:
    type_count = 1

    def __init__(self):
        self.exchanges = []
        self.pending = {}

    def record(self, packet, observations, location):
        if len(observations) != 1 or len(packet.all.get('eth', ())) != 1:
            return

        def value(name):
            fields = packet.all.get(name, ())
            return fields[0].get('show', '').lower() if len(fields) == 1 else ''

        if value('arp.hw.type') != '1' or value('arp.proto.type') != '0x0800':
            return
        opcode = value('arp.opcode')
        src_mac, dst_mac = value('arp.src.hw_mac'), value('arp.dst.hw_mac')
        eth_src, eth_dst = value('eth.src'), value('eth.dst')
        if src_mac != eth_src or src_mac in (BROADCAST, ZERO_MAC) or not MAC.fullmatch(src_mac):
            return
        if not MAC.fullmatch(eth_dst):
            return
        try:
            src_ip = IPv4Address(value('arp.src.proto_ipv4'))
            dst_ip = IPv4Address(value('arp.dst.proto_ipv4'))
        except ValueError:
            return
        if not (int(src_ip) and int(dst_ip)) or src_ip == dst_ip:
            return

        tags = tuple(node.get('show') for node in packet.all.get('vlan.id', ()))
        scope = (location.get('sectionNumber'), location['interfaceId'], tags)
        event = observations[0]
        if opcode == '1':
            key = (scope, src_ip, dst_ip, src_mac)
            exchange = {'request': event, 'target': str(dst_ip), 'linkTarget': eth_dst}
            self.pending[key] = exchange
            self.exchanges.append(exchange)
        elif opcode == '2' and dst_mac == eth_dst:
            key = (scope, dst_ip, src_ip, dst_mac)
            exchange = self.pending.get(key)
            if exchange and exchange['linkTarget'] in (BROADCAST, src_mac):
                exchange['reply'] = event
                del self.pending[key]

    def results(self):
        sessions = []
        for exchange in self.exchanges:
            first, request = exchange['request']
            reply = exchange.get('reply')
            last, match = reply or exchange['request']
            ids = [first['id'], last['id']] if reply else [first['id']]
            results = {'success': {'messageId': last['id'], 'frame': match['frame'],
                                   'fieldId': match['fieldId'], 'sender': last['source'],
                                   'recipient': last['target'], 'status': 'ARP reply'}} if reply else {}
            sessions.append({
                'id': 'arp' + first['id'], 'kind': 'fxt', 'name': 'ARP resolution',
                'includedByTemplate': True, 'callId': exchange['target'],
                'caller': first['source'], 'callee': last['source'] if reply else first['target'],
                'firstFrame': request['frame'], 'lastFrame': match['frame'],
                'startTime': first['timestamp'], 'endTime': last['timestamp'],
                'outcome': 'success' if reply else 'incomplete',
                'reason': 'Matching ARP reply observed' if reply else 'No matching ARP reply observed',
                'messageIds': ids, 'messageCount': len(ids), 'results': results, 'branches': [],
            })
        return sessions

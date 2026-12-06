"""Callflow-maintained capture profiles and their persisted rule definitions."""
import hashlib
import json
import re

from utils.capture_fxt_rules import AnalysisProgram, Extraction, NativeRule, Parameter, _pattern
from utils.capture_ftp_presentation import COMMAND_FIELDS, REPLY_FIELDS


PROFILES = {
    'arp-resolution': {
        'label': 'ARP address resolution',
        'participants': 'ethernet-arp',
        'sessionModel': 'arp-resolution',
        'rules': [
            ['arp.opcode', ['arp.src.hw_mac', 'arp.src.proto_ipv4', 'arp.dst.proto_ipv4', 'arp.dst.hw_mac']],
        ],
    },
    'ims': {
        'label': 'IMS call signaling',
        'rules': [
            ['sip.Method', ['sip.Call-ID', 'sip.CSeq', 'sip.from.addr', 'sip.to.addr']],
            ['sip.Status-Code', ['sip.Reason-Phrase', 'sip.Call-ID', 'sip.CSeq', 'sip.Via']],
        ],
    },
    '5gc-access': {
        'label': '5GC access and registration',
        'rules': [
            ['ngap.procedureCode', ['ngap.RAN_UE_NGAP_ID', 'ngap.AMF_UE_NGAP_ID']],
            ['nas-5gs.mm.message_type', ['nas-5gs.mm.5gmm_cause', 'nas-5gs.mm.5gs_reg_type']],
            ['nas-5gs.sm.message_type', ['nas-5gs.sm.5gsm_cause']],
        ],
    },
    'ftp-control': {
        'label': 'FTP control and data exchanges',
        'sessionModel': 'ftp-with-transport',
        'presentation': 'ftp-command-and-reply-v1',
        'tcpDiagnostics': 'tcp-analysis-v2',
        'rules': [
            ['ftp.request.command', [*COMMAND_FIELDS, 'tcp.stream', 'tcp.srcport', 'tcp.dstport']],
            ['ftp.response.code', [*REPLY_FIELDS, 'tcp.stream', 'tcp.srcport', 'tcp.dstport']],
            ['ftp-data.command', ['ftp-data.setup-frame', 'ftp-data.command-frame',
                                  'ftp-data.current-working-directory', 'tcp.stream']],
        ],
    },
    'tcp-diagnostics': {
        'label': 'TCP diagnostics',
        'tcpDiagnostics': 'tcp-analysis-v2',
        'rules': [],
    },
    'tls-alerts': {
        'label': 'TLS alert observations',
        'presentation': 'tls-alert-v1',
        'rules': [['tls.alert_message.desc', ['tls.alert_message.level']]],
    },
    'telnet-terminal': {
        'label': 'Telnet and TN5250',
        'presentation': 'telnet-terminal-v1',
        'rules': [
            ['telnet.cmd', ['telnet.subcmd', 'telnet.string_subopt.value', 'telnet.option_data']],
            ['tn5250.operation_code', ['tn5250.escape_code']],
        ],
    },
    'nr-radio': {
        'label': 'NR radio and bearer observations',
        'rules': [
            ['mac-nr.direction', ['mac-nr.rnti', 'mac-nr.rnti-type']],
            ['nr-rrc.c1', []],
            ['rlc-nr.am.sn', ['rlc-nr.bearer-type', 'rlc-nr.bearer-id', 'rlc-nr.direction']],
            ['rlc-nr.um.sn', ['rlc-nr.bearer-type', 'rlc-nr.bearer-id', 'rlc-nr.direction']],
            ['rlc-nr.am.ack-sn', ['rlc-nr.bearer-type', 'rlc-nr.bearer-id', 'rlc-nr.direction']],
            ['pdcp-nr.seq-num', ['pdcp-nr.plane', 'pdcp-nr.bearer-id', 'pdcp-nr.direction']],
        ],
    },
    'postgres-control': {
        'label': 'PostgreSQL control and query lifecycle',
        'rules': [
            ['pgsql.type', ['pgsql.code', 'pgsql.severity', 'pgsql.status'],
             ['Startup message', 'Authentication request', 'Query', 'Parse', 'Bind', 'Execute', 'Sync',
              'Command completion', 'Error', 'Notice', 'Ready for query', 'Termination']],
        ],
    },
    'lte-access': {
        'label': 'LTE access and radio observations',
        'rules': [
            ['s1ap.procedureCode', ['s1ap.ENB_UE_S1AP_ID', 's1ap.MME_UE_S1AP_ID']],
            ['nas-eps.nas_msg_emm_type', ['nas-eps.security_header_type']],
            ['nas-eps.nas_msg_esm_type', []],
            ['mac-lte.direction', ['mac-lte.rnti', 'mac-lte.rnti-type']],
            ['lte-rrc.c1', []],
        ],
    },
    'dhcp-lease': {
        'label': 'DHCP lease exchanges',
        'rules': [
            ['dhcp.option.dhcp', ['dhcp.id', 'dhcp.hw.mac_addr', 'dhcp.ip.your', 'dhcp.option.dhcp_server_id']],
        ],
    },
    'bluetooth-control': {
        'label': 'Bluetooth HCI and L2CAP control',
        'participants': 'bluetooth-hci',
        'sessionModel': 'bluetooth-hci',
        'rules': [
            ['bthci_cmd.opcode', ['bthci_cmd.bd_addr', 'bthci_cmd.connection_handle']],
            ['bthci_evt.code', ['bthci_evt.status', 'bthci_evt.opcode', 'bthci_evt.bd_addr',
                               'bthci_evt.connection_handle', 'bthci_evt.reason', 'bthci_evt.remote_name']],
            ['btl2cap.cmd_code', ['btl2cap.cmd_ident', 'btl2cap.cid']],
            ['bthci_acl.chandle', ['bthci_acl.src.bd_addr', 'bthci_acl.dst.bd_addr']],
        ],
    },
    'camel-dialog': {
        'label': 'CAMEL dialog observations',
        'participants': 'camel-point-code',
        'sessionModel': 'camel-tcap',
        'rules': [
            ['camel.local', ['camel.eventTypeBCSM', 'camel.cause_indicator', 'camel.serviceKey']],
            ['tcap.end_element', []],
            ['tcap.abort_element', []],
        ],
    },
}


def available_analysis_profiles():
    return [{'id': identity, 'label': profile['label']} for identity, profile in PROFILES.items()]


def snapshot_analysis_profile(identity, *, ftp_control_port=None):
    if ftp_control_port is not None and (identity != 'ftp-control'
            or type(ftp_control_port) is not int or not 1 <= ftp_control_port <= 65535):
        raise ValueError('The FTP analysis profile requires a TCP port from 1 to 65535.')
    if identity is None:
        return None
    if not isinstance(identity, str) or identity not in PROFILES:
        raise ValueError('Select a supported analysis profile.')
    data = {'id': identity, **PROFILES[identity]}
    if ftp_control_port is not None:
        data['ftpControlPort'] = ftp_control_port
    raw = json.dumps(data, sort_keys=True, separators=(',', ':')).encode('utf-8')
    return {**data, 'sha256': hashlib.sha256(raw).hexdigest()}


def analysis_decoder_arguments(profile):
    port = (profile or {}).get('ftpControlPort')
    if port is None:
        return ()
    if profile.get('id') != 'ftp-control' or type(port) is not int or not 1 <= port <= 65535:
        raise ValueError('The recorded FTP control port is invalid.')
    return ('-d', f'tcp.port=={port},ftp')


def profile_program(profile):
    def selector(name, brief=False):
        return Extraction(name, brief, None, None, 0)
    rules = []
    for index, (opcode, fields, *filters) in enumerate(profile['rules'], 1):
        extraction = selector(opcode)
        if filters:
            accept = filters[0]
            # Persisted jobs can still carry the original regex definition.
            extraction = (Extraction(opcode, True, _pattern(accept), None, 0) if isinstance(accept, str)
                          else Extraction(opcode, True, None, None, 0, frozenset(accept)))
        rules.append(NativeRule(index, extraction, tuple(Parameter(selector(field), None, False) for field in fields)))
    return AnalysisProgram(rules, multi_match=True)


def observed_participants(profile, packet, protocol):
    """Return scoped participant identities and the decoder fields that identify them."""
    def unique(name):
        nodes = packet.all.get(name, ())
        return (nodes[0].get('show'), nodes[0]) if len(nodes) == 1 else (None, None)

    mode = profile.get('participants')
    if mode == 'ethernet-arp' and protocol == 'arp' and len(packet.all.get('eth', ())) == 1:
        source, source_field = unique('eth.src')
        target, target_field = unique('eth.dst')
        if source and target:
            label = 'Ethernet broadcast' if target == 'ff:ff:ff:ff:ff:ff' else target
            return ('Ethernet', ((source, source, source_field), (target, label, target_field)))
    if mode == 'camel-point-code' and protocol in ('camel', 'tcap'):
        source, source_field = unique('mtp3.opc')
        target, target_field = unique('mtp3.dpc')
        if source and target and source.isdecimal() and target.isdecimal():
            return ('MTP3', ((source, f'Point code {source}', source_field),
                             (target, f'Point code {target}', target_field)))
    return None


def bluetooth_participants(packet, protocol):
    directions = [*packet.all.get('hci_h4.direction', ()), *packet.all.get('hci_h1.direction', ())]
    if len(directions) != 1:
        return None
    witness, = directions
    direction = witness.get('show')
    if direction not in ('0', '1', '0x00', '0x01'):
        return None
    outbound = direction in ('0', '0x00')
    host = ('host', 'Host', witness)
    if protocol in ('bthci_cmd', 'bthci_evt'):
        if outbound != (protocol == 'bthci_cmd'):
            return None
        peer = ('controller', 'Controller', witness)
    elif protocol in ('btl2cap', 'bthci_acl'):
        if len(packet.all.get('bthci_acl', ())) != 1:
            return None
        side = 'dst' if outbound else 'src'
        addresses = packet.all.get(f'bthci_acl.{side}.bd_addr', ())
        peer = None
        if len(addresses) == 1:
            address_field, = addresses
            address = address_field.get('show', '').lower()
            if re.fullmatch(r'(?:[0-9a-f]{2}:){5}[0-9a-f]{2}', address) and address != '00:00:00:00:00:00':
                peer = (address, f'Remote {address}', address_field)
    else:
        return None
    return ('Bluetooth', (host, peer) if outbound else (peer, host))

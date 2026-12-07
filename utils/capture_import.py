"""Private capture assets and source-preserving Build projection.

Decoder output and original bytes remain separate from the user's authored
sequence. The importer projects observations and their capture-local roles.
"""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, ExitStack, suppress
from decimal import Decimal, InvalidOperation
from errno import ENOSPC
import gzip
import hashlib
from io import BufferedWriter
from ipaddress import IPv4Address
import json
import logging
import os
from pathlib import Path
import re
import shutil
import subprocess
import struct
import threading
import time
import uuid
import xml.etree.ElementTree as ET

from lab_capture import field, fields, message_label, RRC_MESSAGE_NAMES, LTE_RRC_MESSAGE_NAMES
from scripts.pdml_carrier import carrier_metadata, physical_carrier, gtpu_payload_layers, without_ipv4_decode_stub
from utils.capture_analysis_profiles import (
    analysis_decoder_arguments, bluetooth_participants, observed_participants, profile_program, snapshot_analysis_profile,
)
from utils.capture_arp_sessions import ArpSessions
from utils.capture_bluetooth_sessions import BluetoothSessions
from utils.capture_camel_sessions import CamelSessions
from utils.capture_filesystem import capture_root, decoder_path
from utils.capture_ftp_presentation import present_ftp_match
from utils.capture_ftp_sessions import (
    build_ftp_sessions, build_ftp_transport_sessions, correlate_ftp_sessions, ftp_data_connection_keys,
    record_ftp_observation, tcp_transport_events,
)
from utils.capture_tcp_diagnostics import (
    SYN_ACK_FIELDS, SYN_FIELDS, project_tcp_diagnostic, project_tcp_parameters, tcp_context,
)
from utils.capture_fxt import fxt_field_ids, parse_fxt
from utils.capture_fxt_rules import FxtEvaluationError, PacketFields
from utils.capture_fxt_sessions import TemplateSessions
from utils.capture_import_index import (
    INDEX_FILENAME, matching_ids, matching_sip_session, message_page, open_browse_index, review_rows, selected_rows, write_browse_index,
    session_page,
)
from utils.capture_import_nr import (
    NR_RADIO_ENCAPSULATION, NR_RADIO_OPTIONS, NR_RADIO_PROFILE, bearer_observation, is_bearer_pdu,
    nr_radio_envelope, nr_radio_observation,
)
from pcapng.exceptions import PcapngLoadError

from utils.capture_import_mtp3 import (
    has_competing_sccp_layout, limit_recovered_m2pa, m2pa_24bit_sccp_matches, without_m2pa_routing,
)
from utils.capture_import_n3 import gtpu_teid
from utils.capture_import_pfcp import NODE_ID_MESSAGE_TYPES, collect_pfcp, pfcp_role_witnesses
from utils.capture_import_rls import nas_relay_payload, rls_observation
from utils.capture_import_sip import (
    collect_sip, label_sip_participants, link_sip_transactions, scope_sip_vlans, sip_message_sockets,
)
from utils.capture_import_sessions import build_sip_sessions
from utils.capture_job_locks import job_lock, try_lock
from utils.capture_participants import (
    GTPV2_SCOPED_MESSAGES,
    bundled_ss7_carriers, diameter_peer_message,
    ethernet_participants, f1u_observation, gtpv2_control_header, gtpv2_control_role,
    icmp_participants, icmp_query_observation, icmp_quoted_endpoints,
    ip_control_participants, link_icmp_queries, link_sctp_address_changes,
    ngap_amf_identity, ngap_n3_observation, ngap_nas_relay, ngap_roles, observed_transport_sockets, parse_node_config, resolve_participants, s1ap_roles,
    ran_peer_procedure_roles, split_ran_roles, ss7_message_carrier, ss7_point_codes, vxlan_context, vxlan_participants,
    ran_setup_observation, xn_handover_observation, zigbee_participants,
)
from utils.capture_rotation import (
    MAX_CAPTURE_PACKETS, MAX_ROTATION_PARTS, capture_name, mergecap_path,
    capture_packets, pcapng_sections, rotation_frame_sources, stage_rotation,
)


logger = logging.getLogger(__name__)


PROTOCOLS = {
    'ngap': 'NGAP', 's1ap': 'S1AP', 'xnap': 'XNAP', 'x2ap': 'X2AP',
    'f1ap': 'F1AP', 'e1ap': 'E1AP', 'nr-rrc': 'RRC', 'lte-rrc': 'RRC',
    'nas-5gs': 'NAS-5GS', 'nas-eps': 'NAS-EPS', 'pfcp': 'PFCP',
    'gtpv2': 'GTPv2-C', 'gtp': 'GTP-U', 'diameter': 'DIAMETER',
    'sip': 'SIP', 'sgsap': 'SGsAP', 'gsm_map': 'MAP', 'http': 'HTTP', 'http2': 'HTTP2',
    'ansi_map': 'ANSI MAP', 'sccp': 'SCCP', 'isup': 'ISUP', 'mtp3mg': 'MTP3 Management',
    'm2pa': 'M2PA', 'm2ua': 'M2UA', 'm3ua': 'M3UA',
    'icmp': 'ICMP', 'icmpv6': 'ICMPv6', 'igmp': 'IGMP', 'pim': 'PIM', 'vrrp': 'VRRP',
    'vxlan': 'VXLAN', 'lldp': 'LLDP', 'cdp': 'CDP', 'arp': 'ARP',
    'sctp': 'SCTP', 'wpan': 'IEEE 802.15.4', 'zbee_nwk': 'Zigbee NWK', 'zbee_aps': 'Zigbee APS',
}
BLUETOOTH_PROTOCOLS = {'bthci_cmd': 'BTHCI_CMD', 'bthci_evt': 'BTHCI_EVT',
                       'bthci_acl': 'BTHCI_ACL', 'btl2cap': 'BTL2CAP'}
SS7_MESSAGES = {'gsm_map', 'ansi_map', 'sccp', 'isup', 'mtp3mg'}
SCTP_ADAPTATION_PPIDS = {'m2pa': '5', 'm2ua': '2', 'm3ua': '3'}
M3UA_PPID0_PROFILE = 'm3ua-sctp-ppi0'
MTP3_JAPAN_PROFILE = 'mtp3-japan'
MTP3_ANSI_PROFILE = 'mtp3-ansi'
M2UA_MESSAGE_NAMES = {
    '0': ('ERR', 'NTFY'),
    '3': ('', 'ASP UP', 'ASP DOWN', 'HEARTBEAT', 'ASP UP ACK', 'ASP DOWN ACK', 'HEARTBEAT ACK'),
    '4': ('', 'ASP ACTIVE', 'ASP INACTIVE', 'ASP ACTIVE ACK', 'ASP INACTIVE ACK'),
    '6': ('', 'DATA', 'ESTABLISH REQUEST', 'ESTABLISH CONFIRM', 'RELEASE REQUEST', 'RELEASE CONFIRM',
          'RELEASE INDICATION', 'STATE REQUEST', 'STATE CONFIRM', 'STATE INDICATION',
          'DATA RETRIEVAL REQUEST', 'DATA RETRIEVAL CONFIRM', 'DATA RETRIEVAL INDICATION',
          'DATA RETRIEVAL COMPLETE INDICATION', 'CONGESTION INDICATION', 'DATA ACKNOWLEDGE'),
    '10': ('', 'REG REQ', 'REG RSP', 'DEREG REQ', 'DEREG RSP'),
}
M3UA_MESSAGE_NAMES = {
    '0': ('ERR', 'NTFY'),
    '1': ('', 'DATA'),
    '2': ('', 'DUNA', 'DAVA', 'DAUD', 'SCON', 'DUPU', 'DRST'),
    '3': ('', 'ASP UP', 'ASP DOWN', 'HEARTBEAT', 'ASP UP ACK', 'ASP DOWN ACK', 'HEARTBEAT ACK'),
    '4': ('', 'ASP ACTIVE', 'ASP INACTIVE', 'ASP ACTIVE ACK', 'ASP INACTIVE ACK'),
    '9': ('', 'REG REQ', 'REG RSP', 'DEREG REQ', 'DEREG RSP'),
}
SCTP_ADDRESS_CHUNKS = {'193': 'SCTP ASCONF', '128': 'SCTP ASCONF ACK'}
SCTP_CONTROL_CHUNKS = {
    '1': 'SCTP INIT', '2': 'SCTP INIT ACK', '4': 'SCTP HEARTBEAT', '5': 'SCTP HEARTBEAT ACK',
    '6': 'SCTP ABORT', '7': 'SCTP SHUTDOWN', '8': 'SCTP SHUTDOWN ACK', '9': 'SCTP ERROR',
    '10': 'SCTP COOKIE ECHO', '11': 'SCTP COOKIE ACK', '14': 'SCTP SHUTDOWN COMPLETE',
}
ACTIVE = {'queued', 'decoding'}
AWAITING_UPLOAD = 'awaiting_upload'
IDENTITY = re.compile(r'^[0-9a-f]{32}$')
UPLOAD_FILE = re.compile(r'^upload-[0-9a-f]{32}$')
ROTATION_DIRECTORY = re.compile(r'^rotation-[0-9a-f]{32}$')
DECODE_DIRECTORY = re.compile(r'^decoded-[0-9a-f]{32}$')
MESSAGE_ID = re.compile(r'^f[0-9]+p[0-9]+$|^h[0-9]+$')
SESSION_ID = re.compile(r'(?:(?:arp)?f[0-9]+p[0-9]+|h[0-9]+|fxt[0-9]+|camel[0-9]+|bluetooth[0-9]+|ftp(?:control|tcp)?f[0-9]+p[0-9]+)')
RLS_PROFILE = 'ueransim-rls'
RLS_DISSECTOR = Path(__file__).resolve().parents[1] / 'ueransim_rls.lua'
RAW_NGAP_PROFILE = 'ngap-dlt152'
RAW_NGAP_PREFERENCE = 'uat:user_dlts:"User 5 (DLT=152)","ngap","0","","0",""'
# Wireshark reports WTAP_ENCAP_USER5 as 50 in the decoded frame metadata.
S1AP_ENCAPSULATION = '48'
S1AP_PROFILE = 's1ap-dlt150'
USER5_ENCAPSULATION = '50'
USER6_ENCAPSULATION = '51'
USER7_ENCAPSULATION = '52'
USER9_ENCAPSULATION = '54'
F1U_PROFILE = 'f1u-dlt156'
DIAMETER_TCP_PROFILE = 'diameter-tcp'
DECODER_PROFILES = {
    DIAMETER_TCP_PROFILE: ('diameter', ('--enable-heuristic', 'diameter_tcp')),
    RLS_PROFILE: ('ueransim_rls', ['-X', f'lua_script:{RLS_DISSECTOR}']),
    RAW_NGAP_PROFILE: ('ngap', ['-o', RAW_NGAP_PREFERENCE]),
    NR_RADIO_PROFILE: ('nr-rrc', NR_RADIO_OPTIONS),
    'nas-eps-dlt148': ('nas-eps', ('-o', 'uat:user_dlts:"User 1 (DLT=148)","nas-eps","0","","0",""')),
    'lte-radio-dlt149': ('mac-lte', (
        '-o', 'uat:user_dlts:"User 2 (DLT=149)","udp","0","","0",""',
        '--enable-heuristic', 'mac_lte_udp', '--enable-heuristic', 'rlc_lte_udp',
        '--enable-heuristic', 'pdcp_lte_udp')),
    S1AP_PROFILE: ('s1ap', ('-o', 'uat:user_dlts:"User 3 (DLT=150)","s1ap","0","","0",""')),
    'e1ap-dlt153': ('e1ap', ('-o', 'uat:user_dlts:"User 6 (DLT=153)","e1ap","0","","0",""')),
    'f1ap-dlt154': ('f1ap', ('-o', 'uat:user_dlts:"User 7 (DLT=154)","f1ap","0","","0",""')),
    'x2ap-sctp-ppi0': ('x2ap', ('-d', 'sctp.ppi==0,x2ap')),
    M3UA_PPID0_PROFILE: ('m3ua', ('-d', 'sctp.ppi==0,m3ua')),
    MTP3_JAPAN_PROFILE: ('mtp3', ('-o', 'mtp3.standard:Japan')),
    MTP3_ANSI_PROFILE: ('mtp3', ('-o', 'mtp3.standard:ANSI')),
    F1U_PROFILE: ('gtp', ('-o', 'uat:user_dlts:"User 9 (DLT=156)","gtp","0","","0",""')),
}
BARE_SPLIT_RAN_ENCAPSULATIONS = {'e1ap': USER6_ENCAPSULATION, 'f1ap': USER7_ENCAPSULATION}
BASE_PREFERENCES = ('tcp.desegment_tcp_streams:TRUE', 'sctp.reassembly:TRUE')
SCTP_ASSOCIATION_PREFERENCE = 'sctp.association_index:TRUE'
# Wireshark v4.6.9, include/ws_exit_codes.h. PDML is printed to stdout.
TSHARK_OUTPUT_ERRORS = (15, 16)
DECODE_STORAGE_ERROR = 'The decoded capture could not be written. Free up disk space or check the workspace, then retry decoding.'


class CaptureImportError(ValueError):
    pass


class CaptureQueueFull(CaptureImportError):
    pass


class CaptureSourceUnavailable(CaptureImportError):
    def __init__(self):
        super().__init__('The original capture could not be verified. Select the file again.')


def capture_format(header: bytes) -> str:
    if header[:4] in (b'\xd4\xc3\xb2\xa1', b'\xa1\xb2\xc3\xd4',
                      b'\x4d\x3c\xb2\xa1', b'\xa1\xb2\x3c\x4d'):
        return 'pcap'
    if header[:4] == b'\x0a\x0d\x0d\x0a':
        return 'pcapng'
    raise CaptureImportError('Select a classic PCAP or PCAPNG file.')


def ie_tree(element, identity, node_ids=None):
    """Keep the complete decoded subtree; reject resource excess, never omit it."""
    root = {}
    stack = [(element, root, identity, 0)]
    count = 0
    while stack:
        source, node, node_id, depth = stack.pop()
        if node_ids is not None:
            node_ids[source] = node_id
        count += 1
        if depth > 200 or count > 250_000:
            raise CaptureImportError('A decoded message exceeds the supported field-tree size; no truncated draft was created.')
        name = source.get('name') or source.tag
        node.update(id=node_id, label=source.get('showname') or source.get('show') or name,
                    description=f"Decoded field: {name}; decoder position={source.get('pos', '?')}; "
                                f"size={source.get('size', '?')}" +
                                ('; raw hex=' + source.get('value') if source.get('value') else ''))
        children = list(source)
        if children:
            nodes = [{} for _ in children]
            node.update(type='container', isExpanded=depth < 2, children=nodes)
            stack.extend((child, nodes[i], f'{node_id}.{i}', depth + 1)
                         for i, child in reversed(list(enumerate(children))))
        else:
            node.update(type='leaf', valueType='text', value=source.get('show') or source.get('value') or '',
                        isReadOnly=True)
    return root


def _label(proto):
    name = proto.get('name', '')
    if name == 'arp':
        opcode = field(proto, 'arp.opcode')
        if opcode in ('1', '2'):
            is_request = opcode == '1'
            label = 'ARP Request' if is_request else 'ARP Reply'
            addresses = fields(proto, 'arp.dst.proto_ipv4' if is_request else 'arp.src.proto_ipv4')
            if len(addresses) == 1:
                try:
                    return f'{label} · {IPv4Address(addresses[0].get("show", ""))}'
                except ValueError:
                    pass
            return label
    if name == 'sctp':
        types = [node.get('show') for node in proto.findall(
            'field[@name="sctp.chunk"]/field[@name="sctp.chunk_type"]')]
        names = SCTP_ADDRESS_CHUNKS | SCTP_CONTROL_CHUNKS
        return ' / '.join(dict.fromkeys(names[kind] for kind in types if kind in names))
    if name == 'm2pa':
        if field(proto, 'm2pa.type') == '1':
            return 'M2PA User Data ACK' if field(proto, 'm2pa.length') == '16' else 'M2PA User Data'
        status = message_label(proto, ['m2pa.status'], '').removeprefix('Link Status: ')
        return f'M2PA Link Status · {status}' if status else 'M2PA Link Status'
    if name in ('m2ua', 'm3ua'):
        lookup = M2UA_MESSAGE_NAMES if name == 'm2ua' else M3UA_MESSAGE_NAMES
        names = lookup.get(field(proto, name + '.message_class'), ())
        kind = field(proto, name + '.message_type')
        if re.fullmatch(r'[0-9]{1,3}', kind) and int(kind) < len(names) and names[int(kind)]:
            return name.upper() + ' ' + names[int(kind)]
        return ''
    if name == 'pim':
        version = field(proto, 'pim.version')
        heading = f'PIMv{version}' if version in ('1', '2') else 'PIM'
        discriminator = 'pim.code' if version == '1' else 'pim.type'
        label = message_label(proto, [discriminator], '')
        return f'{heading} {label.split(": ", 1)[-1]}' if label else heading
    if name == 'vrrp':
        version = field(proto, 'vrrp.version')
        if version not in ('2', '3') or field(proto, 'vrrp.type') != '1':
            return 'VRRP'
        label = f'VRRPv{version} Advertisement'
        router_id = field(proto, 'vrrp.virt_rtr_id')
        if re.fullmatch(r'[0-9]{1,3}', router_id) and 1 <= int(router_id) <= 255:
            label += f' · VRID {router_id}'
        if field(proto, 'vrrp.prio') == '0':
            label += ' · Priority 0'
        return label
    if name == 'ansi_map':
        operation = next((node for node in proto if node.get('name', '').endswith('_element')), None)
        return (operation.get('showname') or 'ANSI MAP component') if operation is not None else 'ANSI MAP component'
    if name == 'gsm_map':
        components = fields(proto, 'gsm_map.old.Component')
        operations = fields(proto, 'gsm_old.localValue')
        if len(components) == len(operations) == 1:
            component, operation = components[0].get('show'), operations[0].get('show')
            label = {('1', '44'): 'MAP MT-ForwardSM request',
                     ('2', '44'): 'MAP MT-ForwardSM completed',
                     ('1', '64'): 'MAP AlertSC request'}.get((component, operation))
            if label:
                return label
        return 'MAP component'
    if name in ('nas-5gs', 'nas-eps'):
        if field(proto, name + '.security_header_type') in ('2', '4', '0x2', '0x4', '0x02', '0x04'):
            return 'Security-protected NAS (payload undecoded)'
        return message_label(proto, [name + suffix for suffix in (
            '.mm.message_type', '.sm.message_type', '.nas_msg_emm_type', '.nas_msg_esm_type')],
            'Security-protected NAS (payload undecoded)')
    if name in ('nr-rrc', 'lte-rrc'):
        labels = RRC_MESSAGE_NAMES if name == 'nr-rrc' else LTE_RRC_MESSAGE_NAMES
        return next((label for key, label in labels.items() if fields(proto, name + '.' + key + '_element')),
                    proto.get('showname') or name.upper())
    selectors = {'pfcp': ['pfcp.msg_type'], 'gtpv2': ['gtpv2.message_type'],
                 'gtp': ['gtp.message'], 'diameter': ['diameter.cmd.code'],
                 'sip': ['sip.Method', 'sip.Status-Line'],
                 'icmp': ['icmp.type'], 'icmpv6': ['icmpv6.type'], 'igmp': ['igmp.type'], 'arp': ['arp.opcode'],
                 'vxlan': ['vxlan.vni'],
                 'wpan': ['wpan.cmd', 'wpan.frame_type'],
                 'bthci_cmd': ['bthci_cmd.opcode'], 'bthci_evt': ['bthci_evt.code'],
                 'btl2cap': ['btl2cap.cmd_code'],
                 'zbee_nwk': ['zbee_nwk.cmd.id', 'zbee_nwk.frame_type'],
                 'zbee_aps': ['zbee_aps.cmd.id', 'zbee_aps.type'],
                 'http': ['http.request.method', 'http.response.code']}
    if name in selectors:
        label = message_label(proto, selectors[name], proto.get('showname') or name.upper())
        if name == 'diameter':
            label += ' Request' if field(proto, 'diameter.flags.request') in ('1', 'True') else ' Answer'
        if name == 'igmp':
            label = label.removeprefix('Type: ')
            if (version := field(proto, 'igmp.version')) in ('1', '2', '3'):
                label = f'IGMPv{version} {label}'
        return label
    ignored = {'S1AP_PDU', 'NGAP_PDU', 'X2AP_PDU', 'XnAP_PDU', 'XNAP_PDU', 'F1AP_PDU',
               'initiatingMessage', 'successfulOutcome', 'unsuccessfulOutcome', 'value',
               'protocolIEs', 'ProtocolIE_Field', 'privateIEs', 'criticality'}
    ignored_normalized = {item.replace('_', '').lower() for item in ignored} | {
               'initiatingmessagevalue', 'successfuloutcomevalue', 'unsuccessfuloutcomevalue', 'e1appdu'}
    return next((node.get('name')[len(name) + 1:-8] for node in proto.iter('field')
                 if node.get('name', '').startswith(name + '.') and node.get('name', '').endswith('_element')
                 and node.get('name')[len(name) + 1:-8].replace('_', '').lower() not in ignored_normalized),
                proto.get('showname') or name.upper())


def _json_chunks(encoder, value):
    if value.keys() != {'fields'}:
        yield from encoder.iterencode(value)
        return
    # Encode one frame at a time and keep the message's cumulative byte limit.
    yield '{"fields":['
    for index, tree in enumerate(value['fields']):
        if index:
            yield ','
        yield encoder.encode(tree)
    yield ']}'


def _replace_record(source, destination):
    for attempt in range(7):
        try:
            os.replace(source, destination)
            return
        except PermissionError as error:
            # Windows readers can briefly hold the old job record open.
            if destination.name != 'job.json' or getattr(error, 'winerror', None) not in (5, 32) or attempt == 6:
                raise
            time.sleep(.01 * (attempt + 1))


def _json_write(path, value, max_bytes=None, *, unpublished=False):
    temp = path if unpublished else path.with_name(path.name + '.' + uuid.uuid4().hex + '.tmp')
    size = 0
    complete = False
    try:
        with temp.open('wb') as raw, ExitStack() as encoders:
            stream = raw
            if path.suffix == '.gz':
                compressed = gzip.GzipFile(filename='', mode='wb', compresslevel=1, fileobj=raw, mtime=0)
                stream = encoders.enter_context(BufferedWriter(compressed))
            encoder = json.JSONEncoder(ensure_ascii=False, separators=(',', ':'))
            for part in _json_chunks(encoder, value):
                chunk = part.encode('utf-8')
                size += len(chunk)
                if max_bytes is not None and size > max_bytes:
                    raise CaptureImportError('Decoded details exceed the supported import size; no truncated draft was created.')
                stream.write(chunk)
        if unpublished:
            complete = True
            return size
        _replace_record(temp, path)
        return size
    finally:
        if not complete:
            temp.unlink(missing_ok=True)


def _link_http2_exchanges(groups):
    for (scope, connection, stream, source, target), reply in groups.items():
        response = reply['meta']
        if (not connection or source == target or response['http']['kind'] != 'response'
                or response['transport'] != 'TCP'
                or not all(response[field] for field in ('src', 'src_port', 'dst', 'dst_port'))):
            continue
        request = groups.get((scope, connection, stream, target, source))
        if not request or request['meta']['http']['kind'] != 'request':
            continue
        # Bind the final response to its decoded request header, not to a
        # transport segment that only contributed to the reassembled message.
        if len(request['request_frames']) != 1 or len(reply['final_headers']) != 1:
            continue
        request_frame, = request['request_frames']
        response_frame, response_status, references = next(iter(reply['final_headers']))
        if (request_frame >= response_frame or references != (str(request_frame),)
                or response_status != response['http'].get('status')):
            continue
        sent = request['meta']
        sent['relayEvidence'] = {'responseId': response['id']}
        response['relayEvidence'] = {'requestId': sent['id']}


def decode_pdml(path: Path, directory: Path, cancelled=lambda: False, *, decoder_profile='default',
                max_details=512 * 1024 * 1024, compress_details=False, timing_mark=None,
                unpublished_details=False, m3ua_ppid0_frames=None,
                node_config=None, fxt=None, analysis_profile=None):
    """Project observed PDUs, preserving packet/occurrence identity and full fields.

    HTTP/2 HEADERS/DATA are grouped by connection, stream and directed peer;
    transport control frames are not invented as application messages.
    """
    decoder_profiles = (decoder_profile,) if isinstance(decoder_profile, str) else decoder_profile
    messages, http_groups, sip_groups, unknown = [], {}, {}, {}
    access_witnesses, pfcp_exchanges, pfcp_associations = {}, {}, {}
    diameter_fragments, capture_domains = {}, {}
    template_fields = frozenset(fxt['fields']) if fxt else frozenset()
    program = profile_program(analysis_profile) if analysis_profile else None
    template_sessions = TemplateSessions(program) if program and program.sessions else None
    camel_sessions = CamelSessions() if (analysis_profile or {}).get('sessionModel') == 'camel-tcap' else None
    bluetooth_sessions = BluetoothSessions() if (analysis_profile or {}).get('sessionModel') == 'bluetooth-hci' else None
    arp_sessions = ArpSessions() if (analysis_profile or {}).get('sessionModel') == 'arp-resolution' else None
    ftp_model = (analysis_profile or {}).get('sessionModel')
    ftp_presentation = (analysis_profile or {}).get('presentation') == 'ftp-command-and-reply-v1'
    tls_alert_presentation = (analysis_profile or {}).get('presentation') == 'tls-alert-v1'
    telnet_terminal_presentation = (analysis_profile or {}).get('presentation') == 'telnet-terminal-v1'
    tcp_diagnostic_model = (analysis_profile or {}).get('tcpDiagnostics')
    tcp_diagnostics = tcp_diagnostic_model in ('tcp-analysis-v1', 'tcp-analysis-v2')
    tcp_detail = tcp_diagnostic_model == 'tcp-analysis-v2'
    ftp_transport = ftp_model == 'ftp-with-transport'
    ftp_control = ftp_transport or ftp_model == 'ftp-control-and-transfer'
    ftp_sessions = ftp_control or ftp_model == 'ftp-transfer'
    ftp_control_port = str(analysis_profile.get('ftpControlPort', 21)) if ftp_control else None
    packet_count, represented, first_time, detail_bytes = 0, set(), None, 0
    undecoded_dlt152, undecoded_dlt149 = 0, 0
    radio_epochs = {}
    detail_dir = directory / 'messages'
    detail_dir.mkdir(exist_ok=True)
    detail_suffix = '.json.gz' if compress_details else '.json'
    parser = ET.iterparse(path, events=('start', 'end'))
    _, root = next(parser)

    def save_message(meta, decoded, shared_detail=None):
        nonlocal detail_bytes
        target = detail_dir / (meta['id'] + detail_suffix)
        linked = False
        if shared_detail is not None:
            try:
                os.link(shared_detail, target)
                linked = True
            except OSError:
                # Some capture volumes do not support hard links.
                pass
        if not linked:
            detail_bytes += _json_write(target, {'fields': decoded},
                                       max_bytes=min(64 * 1024 * 1024, max_details - detail_bytes),
                                       unpublished=unpublished_details)
        messages.append(meta)
        represented.update(meta['frames'])
        return target

    def project_tcp_transport(data_keys):
        groups = {}
        for packet, tcp, carrier, key, control, lifecycle, findings in tcp_transport_events(
                path, ftp_control_port, data_keys, cancelled, diagnostics=tcp_diagnostics, context=tcp_detail):
            frame = int(field(packet, 'frame.number', '0'))
            index = list(packet.iter('proto')).index(tcp)
            node_ids = {}
            detail = ie_tree(packet, f'frame-{frame}', node_ids)
            identity = f'f{frame}p{index}'
            timestamp = field(packet, 'frame.time_epoch', '0')
            location = {'frame': frame, 'timeEpoch': timestamp, 'interfaceId': key[1],
                        'interfaceName': field(packet, 'frame.interface_name'),
                        'encapsulationType': field(packet, 'frame.encap_type')}
            if key[0]:
                location['sectionNumber'] = key[0]
            matches = [project_tcp_diagnostic(frame, node_ids, finding) for finding in findings]
            if lifecycle:
                action, flag_field = lifecycle
                flags = tcp.find('field[@name="tcp.flags"]')
                exact_flag = flags.find(f'field[@name="{flag_field}"]')
                witness = exact_flag if exact_flag is not None and exact_flag.get('value') == '1' else flags
                match = {'rule': 0, 'frame': frame, 'title': 'TCP ' + action, 'fieldId': node_ids[witness],
                         'hidden': False, 'bookmark': True, 'style': '', 'parameters': [], 'remarks': []}
                if tcp_detail and action in ('SYN', 'SYN, ACK'):
                    selectors = SYN_FIELDS if action == 'SYN' else SYN_ACK_FIELDS
                    match['parameters'] = project_tcp_parameters(node_ids, tcp_context(packet, tcp, selectors))
                matches.insert(0, match)
            title = matches[0]['title']
            meta = {'id': identity, 'protocol': 'TCP', 'messageName': title, 'order': [frame, index],
                    'readingFieldIds': [node_ids[tcp]], 'frames': [frame], 'timestamp': timestamp,
                    'sourceKey': '|'.join((carrier['src'], 'TCP', carrier['src_port'])),
                    'targetKey': '|'.join((carrier['dst'], 'TCP', carrier['dst_port'])),
                    'decoderOccurrence': {'id': identity}, 'packetLocations': [location], 'warnings': [],
                    'templateOnly': True, 'templateMatches': matches, **carrier}
            save_message(meta, [detail])
            if lifecycle:
                groups.setdefault(key, (control, []))[1].append((meta, match, action))
        if cancelled():
            raise CaptureImportError('Import cancelled.')
        return groups

    def record_template(meta, matches, scope, packet, timestamp, node_ids, frame):
        for match in matches:
            projection = match.project(node_ids, frame)
            if ftp_presentation:
                present_ftp_match(match, projection, node_ids)
            if arp_sessions and match.opcode.get('name') == 'arp.opcode':
                projection['bookmark'] = match.opcode.get('show') in ('1', '2')
            if tls_alert_presentation and match.opcode.get('name') == 'tls.alert_message.desc':
                projection['category'] = 'TLS alert'
                projection['bookmark'] = True
            if telnet_terminal_presentation:
                if match.opcode.get('name') == 'tn5250.operation_code':
                    projection['category'] = 'TN5250 operation'
                    projection['bookmark'] = True
                else:
                    command = match.opcode.get('show')
                    projection['category'] = {
                        '250': 'Telnet subnegotiation',
                        '251': 'Telnet option negotiation', '252': 'Telnet option negotiation',
                        '253': 'Telnet option negotiation', '254': 'Telnet option negotiation',
                    }.get(command, 'Telnet command')
            meta.setdefault('templateMatches', []).append(projection)
            if ftp_sessions:
                record_ftp_observation(packet, match, projection, meta)
            if template_sessions:
                template_sessions.record(match, packet, meta, projection, scope, timestamp)

    if timing_mark:
        timing_mark('pdmlParseStarted')
    for event, packet in parser:
        if event != 'end' or packet.tag != 'packet':
            continue
        if cancelled():
            raise CaptureImportError('Import cancelled.')
        packet_count += 1
        if packet_count > MAX_CAPTURE_PACKETS:
            raise CaptureImportError('Capture exceeds the supported packet count.')
        frame = int(field(packet, 'frame.number', '0'))
        epoch = field(packet, 'frame.time_epoch', '0')
        try:
            timestamp = Decimal(epoch)
        except InvalidOperation as exc:
            raise CaptureImportError('Invalid decoded packet timestamp.') from exc
        first_time = timestamp if first_time is None else min(first_time, timestamp)
        allow_m3ua_ppid0 = M3UA_PPID0_PROFILE in decoder_profiles and (
            m3ua_ppid0_frames is None or frame in m3ua_ppid0_frames)
        carrier, physical_transport = physical_carrier(packet)
        protos = list(packet.iter('proto'))
        ss7_layers = {proto.get('name') for proto in protos} & SS7_MESSAGES
        ss7_carriers = [proto for proto in protos if proto.get('name') in ('m3ua', 'mtp3')] if ss7_layers else []
        ss7_bundled = (bundled_ss7_carriers(packet, ss7_carriers, m3ua_ppid0=allow_m3ua_ppid0)
                       if len(ss7_carriers) > 1 else [])
        ss7_vlans = tuple(
            tuple(node.get('show', '') for node in fields(layer, 'vlan.id'))
            for layer in packet.findall('proto[@name="vlan"]')
        ) if ss7_carriers else ()
        rls_envelopes = packet.findall('proto[@name="ueransim_rls"]')
        simulated_radio = bool(rls_envelopes)
        parents = {child: parent for parent in packet.iter() for child in parent}
        occurrences = {node: f'f{frame}p{i}' for i, node in enumerate(protos)}
        tunneled = {node for gtp in list(packet) if gtp.get('name') == 'gtp'
                    for _, layer in gtpu_payload_layers(packet, gtp) for node in layer.iter('proto')}
        packet_frames = {frame}
        for node in packet.iter('field'):
            if node.get('name') in ('tcp.segment', 'sctp.fragment', 'ip.fragment', 'ipv6.fragment'):
                try:
                    number = int(node.get('show', ''))
                    if number > 0:
                        packet_frames.add(number)
                except ValueError:
                    pass
        locators = {'frame': frame, 'timeEpoch': epoch,
                    'interfaceId': field(packet, 'frame.interface_id'),
                    'interfaceName': field(packet, 'frame.interface_name'),
                    'encapsulationType': field(packet, 'frame.encap_type')}
        section = field(packet, 'frame.section_number')
        if section:
            locators['sectionNumber'] = section
        vlan_stack = _observed_vlan_stack(packet)
        capture_domain = (section, locators['interfaceId'], vlan_stack if vlan_stack is not None else ('unresolved', frame))
        capture_domains[frame] = capture_domain
        prior_diameter_fragments = diameter_fragments.pop(frame, {})
        fragment_path = None
        if physical_transport is not None and physical_transport.find('.//field[@name="sctp.reassembled_in"]') is not None:
            fragment_path = _diameter_fragment_path(packet, physical_transport, carrier, locators)
        if fragment_path:
            for chunk in physical_transport.findall('field[@name="sctp.chunk"]'):
                if re.fullmatch(r'[0-9]{1,9}', field(chunk, 'sctp.reassembled_in')):
                    if fragment := _diameter_data_fragment(chunk):
                        completion = int(field(chunk, 'sctp.reassembled_in'))
                        if frame < completion <= MAX_CAPTURE_PACKETS:
                            diameter_fragments.setdefault(completion, {}).setdefault(frame, []).append(
                                (fragment_path, fragment))
        template_packet = PacketFields(packet, parents, ftp_data_fields='ftp-data.command' in program.rules) if program else None
        try:
            template_matches = program.match(template_packet) if program else {}
        except FxtEvaluationError as exc:
            raise CaptureImportError(str(exc)) from None
        template_scope = template_sessions.observe_frame(locators, timestamp) if template_sessions else None
        if locators['encapsulationType'] == USER5_ENCAPSULATION and fields(packet, 'user_dlt.not_handled'):
            undecoded_dlt152 += 1
        recorded_radio = nr_radio_envelope(packet, locators)
        if locators['encapsulationType'] == NR_RADIO_ENCAPSULATION and not recorded_radio:
            undecoded_dlt149 += 1
        if recorded_radio:
            carrier = {'src': '', 'dst': '', 'src_port': '', 'dst_port': '', 'transport': 'NR radio', 'tcp_stream': ''}
            physical_transport = None
        packet_fields, node_ids, projected_http = None, {}, set()
        shared_analysis_detail = None
        packet_start = len(messages)
        overlay = vxlan_context(protos)
        bluetooth_packet = None
        outer_icmp = next((layer for layer in protos if layer.get('name') in ('icmp', 'icmpv6')), None)
        adaptation_messages = set()
        if outer_icmp is None and physical_transport is not None and physical_transport.get('name') == 'sctp':
            adaptation_messages = _sctp_adaptation_layers(packet, allow_m3ua_ppid0, frame)
        for index, proto in enumerate(protos):
            name = proto.get('name', '')
            if name in ('icmp', 'icmpv6') and (proto is not outer_icmp or parents.get(proto) is not packet):
                continue
            if name in ('igmp', 'pim', 'vrrp') and parents.get(proto) is not packet:
                continue
            ancestor = parents.get(proto)
            nested_nas = False
            sbi_payload = False
            radio_marker = name in ('nr-rrc', 'lte-rrc') and proto.get('hide') == 'yes' and not len(proto)
            access_payload = False
            nested_access_pdu = False
            access_layers = {name} if name in ('ngap', 's1ap') else set()
            rls_subtree = simulated_radio and name == 'nr-rrc' and radio_marker
            carrier_id = None
            carrier_proto = None
            while ancestor is not None:
                ancestor_name = ancestor.get('name')
                if ancestor.tag == 'proto' and ancestor_name in ('ngap', 's1ap'):
                    if ancestor_name in access_layers:
                        nested_access_pdu = True
                    access_layers.add(ancestor_name)
                if name in ('nas-5gs', 'nas-eps') and ancestor_name in ('nas-5gs', 'nas-eps'):
                    nested_nas = True
                if simulated_radio and name == 'nr-rrc' and ancestor.tag == 'proto' and ancestor_name == name:
                    rls_subtree = True
                if name in ('ngap', 'nas-5gs', 'nas-eps') and ancestor in projected_http:
                    sbi_payload = True
                if radio_marker and ancestor.tag == 'proto' and ancestor_name in ('ngap', 's1ap'):
                    access_payload = True
                if carrier_id is None and ancestor.tag == 'proto' and ancestor_name in ('ngap', 's1ap', 'nr-rrc', 'lte-rrc'):
                    carrier_id = occurrences.get(ancestor)
                    carrier_proto = ancestor
                ancestor = parents.get(ancestor)
            excluded = (proto in tunneled or nested_nas or nested_access_pdu or rls_subtree or sbi_payload
                        or access_payload or (recorded_radio and radio_marker))
            if excluded and proto not in template_matches:
                continue
            # Q.713 Table 1 defines no message for type zero. A wrong MTP3
            # routing label can expose this byte as the apparent SCCP type.
            undefined_sccp = name == 'sccp' and field(proto, 'sccp.message_type') == '0x00'
            native_ss7 = name != 'sccp' or (not undefined_sccp and not ss7_layers & {'gsm_map', 'ansi_map'})
            native_adaptation = name not in SCTP_ADAPTATION_PPIDS or proto in adaptation_messages
            native_sctp = name != 'sctp' or (
                proto is physical_transport and parents.get(proto) is packet and outer_icmp is None
                and bool(_label(proto))
            )
            bearer = recorded_radio and is_bearer_pdu(proto)
            native = (name in PROTOCOLS and not (name == 'arp' and arp_sessions) or bearer
                      or (overlay and name == 'arp') or (name in BLUETOOTH_PROTOCOLS and not bluetooth_sessions))
            fxt_only = excluded or not native_ss7 or not native_sctp or not native_adaptation or not native
            if fxt_only:
                unknown[name] = unknown.get(name, 0) + 1
                if proto not in template_matches:
                    continue
            if packet_fields is None:
                packet_fields = ie_tree(packet, f'frame-{frame}', node_ids)
            identity = occurrences[proto]
            occurrence = {'id': identity}
            # These coordinates belong to the decoder's buffer. Do not assert
            # that every reassembled/ASN.1 offset is an original frame offset.
            nas_bound_to_carrier = False
            if carrier_id:
                occurrence['carrierId'] = carrier_id
                carrier_name = {'nas-eps': 's1ap', 'nas-5gs': 'ngap'}.get(name)
                if carrier_proto.get('name') == carrier_name:
                    nas_fields = fields(carrier_proto, carrier_name + '.NAS_PDU')
                    if (len(nas_fields) == 1 and proto.get('pos') is not None
                            and proto.get('pos') == nas_fields[0].get('pos')
                            and proto.get('size') == nas_fields[0].get('size')):
                        nas_bound_to_carrier = True
            observation_carrier = carrier
            if name in BLUETOOTH_PROTOCOLS:
                observation_carrier = carrier_metadata(None, None)
            control_endpoints = None
            if name in ('igmp', 'pim', 'vrrp'):
                control_endpoints = ip_control_participants(proto, protos[:index], overlay, node_ids)
                source, target = control_endpoints[1]
                observation_carrier = {**carrier_metadata(None, None),
                    'src': source[0] if source else '', 'dst': target[0] if target else ''}
            bare_f1u = (F1U_PROFILE in decoder_profiles and locators['encapsulationType'] == USER9_ENCAPSULATION
                        and name == 'gtp' and proto.get('pos') == '0' and parents.get(proto) is packet)
            if bare_f1u:
                observation_carrier = carrier_metadata(None, None)
            if overlay and name in ('icmp', 'icmpv6', 'arp', 'http'):
                inner = overlay[2]
                transport = None
                if inner is not None and inner in protos[:index]:
                    between = protos[protos.index(inner) + 1:index]
                    if not any(layer.get('name') in ('ip', 'ipv6', 'icmp', 'icmpv6', 'gtp', 'vxlan') for layer in between):
                        transport = next((layer for layer in between if layer.get('name') == 'tcp'), None)
                    else:
                        inner = None
                observation_carrier = carrier_metadata(inner if inner is not None and inner.get('name') != 'eth' else None, transport)
            source_key = '|'.join((observation_carrier['src'], observation_carrier['transport'], observation_carrier['src_port']))
            target_key = '|'.join((observation_carrier['dst'], observation_carrier['transport'], observation_carrier['dst_port']))
            if not observation_carrier['src'] or not observation_carrier['dst']:
                source_key, target_key = f'frame-{frame}-sender', f'frame-{frame}-receiver'
            meta = {'id': identity, 'protocol': ('RLC' if name == 'rlc-nr' else 'PDCP') if bearer else PROTOCOLS.get(name, name.upper()[:32]),
                    'messageName': _label(proto),
                    'order': [frame, index], 'readingFieldIds': [node_ids[proto]],
                    'frames': sorted(packet_frames), 'timestamp': epoch, 'sourceKey': source_key,
                    'targetKey': target_key, 'decoderOccurrence': occurrence,
                    'packetLocations': [locators], 'warnings': [], **observation_carrier}
            if name in BLUETOOTH_PROTOCOLS:
                if bluetooth_packet is None:
                    bluetooth_packet = template_packet or PacketFields(packet, parents)
                observed = bluetooth_participants(bluetooth_packet, name)
                namespace, sides = observed or ('Bluetooth', (None, None))
                meta['analysisParticipants'] = (namespace, tuple(
                    (entry[0], entry[1], entry[2].get('name'), node_ids[entry[2]]) if entry else None
                    for entry in sides))
            if fxt_only:
                meta['templateOnly'] = True
                participants = observed_participants(analysis_profile, template_packet, name)
                if participants:
                    namespace, sides = participants
                    meta['analysisParticipants'] = (namespace, tuple(
                        (identity, label, witness.get('name'), node_ids[witness])
                        for identity, label, witness in sides))
                record_template(meta, template_matches[proto], template_scope, template_packet, timestamp, node_ids, frame)
                meta['messageName'] = template_matches[proto][0].title
                shared_analysis_detail = save_message(meta, [packet_fields], shared_analysis_detail)
                continue
            # A complete frame envelope also preserves sibling NAS, application
            # payloads and transport fields without dropping unknown decodes.
            if name == 'http2':
                streams = [node for node in proto if node.get('name') == 'http2.stream']
                sockets = None
                if (parents.get(proto) is packet and physical_transport is not None
                        and parents.get(physical_transport) is packet and physical_transport.get('name') == 'tcp'):
                    sockets = observed_transport_sockets(
                        without_ipv4_decode_stub(protos[:index]), physical_transport, node_ids)
                # Wireshark emits a decoded MIME tree beside its DATA field.
                # A single stream in this occurrence gives the body an exact owner.
                multipart = [node for node in proto if node.tag == 'proto'
                             and node.get('name') == 'mime_multipart'] if len(streams) == 1 else []
                json_body = None
                if len(streams) == 1:
                    bodies = proto.findall('proto[@name="json"]')
                    payloads = fields(streams[0], 'http2.data.data')
                    if len(bodies) == len(payloads) == 1:
                        body, data = bodies[0], payloads[0]
                        size = body.get('size', '')
                        if (body.get('pos') and body.get('pos') == data.get('pos')
                                and size == data.get('size') and size.isdecimal() and int(size) > 0):
                            json_body = body
                for stream in streams:
                    sid = field(stream, 'http2.streamid')
                    kind = field(stream, 'http2.type')
                    if not sid or sid == '0' or kind not in ('0', '1', '9'):
                        continue
                    projected_http.add(proto)
                    connection = carrier['tcp_stream']
                    scope = (section or '0', locators['interfaceId'] or '0')
                    key = (scope, connection, sid, source_key, target_key)
                    group = http_groups.setdefault(key, {'meta': {**meta, 'id': 'h' + str(len(http_groups) + 1),
                        'http': {'kind': 'unknown'}, 'frames': [], 'packetLocations': [], 'readingFieldIds': []},
                        'fields': [], 'seen': set(), 'ended': False, 'request_frames': set(), 'final_headers': set()})
                    message = group['meta']
                    if sockets and '_http2Sockets' not in message:
                        message['_http2Sockets'] = dict(zip(('source', 'target'), sockets))
                    reading_roots = [stream, *(multipart if kind == '0' else ())]
                    if kind == '0' and json_body is not None:
                        reading_roots.append(json_body)
                    message['readingFieldIds'].extend(node_ids[node] for node in reading_roots)
                    if template_fields:
                        selected = fxt_field_ids(reading_roots, template_fields, node_ids)
                        if selected:
                            message.setdefault('templateFieldIds', []).extend(selected)
                    if proto in template_matches:
                        matches = [match for match in template_matches[proto] if match.scope is stream]
                        record_template(message, matches, template_scope, template_packet, timestamp, node_ids, frame)
                    method = field(stream, 'http2.headers.method')
                    status = field(stream, 'http2.headers.status')
                    if method:
                        group['request_frames'].add(frame)
                    if re.fullmatch(r'[2-5][0-9]{2}', status):
                        references = tuple(sorted({node.get('show', '') for node in fields(stream, 'http2.request_in')}))
                        group['final_headers'].add((frame, status, references))
                    for attr, value in (('method', method), ('path', field(stream, 'http2.headers.path')), ('status', status)):
                        if value:
                            message['http'][attr] = value
                    http = message['http']
                    http['kind'] = 'response' if http.get('status') else 'request' if http.get('method') else 'unknown'
                    message['messageName'] = ('HTTP ' + http['status'] if http.get('status')
                        else (http.get('method', 'HTTP/2') + ' ' + http.get('path', '')).strip())
                    message['frames'] = sorted(set(message['frames']) | packet_frames)
                    if frame not in group['seen']:
                        group['fields'].append(packet_fields)
                        message['packetLocations'].append(locators)
                        group['seen'].add(frame)
                    group['ended'] |= field(stream, 'http2.flags.end_stream').lower() in ('1', 'true')
                continue
            if name == 'http':
                method, status = field(proto, 'http.request.method'), field(proto, 'http.response.code')
                if not method and not status:
                    continue
                projected_http.add(proto)
                meta['http'] = {'kind': 'request' if method else 'response',
                                **({'method': method, 'path': field(proto, 'http.request.uri')} if method else {'status': status})}
                meta['messageName'] = (method + ' ' + field(proto, 'http.request.uri')).strip() if method else 'HTTP ' + status
            if template_fields:
                selected = fxt_field_ids([proto], template_fields, node_ids)
                if selected:
                    meta['templateFieldIds'] = selected
            if proto in template_matches:
                record_template(meta, template_matches[proto], template_scope, template_packet, timestamp, node_ids, frame)
            if name in ('sip', 'pfcp', 'gtpv2', 'diameter') and capture_domain[2]:
                # Ambiguous tags cannot contribute to another packet's scope.
                meta['_udpTcpPathVlans'] = capture_domain[2]
            if name == 'sip':
                if parents.get(proto) is packet and (sockets := sip_message_sockets(proto, protos[:index], physical_transport, node_ids)):
                    meta['_sipMessageSockets'] = sockets
                direct_udp = (physical_transport if parents.get(proto) is packet
                              and physical_transport is not None and physical_transport.get('name') == 'udp'
                              and outer_icmp is None and not carrier_id else None)
                collect_sip(proto, meta, sip_groups, (section, locators['interfaceId']), direct_udp)
                if evidence := meta.get('_sipSession'):
                    evidence['statusFieldId'] = node_ids.get(evidence.pop('statusField'), '')
            if name == 'pfcp':
                scope = (section or '', locators['interfaceId'], meta.get('_udpTcpPathVlans', ()))
                identity_sockets = None
                identity_scope = None
                if parents.get(proto) is packet and field(proto, 'pfcp.msg_type') in NODE_ID_MESSAGE_TYPES:
                    identity_sockets = observed_transport_sockets(protos[:index], physical_transport, node_ids)
                    if 'unresolved' not in scope[2] and packet.find('.//proto[@name="_ws.malformed"]') is None:
                        identity_scope = scope
                collect_pfcp(proto, meta, pfcp_exchanges, scope,
                             pfcp_associations, physical_transport, identity_sockets=identity_sockets,
                             identity_scope=identity_scope, node_ids=node_ids)
            if name == 'diameter' and parents.get(proto) is packet and carrier['transport'] in ('TCP', 'SCTP'):
                preceding = protos[:index]
                networks = [layer for layer in preceding if layer.get('name') in ('ip', 'ipv6')]
                transports = [layer for layer in preceding if layer.get('name') in ('tcp', 'udp', 'sctp')]
                sctp_chunks = None
                if transports and transports[0] is physical_transport and physical_transport.get('name') == 'sctp':
                    sctp_chunks = _diameter_sctp_chunks(transports, packet, parents)
                    if sctp_chunks:
                        preceding = [layer for layer in preceding if layer not in transports[1:]]
                        transports = [physical_transport]
                if (len(networks) == 1 and transports == [physical_transport]
                        and preceding.index(networks[0]) < preceding.index(physical_transport)):
                    transport_name = physical_transport.get('name')
                    association = None
                    direct = bool(carrier['tcp_stream'])
                    if transport_name == 'sctp':
                        direct = bool(sctp_chunks) and _diameter_sctp_payload(proto, sctp_chunks)
                        if not direct and proto.get('pos') == '0' and sum(
                            layer.get('name') == 'diameter' and layer.get('pos') == '0' for layer in packet
                        ) == 1:
                            path = _diameter_fragment_path(packet, physical_transport, carrier, locators)
                            if path and sctp_chunks:
                                direct = _diameter_sctp_reassembly(proto, sctp_chunks, frame,
                                                                   path, prior_diameter_fragments)
                        if direct and len(fields(physical_transport, 'sctp.assoc_index')) == 1:
                            association = _sctp_association(physical_transport, locators)
                            if association:
                                meta['_diameterAssociation'] = association
                    if direct and (sockets := observed_transport_sockets(preceding, physical_transport, node_ids)):
                        meta['_diameterObservedSockets'] = dict(zip(('source', 'target'), sockets))
                        meta['_peerSocketFields'] = dict(zip(('source', 'target'),
                            (socket['fieldIds'][1] for socket in sockets)))
                        if ((transport_name == 'tcp' or association)
                                and vlan_stack is not None
                                and all(capture_domains.get(number) == capture_domain for number in packet_frames)
                                and packet.find('.//proto[@name="_ws.malformed"]') is None):
                            if peer_message := diameter_peer_message(proto, node_ids):
                                purpose, witness = peer_message
                                meta['_diameter' + purpose] = witness
            if name == 'gtp' and parents.get(proto) is packet and meta['transport'] == 'UDP':
                if (identifier := gtpu_teid(proto)) and (sockets := observed_transport_sockets(
                        protos[:index], physical_transport, node_ids)):
                    meta['_n3Sockets'] = dict(zip(('source', 'target'), sockets))
                    if vlan_stack is not None and packet.find('.//proto[@name="_ws.malformed"]') is None:
                        meta['_n3Packet'] = (capture_domain, identifier)
            if name == 'gtpv2':
                transports = [layer.get('name') for layer in without_ipv4_decode_stub(protos[:index])
                              if layer.get('name') in ('ip', 'ipv6', 'udp', 'tcp', 'sctp')]
                if (parents.get(proto) is packet and meta['transport'] == 'UDP'
                        and transports in (['ip', 'udp'], ['ipv6', 'udp'])
                        and (header := gtpv2_control_header(proto, physical_transport))):
                    meta['_gtpv2ControlHeader'] = header
                    if evidence := gtpv2_control_role(proto, meta['src'], header):
                        role, witness, sequence, kind, teid = evidence
                        meta['_gtpv2ControlRole'] = (role, node_ids[witness], sequence, kind, teid)
                elif field(proto, 'gtpv2.message_type') in GTPV2_SCOPED_MESSAGES:
                    meta['_gtpv2UnboundSides'] = ('source', 'target')
            if bare_f1u and (observation := f1u_observation(proto, field(packet, 'frame.cap_len'))):
                roles, witness, label = observation
                scope = ('F1-U roles', locators.get('sectionNumber', ''), locators['interfaceId'])
                meta['_logicalRoles'] = (roles, node_ids[witness], scope)
                meta['messageName'] = label
            if overlay and name in ('vxlan', 'icmp', 'icmpv6', 'arp', 'http'):
                if endpoints := vxlan_participants(proto, protos, overlay, node_ids):
                    meta['analysisParticipants'] = endpoints
            elif name in ('icmp', 'icmpv6'):
                meta['analysisParticipants'] = icmp_participants(proto, protos, node_ids) or (name, (None, None))
            if control_endpoints:
                meta['analysisParticipants'] = control_endpoints
            if name == 'icmp' and 'analysisParticipants' in meta:
                if query := icmp_query_observation(proto, protos[:index], meta['analysisParticipants']):
                    meta['_icmpQuery'] = query
            if name in ('icmp', 'icmpv6') and (quote := icmp_quoted_endpoints(proto, node_ids)):
                meta['icmpQuotedEndpoints'] = quote
            if name in ('lldp', 'cdp'):
                meta['analysisParticipants'] = ethernet_participants(proto, protos, node_ids, 'Ethernet discovery')
            if name == 'arp' and not overlay:
                meta['analysisParticipants'] = ethernet_participants(proto, protos, node_ids, 'Ethernet ARP')
            if name in ('wpan', 'zbee_nwk', 'zbee_aps'):
                if endpoints := zigbee_participants(proto, protos, node_ids):
                    meta['analysisParticipants'] = endpoints
            if not undefined_sccp and name in SS7_MESSAGES and (routing := ss7_message_carrier(
                    proto, ss7_carriers, ss7_bundled, direct=parents.get(proto) is packet)) is not None:
                if codes := ss7_point_codes(routing, node_ids):
                    meta['_ss7PointCodes'] = codes
                    if (physical_transport is not None and parents.get(physical_transport) is packet
                            and physical_transport.get('name') == 'sctp'):
                        if sockets := observed_transport_sockets(protos[:index], physical_transport, node_ids):
                            meta['_ss7CarrierSockets'] = dict(zip(('source', 'target'), sockets))
                        if association := _sctp_association(physical_transport, locators):
                            meta['_ss7Association'] = association
                            meta['_ss7Vlans'] = ss7_vlans
            if nas_bound_to_carrier:
                meta['_nasBoundToCarrier'] = True
            local_roles = None
            if name in ('ngap', 's1ap'):
                if name == 'ngap':
                    meta['ngap'] = _ngap_observation(proto, physical_transport, locators)
                    association = meta['ngap'].get('association')
                    sockets = None
                    if (parents.get(proto) is packet and meta['transport'] == 'SCTP' and vlan_stack is not None
                            and packet.find('.//proto[@name="_ws.malformed"]') is None):
                        sockets = observed_transport_sockets(protos[:index], physical_transport, node_ids)
                        if sockets and len(packet_frames) == 1:
                            meta['_ngapSockets'] = dict(zip(('source', 'target'), sockets))
                    if (association and sockets
                            and all(capture_domains.get(number) == capture_domain for number in packet_frames)):
                        if event := ngap_n3_observation(proto, capture_domain, node_ids):
                            meta['_n3Event'] = event
                        if relay := ngap_nas_relay(proto, node_ids):
                            meta['_nasRelay'] = (*relay, capture_domain)
                        if len(packet_frames) == 1 and (claim := ngap_amf_identity(proto, node_ids)):
                            meta['_ngapAmfIdentity'] = (*claim, capture_domain)
                    roles = ngap_roles(proto)
                    if roles is None and (event := meta.get('_n3Event')) and event[0] in ('request', 'response'):
                        roles = ('AMF', 'NG-RAN') if event[0] == 'request' else ('NG-RAN', 'AMF')
                        roles = (*roles, 'NGAP PDU Session Resource Setup')
                    bare_profile, bare_encap = RAW_NGAP_PROFILE, USER5_ENCAPSULATION
                else:
                    association = _sctp_association(physical_transport, locators)
                    if association:
                        meta['_s1Association'] = association
                    roles = s1ap_roles(proto)
                    bare_profile, bare_encap = S1AP_PROFILE, S1AP_ENCAPSULATION
                if roles:
                    local_roles = (roles, node_ids[proto])
                if roles and association:
                    access_witnesses[identity] = roles
                elif (roles and bare_profile in decoder_profiles and locators['encapsulationType'] == bare_encap
                      and physical_transport is None and not (meta['src'] or meta['dst'])
                      and parents.get(proto) is packet and proto.get('pos') == '0'
                      and proto.get('size') == field(packet, 'frame.cap_len')
                      and proto.find('.//proto[@name="_ws.malformed"]') is None):
                    meta['_logicalRoles'] = local_roles
            elif name in ('f1ap', 'e1ap'):
                association = _sctp_association(physical_transport, locators)
                if association:
                    meta['_splitRanAssociation'] = association
                if observed := split_ran_roles(proto):
                    roles, witness = observed
                    local_roles = (roles, node_ids[witness])
                    if association:
                        access_witnesses[identity] = roles
                    elif physical_transport is None and not (meta['src'] or meta['dst']):
                        exported = fields(packet, 'exported_pdu.prot_name')
                        bare = locators['encapsulationType'] == BARE_SPLIT_RAN_ENCAPSULATIONS[name]
                        if bare or [node.get('show') for node in exported] == [name]:
                            meta['_logicalRoles'] = local_roles
            if (parents.get(proto) is packet and physical_transport is not None
                    and outer_icmp is None
                    and (name in ('ngap', 's1ap', 'x2ap', 'xnap', 'f1ap', 'e1ap')
                         or name == 'sctp' and proto is physical_transport
                         or proto in adaptation_messages)):
                layers = protos[:protos.index(physical_transport) + 1] if proto in adaptation_messages else (
                    protos[:index + 1] if name == 'sctp' else protos[:index])
                networks = [layer for layer in layers if layer.get('name') in ('ip', 'ipv6')]
                transports = [layer for layer in layers if layer.get('name') in ('tcp', 'udp', 'sctp')]
                if (len(networks) == 1 and transports == [physical_transport]
                        and layers.index(networks[0]) < layers.index(physical_transport)
                        and physical_transport.get('name') == 'sctp'):
                    association = _sctp_association(physical_transport, locators)
                    port_fields = [fields(physical_transport, f'sctp.{side}port') for side in ('src', 'dst')]
                    addresses = [fields(networks[0], f'{networks[0].get("name")}.{side}') for side in ('src', 'dst')]
                    if (local_roles and node_config is None
                            and [node.get('show') for node in fields(physical_transport, 'sctp.assoc_index')] == ['65535']
                            and len(packet.findall(f'./proto[@name="{name}"]')) == 1
                            and all(len(items) == 1 for items in port_fields + addresses)
                            and proto.find('.//proto[@name="_ws.malformed"]') is None):
                        # The message establishes roles for this observation only.
                        meta['_logicalRoles'] = local_roles
                        meta['_logicalRoleReason'] = 'SCTP association unavailable'
                    if (name in ('x2ap', 'xnap') and len(packet_frames) == 1 and vlan_stack is not None
                            and packet.find('.//proto[@name="_ws.malformed"]') is None
                            and (sockets := observed_transport_sockets(layers, physical_transport, node_ids))
                            and sockets[0]['label'] != sockets[1]['label']
                            and _native_ran_peer_pdu(proto, physical_transport, name)):
                        if setup := ran_setup_observation(proto, node_ids):
                            meta['_ranSetup'] = setup
                        if setup or association:
                            meta['_ranPeerSockets'] = dict(zip(('source', 'target'), sockets))
                    if ((association or '_ranSetup' in meta or name in ('sctp', 'ngap', 's1ap', 'f1ap', 'e1ap')
                         or proto in adaptation_messages)
                            and all(len(items) == 1 for items in port_fields + addresses)
                            and all(re.fullmatch(r'[0-9]{1,5}', items[0].get('show', ''))
                                    and 1 <= int(items[0].get('show')) <= 65535 for items in port_fields)):
                        meta['_peerSocketFields'] = dict(zip(('source', 'target'), (node_ids[items[0]] for items in port_fields)))
                        tags = [fields(layer, 'vlan.id') for layer in layers if layer.get('name') == 'vlan']
                        valid_tags = all(len(tag) == 1 and re.fullmatch(r'[0-9]{1,4}', tag[0].get('show', ''))
                                         and int(tag[0].get('show')) <= 4095 for tag in tags)
                        # An undecoded tag cannot share an untagged path or another observation's roles.
                        meta['_sctpPathVlans'] = (tuple(int(tag[0].get('show')) for tag in tags) if valid_tags
                                                 else (-1, *meta['order']))
                        if association and (name == 'sctp' or proto in adaptation_messages):
                            meta['_sctpControlAssociation'] = association
                        if name == 'sctp' and association:
                            serials = [(node.get('show', ''), key == 'sctp.asconf_seq_nr_number')
                                       for key in ('sctp.asconf_seq_nr_number', 'sctp.asconf_ack_seq_nr_number')
                                       for node in fields(proto, key)]
                            if (len(serials) == 1 and re.fullmatch(r'0x[\da-fA-F]{1,8}', serials[0][0], flags=re.ASCII)
                                    and len(fields(proto, 'sctp.assoc_index')) == 1
                                    and valid_tags):
                                serial, request = serials[0]
                                meta['_sctpAddressChange'] = (int(serial, 16), request,
                                                              tuple(tag[0].get('show') for tag in tags))
                        if name in ('x2ap', 'xnap'):
                            meta['_splitRanAssociation'] = association
                        if name == 'xnap' and (handover := xn_handover_observation(proto, node_ids)):
                            meta['_xnHandover'] = handover
                        if name in ('x2ap', 'xnap') and (observed := ran_peer_procedure_roles(proto)):
                            roles, witness = observed
                            meta['_ranPeerProcedureRoles'] = {
                                side: {'name': role, 'fieldId': node_ids[witness]}
                                for side, role in zip(('source', 'target'), roles)
                            }
            if recorded_radio and name == 'nr-rrc':
                radio = nr_radio_observation(proto, parents, locators, recorded_radio, radio_epochs)
                if radio:
                    meta['nrRadio'] = radio
            if bearer:
                radio, evidence = bearer_observation(proto, parents, locators, recorded_radio, radio_epochs)
                meta['nrRadio'] = radio or {'unresolved': 'No scoped NR bearer context'}
                meta['radioBearer'] = evidence
                meta['messageName'] = ('STATUS' if 'ackSn' in evidence or 'firstMissingCount' in evidence else
                                       'Data' if 'sn' in evidence else 'Bearer PDU')
            if len(rls_envelopes) == 1 and name == 'nr-rrc' and not carrier_id:
                radio = rls_observation(proto, rls_envelopes[0], physical_transport, carrier)
                if radio:
                    meta['rlsRadio'] = radio
                    if capture_domain[2]:
                        meta['_udpTcpPathVlans'] = capture_domain[2]
                    if ('direction' in radio and parents.get(proto) is packet
                            and (sockets := observed_transport_sockets(protos[:index], physical_transport, node_ids))):
                        meta['_rlsSockets'] = dict(zip(('source', 'target'), sockets))
                        if (vlan_stack is not None and len(packet_frames) == 1
                                and packet.find('.//proto[@name="_ws.malformed"]') is None
                                and (payload := nas_relay_payload(proto, 'nr-rrc.dedicatedNAS_Message', node_ids))):
                            meta['_nasRelay'] = (radio['direction'], *payload, capture_domain)
            save_message(meta, [packet_fields])
        if camel_sessions and template_packet.all.get('tcap') and node_ids:
            observations = [(message, match) for message in messages[packet_start:]
                            if message['protocol'] in ('CAMEL', 'TCAP')
                            for match in message.get('templateMatches', ())]
            camel_sessions.record(template_packet, observations, locators, node_ids)
        if bluetooth_sessions:
            observations = [(message, match) for message in messages[packet_start:]
                            if message['protocol'] in ('BTHCI_CMD', 'BTHCI_EVT', 'BTHCI_ACL', 'BTL2CAP')
                            for match in message.get('templateMatches', ())]
            bluetooth_sessions.record(template_packet, observations, locators, node_ids, timestamp)
        if arp_sessions and template_packet.all.get('arp'):
            observations = [(message, match) for message in messages[packet_start:] if message['protocol'] == 'ARP'
                            for match in message.get('templateMatches', ())]
            arp_sessions.record(template_packet, observations, locators)
        root.clear()
    if timing_mark:
        timing_mark('pdmlParseFinished')
        timing_mark('transactionLinkStarted')
    link_sip_transactions(scope_sip_vlans(messages, sip_groups))
    _link_http2_exchanges(http_groups)
    if timing_mark:
        timing_mark('transactionLinkFinished')
        timing_mark('groupFinalizationStarted')
    for group in http_groups.values():
        meta = group['meta']
        if not group['ended']:
            meta['warnings'].append('HTTP/2 END_STREAM was not observed; message may be incomplete.')
        kind = meta['http']['kind']
        if kind == 'unknown':
            meta['warnings'].append('HTTP/2 request/response headers were not decoded.')
        elif kind == 'request' and 'relayEvidence' not in meta:
            meta['warnings'].append('No final response could be matched in this capture.')
        save_message(meta, group['fields'])
    if timing_mark:
        timing_mark('groupFinalizationFinished')
        timing_mark('messageOrderingStarted')
    ftp_correlation = correlate_ftp_sessions(messages, control_port=ftp_control_port) if ftp_sessions else None
    data_keys = ftp_data_connection_keys(ftp_correlation[1]) if ftp_transport else set()
    tcp_sessions = project_tcp_transport(data_keys) if ftp_transport or tcp_diagnostics else {}
    # Multi-interface clocks may disagree. Preserve file/decoder occurrence
    # order instead of silently sorting the captured flow by timestamps.
    messages.sort(key=lambda message: tuple(message['order']))
    link_icmp_queries(messages)
    link_sctp_address_changes(messages)
    if timing_mark:
        timing_mark('messageOrderingFinished')
        timing_mark('endpointBindingStarted')
    endpoints = resolve_participants(messages, access_witnesses, node_config,
                                     pfcp_witnesses={**pfcp_associations, **pfcp_role_witnesses(pfcp_exchanges)})
    # A NAS observation can inherit the UE context of its exact decoder carrier.
    # Adjacent packets, other PDUs in the same frame and radio copies have no such binding.
    ngap_contexts = {message['id']: message['ngap'] for message in messages
                     if message['protocol'] == 'NGAP' and message.get('ngap')}
    for message in messages:
        if message['protocol'] == 'NAS-5GS':
            carrier = message['decoderOccurrence'].get('carrierId')
            if carrier in ngap_contexts:
                message['ngap'] = ngap_contexts[carrier]
    label_sip_participants(messages)
    sessions = build_sip_sessions(messages, (node_config or {}).get('sipErrorOrigins', ()))
    fxt_sessions = template_sessions.results() if template_sessions else []
    if camel_sessions:
        fxt_sessions.extend(camel_sessions.results())
    if bluetooth_sessions:
        fxt_sessions.extend(bluetooth_sessions.results())
    if arp_sessions:
        fxt_sessions.extend(arp_sessions.results())
    if ftp_sessions:
        fxt_sessions.extend(build_ftp_sessions(ftp_correlation, ftp_control_port))
    fxt_sessions.extend(build_ftp_transport_sessions(tcp_sessions))
    sessions.extend(fxt_sessions)
    for message in messages:
        message['relativeTime'] = float(Decimal(message['timestamp']) - (first_time or Decimal(0)))
    if timing_mark:
        timing_mark('endpointBindingFinished')
    summary = {'packetCount': packet_count, 'messageCount': len(messages),
               'representedPacketCount': len(represented),
               'unrepresentedPacketCount': max(0, packet_count - len(represented)),
               'protocols': sorted({message['protocol'] for message in messages}),
               'otherDecodedProtocols': sorted(unknown), 'endpoints': endpoints}
    if program:
        summary['templateMatchCount'] = sum(len(message.get('templateMatches', ())) for message in messages)
        summary['templateSessionCount'] = len(fxt_sessions)
        summary['templateSessionTypes'] = len(program.sessions) + int(camel_sessions is not None) + int(ftp_sessions) + int(ftp_control)
        if ftp_transport:
            summary['templateSessionTypes'] += 2
        if bluetooth_sessions:
            summary['templateSessionTypes'] += bluetooth_sessions.type_count
        if arp_sessions:
            summary['templateSessionTypes'] += arp_sessions.type_count
    if undecoded_dlt152:
        summary['undecodedDlt152Packets'] = undecoded_dlt152
    if undecoded_dlt149:
        summary['undecodedDlt149Packets'] = undecoded_dlt149
    if timing_mark:
        timing_mark('indexJsonStarted')
    _json_write(directory / 'index.json', {'messages': messages, 'summary': summary, 'sessions': sessions},
                max_bytes=max_details - detail_bytes)
    if timing_mark:
        timing_mark('indexJsonFinished')
        timing_mark('browseIndexStarted')
    write_browse_index(directory, messages, sessions)
    if timing_mark:
        timing_mark('browseIndexFinished')
    return summary


def _ngap_observation(proto, transport, location):
    result = {}
    for key, name in (('ranUeId', 'ngap.RAN_UE_NGAP_ID'), ('amfUeId', 'ngap.AMF_UE_NGAP_ID')):
        observed = {item.get('show', '') for item in fields(proto, name)}
        if len(observed) == 1:
            value, = observed
            if value.isascii() and value.isdecimal():
                result[key] = value
    if association := _sctp_association(transport, location):
        result['association'] = association
    return result


def _sctp_adaptation_layers(packet, allow_m3ua_ppid0, frame):
    candidates = [proto for proto in packet.findall('proto') if proto.get('name') in SCTP_ADAPTATION_PPIDS]
    if not candidates:
        return set()
    # RFC 3331, RFC 4165 and RFC 4666 assign the SCTP adaptation PPIDs.
    # Bind each decoded adaptation layer to its complete DATA payload.
    payloads = {}
    reassemblies = []
    for chunk in packet.findall('proto[@name="sctp"]/field[@name="sctp.chunk"]'):
        length, pos = field(chunk, 'sctp.chunk_length'), chunk.get('pos', '')
        ppid = field(chunk, 'sctp.data_payload_proto_id')
        if (field(chunk, 'sctp.chunk_type') == '0'
                and (ppid in SCTP_ADAPTATION_PPIDS.values() or ppid == '0' and allow_m3ua_ppid0)
                and re.fullmatch(r'[0-9]{1,5}', length) and 17 <= int(length) <= 65535
                and re.fullmatch(r'[0-9]{1,9}', pos)):
            if field(chunk, 'sctp.data_e_bit') != 'True':
                continue
            first = field(chunk, 'sctp.data_b_bit')
            if first == 'True' and int(length) >= 24:
                payloads.setdefault(str(int(pos) + 16), []).append((ppid, str(int(length) - 16)))
            elif first == 'False' and ppid in ('0', '3') and (
                    header := _m3ua_reassembled_header(chunk, frame, int(pos) + 16, int(length) - 16)):
                reassemblies.append(header)
    # Reassembled layer offsets start at zero in a separate buffer.
    # Multiple reassemblies in one frame would make that offset ambiguous.
    if len(packet.findall('.//field[@name="sctp.fragments"]')) == 1:
        reassembled = [proto for proto in candidates if proto.get('pos') == '0']
        if len(reassembled) == len(reassemblies) == 1 and reassembled[0].get('name') == 'm3ua':
            header = reassemblies[0]
            decoded = tuple(field(reassembled[0], 'm3ua.' + key)
                            for key in ('version', 'message_class', 'message_type', 'message_length'))
            if decoded == tuple(str(value) for value in header[1:]):
                payloads['0'] = [(header[0], decoded[-1])]
    messages = set()
    for proto in candidates:
        name = proto.get('name')
        ppid = SCTP_ADAPTATION_PPIDS[name]
        length_field = name + ('.length' if name == 'm2pa' else '.message_length')
        size = field(proto, length_field)
        accepted = ([(ppid, size)],)
        if name == 'm3ua' and allow_m3ua_ppid0:
            accepted += ([('0', size)],)
        if payloads.get(proto.get('pos')) not in accepted or field(proto, name + '.version') != '1':
            continue
        if name == 'm3ua':
            if _label(proto):
                messages.add(proto)
            continue
        if name == 'm2ua':
            # RFC 3331 §§3.1.3–3.1.6. The complete PPID 2 chunk binds the
            # sender and receiver even for control messages without a payload.
            label = _label(proto)
            if (label and int(size) % 4 == 0 and (label != 'M2UA DATA' or int(size) > 8)
                    and proto.find('.//proto[@name="_ws.malformed"]') is None
                    and all(len(fields(proto, 'm2ua.' + key)) == 1
                            for key in ('version', 'message_class', 'message_type', 'message_length'))):
                messages.add(proto)
            continue
        if field(proto, 'm2pa.class') != '11':
            continue
        kind = field(proto, 'm2pa.type')
        if (kind == '1' and (size == '16' or int(size) > 17)
                or kind == '2' and int(size) >= 20 and len(fields(proto, 'm2pa.status')) == 1):
            messages.add(proto)
    return messages


def _m3ua_reassembled_header(chunk, frame, payload_start, payload_length):
    groups = chunk.findall('field[@name="sctp.fragments"]')
    if len(groups) != 1 or groups[0].get('pos') != str(payload_start):
        return None
    fragments = groups[0].findall('field[@name="sctp.fragment"]')
    if (len(fragments) < 2 or fragments[-1].get('show') != str(frame)
            or fragments[-1].get('size') != str(payload_length)):
        return None
    total = 0
    header = b''
    for fragment in fragments:
        number, size, value = (fragment.get(key, '') for key in ('show', 'size', 'value'))
        if (not re.fullmatch(r'[0-9]{1,9}', number) or not 1 <= int(number) <= frame
                or not re.fullmatch(r'[0-9]{1,5}', size) or int(size) < 1
                or len(value) != 2 * int(size) or not re.fullmatch(r'[0-9a-fA-F]+', value)):
            return None
        total += int(size)
        if len(header) < 8:
            header += bytes.fromhex(value[:2 * (8 - len(header))])
    if len(header) == 8 and int.from_bytes(header[4:], 'big') == total:
        return field(chunk, 'sctp.data_payload_proto_id'), header[0], header[2], header[3], total
    return None


# Private link types identify framing conventions, not a standardized protocol.
# Require decoded structure on every frame of that link type before using it.
_AUTO_LINK_PROFILES = {
    '46': ('nas-eps-dlt148',),
    NR_RADIO_ENCAPSULATION: (NR_RADIO_PROFILE, 'lte-radio-dlt149'),
    S1AP_ENCAPSULATION: (S1AP_PROFILE,),
    USER5_ENCAPSULATION: (RAW_NGAP_PROFILE,),
    USER6_ENCAPSULATION: ('e1ap-dlt153',),
    USER7_ENCAPSULATION: ('f1ap-dlt154',),
    USER9_ENCAPSULATION: (F1U_PROFILE,),
}
_AUTO_SCTP_PROFILES = (M3UA_PPID0_PROFILE, 'x2ap-sctp-ppi0')
_AUTO_PROFILE_GROUPS = (*_AUTO_LINK_PROFILES.values(), _AUTO_SCTP_PROFILES, (RLS_PROFILE,), (DIAMETER_TCP_PROFILE,))
_RLS_CHANNEL_BYTES = frozenset(f'{channel:08x}' for channel in range(8))


def _native_ran_peer_pdu(proto, transport, name):
    ppid = '27' if name == 'x2ap' else '61'
    chunks = [chunk for chunk in transport.findall('./field[@name="sctp.chunk"]')
              if field(chunk, 'sctp.chunk_type') == '0'
              and field(chunk, 'sctp.data_payload_proto_id') == ppid
              and field(chunk, 'sctp.data_e_bit') == 'True'
              and re.fullmatch(r'[0-9]{1,9}', chunk.get('pos', ''))
              and re.fullmatch(r'[0-9]{1,5}', field(chunk, 'sctp.chunk_length'))
              and _complete_ran_peer_pdu(proto, chunk, name)]
    return len(chunks) == 1


def _complete_ran_peer_pdu(layer, chunk, protocol='x2ap'):
    if field(chunk, 'sctp.data_b_bit') != 'True':
        return False
    pdu_name = 'X2AP' if protocol == 'x2ap' else 'XnAP'
    pdus = layer.findall(f'field[@name="{protocol}.{pdu_name}_PDU"]')
    if len(pdus) != 1:
        return False
    pdu, = pdus
    start = int(chunk.get('pos', '-1')) + 16
    size = int(field(chunk, 'sctp.chunk_length', '0')) - 16
    if (size <= 0 or pdu.get('pos') != str(start) or pdu.get('size') != str(size)
            or layer.get('pos') != str(start) or layer.get('size') != str(size)):
        return False
    # PER can reach the open type on arbitrary bytes. Require its actual
    # procedure body and full PDU consumption for automatic recognition.
    for wrapper in pdu.findall('field'):
        name = wrapper.get('name')
        kind = name.removeprefix(protocol + '.').removesuffix('_element')
        if name == f'{protocol}.{kind}_element' and kind in (
                'initiatingMessage', 'successfulOutcome', 'unsuccessfulOutcome'):
            body = wrapper.find(f'field[@name="{protocol}.{kind}_value_element"]')
            return body is not None and any(child.get('name', '').startswith(protocol + '.') for child in body)
    return False


def _diameter_tcp_probe(packet):
    tcp = packet.findall('proto[@name="tcp"]')
    if len(tcp) != 1:
        return False
    # Only probe previously opaque TCP data, or that same data after Diameter
    # decoding. The candidate must consume a complete, aligned Diameter PDU.
    layers = list(packet)
    following = layers[layers.index(tcp[0]) + 1:]
    if len(following) != 1 or following[0].get('name') not in ('diameter', 'fake-field-wrapper', 'data'):
        return False
    payload = tcp[0].find('field[@name="tcp.payload"]')
    if payload is None:
        return False
    raw = payload.get('value', '')
    return (len(raw) >= 56 and re.fullmatch(r'01[0-9a-f]{6}[0-9a-f]0[0-9a-f]{6}', raw[:16])
            and int(raw[2:8], 16) * 2 == len(raw) and len(raw) % 8 == 0)


def _auto_decoder_probe(pdml, cancelled, profiles=(), *, confirmed_frames=None, diameter_sctp_frames=None):
    """Count eligible frames and the subset confirmed by a candidate decode."""
    counts = {}
    parser = ET.iterparse(pdml, events=('start', 'end'))
    _, root = next(parser)
    for event, packet in parser:
        if event != 'end' or packet.tag != 'packet':
            continue
        if cancelled():
            raise CaptureImportError('Import cancelled.')
        frame = int(field(packet, 'frame.number', '0'))
        if frame > MAX_CAPTURE_PACKETS:
            raise CaptureImportError('Capture exceeds the supported packet count.')
        encap = field(packet, 'frame.encap_type')
        eligible = list(_AUTO_LINK_PROFILES.get(encap, ()))
        if not profiles and packet.find('proto[@name="mtp3"]') is not None:
            counts.setdefault(MTP3_JAPAN_PROFILE, [0, 0])[0] += 1
            if any(packet.find(f'proto[@name="{name}"]') is not None for name in ('m2ua', 'm2pa')):
                counts.setdefault(MTP3_ANSI_PROFILE, [0, 0])[0] += 1
        chunks = [chunk for chunk in packet.findall('proto[@name="sctp"]/field[@name="sctp.chunk"]')
                  if field(chunk, 'sctp.chunk_type') == '0' and field(chunk, 'sctp.data_e_bit') == 'True'
                  and field(chunk, 'sctp.data_payload_proto_id') == '0']
        if chunks:
            eligible.extend(_AUTO_SCTP_PROFILES)
        if (diameter_sctp_frames is not None and packet.find('proto[@name="sctp"]') is not None
                and packet.find('proto[@name="diameter"]') is not None):
            diameter_sctp_frames.add(frame)
        udp = packet.find('proto[@name="udp"]')
        payload = udp.find('field[@name="udp.payload"]') if udp is not None else None
        raw = payload.get('value', '') if payload is not None else ''
        if (len(raw) >= 54 and raw.startswith('030303') and raw[8:10] == '06'
                and raw[26:28] == '01' and raw[36:44] in _RLS_CHANNEL_BYTES
                and re.fullmatch(r'[0-9a-f]{8}', raw[44:52])
                and len(raw) == 52 + 2 * int(raw[44:52], 16)):
            eligible.append(RLS_PROFILE)

        if _diameter_tcp_probe(packet):
            eligible.append(DIAMETER_TCP_PROFILE)
        for name in eligible:
            counts.setdefault(name, [0, 0])[0] += 1
        # Radio profiles verify the outer framing independently of malformed
        # or unsupported fields inside the radio payload.
        for profile in profiles:
            if profile not in eligible or (profile not in (NR_RADIO_PROFILE, RLS_PROFILE)
                                           and packet.find('.//proto[@name="_ws.malformed"]') is not None):
                continue
            protocol = DECODER_PROFILES[profile][0]
            layers = packet.findall(f'proto[@name="{protocol}"]')
            if profile == DIAMETER_TCP_PROFILE:
                valid = (len(layers) == 1 and field(layers[0], 'diameter.version') == '0x01'
                         and bool(field(layers[0], 'diameter.Origin-Host'))
                         and bool(field(layers[0], 'diameter.Origin-Realm')))
            elif profile == M3UA_PPID0_PROFILE:
                valid = len(chunks) == len(layers) == 1 and layers[0] in _sctp_adaptation_layers(packet, True, frame)
                valid = valid and field(layers[0], 'm3ua.reserved') == '0x00' and _label(layers[0]) == 'M3UA DATA'
            elif profile == RLS_PROFILE:
                carrier, transport = physical_carrier(packet)
                radio = packet.findall('proto[@name="nr-rrc"]')
                valid = len(layers) == 1 and any(
                    'direction' in (rls_observation(layer, layers[0], transport, carrier) or {}) for layer in radio)
            elif profile == F1U_PROFILE:
                length = field(layers[0], 'gtp.length') if len(layers) == 1 else ''
                valid = (length.isdecimal() and layers[0].get('pos') == '0'
                         and str(int(length) + 8) == field(packet, 'frame.cap_len'))
            elif profile == NR_RADIO_PROFILE:
                envelope = nr_radio_envelope(packet, {'encapsulationType': encap})
                valid = bool(envelope and envelope[1])
            elif profile in (RAW_NGAP_PROFILE, S1AP_PROFILE, 'e1ap-dlt153', 'f1ap-dlt154', 'x2ap-sctp-ppi0'):
                valid = len(layers) == 1 and bool(field(layers[0], protocol + '.procedureCode')) and bool(_label(layers[0]))
                if profile == 'x2ap-sctp-ppi0':
                    valid = valid and len(chunks) == 1 and _complete_ran_peer_pdu(layers[0], chunks[0])
                else:
                    valid = valid and layers[0].get('pos') == '0' and layers[0].get('size') == field(packet, 'frame.cap_len')
            else:
                valid = len(layers) == 1 and bool(_label(layers[0]))
                valid = valid and (profile == 'lte-radio-dlt149' or (
                    layers[0].get('pos') == '0' and layers[0].get('size') == field(packet, 'frame.cap_len')))
            counts[profile][1] += bool(valid)
            if valid and confirmed_frames is not None and profile == RLS_PROFILE:
                confirmed_frames.add(frame)
            elif valid and confirmed_frames is not None and len(chunks) == 1:
                # Packet-level replacement is safe only for a single complete
                # DATA payload. Other chunks may carry SCTP control messages.
                data_chunks = [chunk for chunk in packet.findall('proto[@name="sctp"]/field[@name="sctp.chunk"]')
                               if field(chunk, 'sctp.chunk_type') in ('0', '64')]
                if data_chunks == chunks and field(chunks[0], 'sctp.data_b_bit') == 'True':
                    confirmed_frames.add(frame)
        root.clear()
    return counts


def _auto_decode(decoded, available, run_decoder, cancelled, eligible, *, scoped_sctp=False):
    trial = decoded.with_name('candidate.pdml')
    first_output = decoded.with_name('confirmed.pdml')
    first_profile = None
    selected = {}
    for group in _AUTO_PROFILE_GROUPS:
        if scoped_sctp and group == _AUTO_SCTP_PROFILES:
            continue
        confirmed = {}
        for candidate in group:
            if candidate == RLS_PROFILE or candidate not in available or candidate not in eligible:
                continue
            digest = _profile_digest(candidate)
            if run_decoder(trial, candidate, DECODER_PROFILES[candidate][1]):
                check = _auto_decoder_probe(trial, cancelled, (candidate,)).get(candidate)
                count = eligible[candidate][0]
                if check == [count, count]:
                    confirmed[candidate] = digest
                    if first_profile is None:
                        first_profile = candidate
                        trial.replace(first_output)
            trial.unlink(missing_ok=True)
        if len(confirmed) == 1:
            selected.update(confirmed)

    if len(selected) == 1 and first_profile in selected:
        first_output.replace(decoded)
        return selected
    first_output.unlink(missing_ok=True)
    if not selected:
        return {}
    arguments = [flag for name in selected for flag in DECODER_PROFILES[name][1]]
    if run_decoder(trial, 'combined', arguments):
        check = _auto_decoder_probe(trial, cancelled, selected)
        if all(check.get(name) == [eligible[name][0]] * 2 for name in selected):
            trial.replace(decoded)
            return selected
    trial.unlink(missing_ok=True)
    return {}


def _pdml_packets(stream):
    parser = ET.iterparse(stream, events=('start', 'end'))
    _, root = next(parser)
    if root.tag != 'pdml':
        raise ET.ParseError('Unexpected decode document')
    for event, element in parser:
        if event == 'end' and element.tag == 'packet':
            yield element
            root.clear()


def _rebase_section_packet(packet, section, offset, frame_fields):
    for node in packet.iter('field'):
        name, value = node.get('name'), node.get('show', '')
        if name == 'frame.section_number':
            node.set('show', str(section))
            node.set('showname', f'Section number: {section}')
        elif name in frame_fields and value.isascii() and value.isdecimal() and int(value):
            number = str(int(value) + offset)
            node.set('show', number)
            if name == 'num' and 'value' in node.attrib:
                node.set('value', format(int(number), 'x'))
            if label := node.get('showname'):
                title, colon, detail = label.partition(':')
                if colon:
                    detail = re.sub(rf'(?<!\d){value}(?!\d)', number, detail, count=1)
                    node.set('showname', title + colon + detail)
    if (frame := packet.find('proto[@name="frame"]')) is not None and frame.get('showname'):
        heading = re.sub(r'^Frame (\d+)', lambda match: f'Frame {int(match[1]) + offset}', frame.get('showname'))
        frame.set('showname', heading)


def _decode_sections(original, sections, target, scratch, run, frame_fields, check_limits, max_output, *, sparse):
    capture = scratch / 'section.pcapng'
    pdml = scratch / 'section.pdml'
    try:
        with original.open('rb') as source, target.open('wb') as output:
            output.write(b'<?xml version="1.0" encoding="utf-8"?><pdml>\n')
            offset = 0
            for section, (start, end, packet_count) in enumerate(sections, 1):
                if not packet_count:
                    continue
                source.seek(start)
                with capture.open('wb') as part:
                    while source.tell() < end:
                        check_limits()
                        data = source.read(min(1024 * 1024, end - source.tell()))
                        if not data:
                            raise CaptureImportError('The retained capture is incomplete.')
                        part.write(data)
                if not run(capture, pdml):
                    return False
                capture.unlink()
                previous = represented = 0
                with pdml.open('rb') as decoded:
                    for packet in _pdml_packets(decoded):
                        check_limits()
                        number = int(field(packet, 'frame.number', '0'))
                        if not previous < number <= packet_count:
                            raise CaptureImportError('Decoded frame numbers do not match the capture section.')
                        previous = number
                        represented += 1
                        _rebase_section_packet(packet, section, offset, frame_fields)
                        output.write(ET.tostring(packet, encoding='utf-8'))
                        if output.tell() > max_output:
                            raise CaptureImportError('Decoded output exceeds the configured import limit.')
                if not sparse and represented != packet_count:
                    raise CaptureImportError('The decoded frame count differs from the original capture section.')
                pdml.unlink()
                offset += packet_count
            output.write(b'\n</pdml>')
            if output.tell() > max_output:
                raise CaptureImportError('Decoded output exceeds the configured import limit.')
        return True
    finally:
        # A cancelled decoder may still hold these paths until the job stops it.
        with suppress(OSError):
            capture.unlink(missing_ok=True)
        with suppress(OSError):
            pdml.unlink(missing_ok=True)


def _merge_pdml_frames(decoded, alternatives, choices, cancelled, max_output, *, sparse=False, project=None):
    merged = decoded.with_name('merged.pdml.gz' if sparse else 'merged.pdml')
    with ExitStack() as stack:
        paths = [decoded, *alternatives.values()]
        readers = [_pdml_packets(stack.enter_context(path.open('rb'))) for path in paths]
        if sparse:
            # The filtered alternative includes only packets containing the protocol.
            candidate, = readers[1:]
            replacements = (packet for packet in candidate if int(field(packet, 'frame.number')) in choices)
            rows = ((packet, next(replacements)) if frame in choices else (packet,)
                    for frame, packet in enumerate(readers[0], 1))
        else:
            rows = zip(*readers, strict=True)
        output = stack.enter_context(gzip.open(merged, 'wb', compresslevel=1) if sparse else merged.open('wb'))
        size = 0
        output.write(b'<?xml version="1.0" encoding="utf-8"?>\n<pdml>\n')
        for frame, packets in enumerate(rows, 1):
            if cancelled():
                raise CaptureImportError('Import cancelled.')
            if any(field(packet, 'frame.number') != str(frame) for packet in packets):
                raise ET.ParseError('Decoder outputs disagree on packet sequence')
            alternative_packets = dict(zip(alternatives, packets[1:], strict=not sparse))
            packet = alternative_packets.get(choices.get(frame), packets[0])
            if project:
                packet = project(frame, packet)
            size += output.write(ET.tostring(packet, encoding='utf-8'))
            if size > max_output:
                raise CaptureImportError('Decoded output exceeds the configured import limit.')
        output.write(b'</pdml>\n')
    if sparse:
        decoded.unlink()
        return merged
    merged.replace(decoded)
    return decoded


def _recover_rls_frames(decoded, selected, run_decoder, cancelled, max_output):
    trial = decoded.with_name('radio-candidate.pdml')
    digest = _profile_digest(RLS_PROFILE)
    flags = [flag for name in (*selected, RLS_PROFILE) for flag in DECODER_PROFILES[name][1]]
    flags.extend(('-Y', 'ueransim_rls'))
    try:
        if not run_decoder(trial, RLS_PROFILE, flags):
            return decoded, {}
        frames = set()
        _auto_decoder_probe(trial, cancelled, (RLS_PROFILE,), confirmed_frames=frames)
        if not frames:
            return decoded, {}
        merged = _merge_pdml_frames(decoded, {RLS_PROFILE: trial}, dict.fromkeys(frames, RLS_PROFILE), cancelled, max_output,
                           sparse=True)
        return merged, {RLS_PROFILE: digest}
    finally:
        trial.unlink(missing_ok=True)


def _combine_sctp_decodes(decoded, available, selected, run_decoder, cancelled, max_output, *, preserve_frames=()):
    # Both alternatives use RFC 9260's unspecified PPID. Test each against
    # the same capture and retain a frame only where a single interpretation
    # passes the protocol and payload-boundary checks.
    if not all(name in available for name in _AUTO_SCTP_PROFILES):
        return {}, None
    candidates = {}
    arguments = [flag for name in selected for flag in DECODER_PROFILES[name][1]]
    for profile in _AUTO_SCTP_PROFILES:
        path = decoded.with_name(profile + '.pdml')
        digest = _profile_digest(profile)
        frames = set()
        if run_decoder(path, profile, [*arguments, *DECODER_PROFILES[profile][1]]):
            _auto_decoder_probe(path, cancelled, (profile,), confirmed_frames=frames)
            frames.difference_update(preserve_frames)
        if frames:
            candidates[profile] = (path, digest, frames)
        else:
            path.unlink(missing_ok=True)

    choices = {}
    for profile, (_, _, frames) in candidates.items():
        for frame in frames:
            choices[frame] = None if frame in choices else profile
    used = {profile for profile in choices.values() if profile is not None}
    if used:
        _merge_pdml_frames(decoded, {name: candidates[name][0] for name in used}, choices, cancelled, max_output)
    for path, _, _ in candidates.values():
        path.unlink()
    if not used:
        return {}, None
    return ({profile: candidates[profile][1] for profile in _AUTO_SCTP_PROFILES if profile in used},
            {frame for frame, profile in choices.items() if profile == M3UA_PPID0_PROFILE})


def _checked_m2pa_sccp(packet, mtp3_octets):
    mtp3 = packet.findall('proto[@name="mtp3"]')
    sccp = packet.findall('proto[@name="sccp"]')
    m2pa = packet.findall('proto[@name="m2pa"]')
    if len(mtp3) != 1 or len(sccp) != 1 or len(m2pa) != 1:
        return None
    carrier, = m2pa
    frame = int(field(packet, 'frame.number', '0'))
    # RFC 4165 §2.3.1: User Data follows the 16-byte header
    # and one priority/spare octet, then carries the MTP3 SIO and SIF.
    if (carrier not in _sctp_adaptation_layers(packet, False, frame)
            or field(carrier, 'm2pa.type') != '1' or field(mtp3[0], 'mtp3.service_indicator') != '0x03'):
        return None
    start = int(carrier.get('pos', '-1'))
    end = start + int(field(carrier, 'm2pa.length', '0'))
    sccp_start = start + 17 + mtp3_octets
    if (mtp3[0].get('pos') != str(start + 17) or mtp3[0].get('size') != str(mtp3_octets)
            or sccp[0].get('pos') != str(sccp_start) or sccp[0].get('size') != str(end - sccp_start)):
        return None
    return mtp3[0], sccp[0], sccp_start, end


def _japanese_mtp3_udt(packet):
    parts = _checked_m2pa_sccp(packet, 6)
    if parts is None:
        return False
    mtp3, sccp, start, end = parts
    # Upper-layer MAP/TCAP warnings do not invalidate the routing label
    # when M2PA, MTP3 and the complete SCCP envelope are confirmed.
    if any(layer.find('.//proto[@name="_ws.malformed"]') is not None for layer in (mtp3, sccp)):
        return False
    if (field(mtp3, 'mtp3.sls_spare') != '0x00' or field(sccp, 'sccp.message_type') != '0x09'
            or field(sccp, 'sccp.class') not in ('0x00', '0x01')):
        return False
    return _complete_sccp_udt(sccp, start, end)


def _complete_sccp_udt(sccp, start, end):
    # Q.713 UDT: three mandatory variable parameters. Require the decoded
    # pointers and parameter lengths to account for the complete SCCP PDU.
    return _sccp_udt_data_start(sccp, start, end) is not None


def _sccp_udt_data_start(sccp, start, end):
    lengths = {}
    for node in fields(sccp, 'sccp.parameter_length'):
        position, value = node.get('pos'), node.get('show', '')
        if position in lengths or not re.fullmatch(r'[0-9]{1,3}', value):
            return None
        lengths[position] = int(value)
    next_parameter = start + 5
    for index in range(1, 4):
        pointer = fields(sccp, f'sccp.variable_pointer{index}')
        pointer_pos = start + 1 + index
        length = lengths.get(str(next_parameter), 0)
        if (len(pointer) != 1 or pointer[0].get('pos') != str(pointer_pos) or not 1 <= length <= 255
                or pointer[0].get('show') != str(next_parameter - pointer_pos)):
            return None
        parameter_value = next_parameter + 1
        next_parameter = parameter_value + length
        if next_parameter > end:
            return None
    return parameter_value if next_parameter == end else None


def _try_japanese_mtp3(decoded, selected, run_decoder, cancelled, max_output):
    # Probe frames with an invalid SCCP type under ITU framing without
    # applying an MTP3 preference to the other frames in a mixed capture.
    frames = set()
    with decoded.open('rb') as stream:
        for packet in _pdml_packets(stream):
            if cancelled():
                raise CaptureImportError('Import cancelled.')
            if packet.find('proto[@name="mtp3"]') is None:
                continue
            parts = _checked_m2pa_sccp(packet, 5)
            if parts and field(parts[1], 'sccp.message_type') == '0x00':
                frames.add(int(field(packet, 'frame.number')))
    if not frames:
        return {}

    trial = decoded.with_name('mtp3.pdml')
    options = [flag for name in selected for flag in DECODER_PROFILES[name][1]]
    for standard in ('ANSI', 'Chinese ITU'):
        if not run_decoder(trial, standard, [*options, '-o', 'mtp3.standard:' + standard]):
            trial.unlink(missing_ok=True)
            return {}
        with trial.open('rb') as stream:
            for packet in _pdml_packets(stream):
                if cancelled():
                    raise CaptureImportError('Import cancelled.')
                frame = int(field(packet, 'frame.number', '0'))
                if (frame in frames and packet.find('proto[@name="sccp"]') is not None
                        and packet.find('.//proto[@name="_ws.malformed"]') is None):
                    frames.remove(frame)
        if not frames:
            trial.unlink()
            return {}

    digest = _profile_digest(MTP3_JAPAN_PROFILE)
    if run_decoder(trial, MTP3_JAPAN_PROFILE, [*options, *DECODER_PROFILES[MTP3_JAPAN_PROFILE][1]]):
        validated = set()
        with trial.open('rb') as stream:
            for packet in _pdml_packets(stream):
                if cancelled():
                    raise CaptureImportError('Import cancelled.')
                frame = int(field(packet, 'frame.number', '0'))
                if frame in frames and _japanese_mtp3_udt(packet):
                    validated.add(frame)
        if validated:
            _merge_pdml_frames(decoded, {MTP3_JAPAN_PROFILE: trial},
                               dict.fromkeys(validated, MTP3_JAPAN_PROFILE), cancelled, max_output)
            trial.unlink()
            return {MTP3_JAPAN_PROFILE: digest}
    trial.unlink(missing_ok=True)
    return {}


def _observed_vlan_stack(packet):
    tags = [fields(layer, 'vlan.id') for layer in packet.findall('proto[@name="vlan"]')]
    if not all(len(tag) == 1 and re.fullmatch(r'[0-9]{1,4}', tag[0].get('show', ''))
               and int(tag[0].get('show')) <= 4095 for tag in tags):
        return None
    return tuple(int(tag[0].get('show')) for tag in tags)


def _m2ua_ansi_candidate(packet, frame):
    chunks = packet.findall('proto[@name="sctp"]/field[@name="sctp.chunk"]')
    if sum(field(chunk, 'sctp.chunk_type') in ('0', '64') for chunk in chunks) != 1:
        return None
    carriers = [layer for layer in _sctp_adaptation_layers(packet, False, frame)
                if layer.get('name') == 'm2ua' and _label(layer) == 'M2UA DATA']
    return carriers[0] if len(carriers) == 1 else None


def _m2pa_24bit_candidates(original, trial, frames, cancelled):
    if not frames:
        return set(), set()
    accepted, ambiguous = set(), set()
    try:
        with trial.open('rb') as stream, closing(capture_packets(original, original.stat().st_size)) as records:
            for frame, (packet, record) in enumerate(zip(_pdml_packets(stream), records, strict=True), 1):
                if cancelled():
                    raise CaptureImportError('Import cancelled.')
                if frame not in frames:
                    continue
                _, _, captured, _, raw = record
                # Reject bundled payloads: projection retains exactly one
                # application PDU beyond the verified SCTP DATA chunk.
                chunks = packet.findall('proto[@name="sctp"]/field[@name="sctp.chunk"]')
                if (sum(field(chunk, 'sctp.chunk_type') in ('0', '64') for chunk in chunks) != 1
                        or field(packet, 'frame.number') != str(frame)
                        or field(packet, 'frame.cap_len') != str(captured)):
                    continue
                if (parts := _checked_m2pa_sccp(packet, 8)) and m2pa_24bit_sccp_matches(raw, *parts):
                    _, _, start, end = parts
                    (ambiguous if has_competing_sccp_layout(raw, start, end) else accepted).add(frame)
    except CaptureImportError:
        raise
    except (ValueError, PcapngLoadError, KeyError, AttributeError, RuntimeError, struct.error):
        # Keep the baseline decode if the independent record reader could
        # not bind its packet offsets to this capture.
        return set(), set()
    return accepted, ambiguous


def _try_ansi_mtp3(decoded, selected, run_decoder, cancelled, max_output, *, original):
    frames, m2pa_frames = set(), set()
    with decoded.open('rb') as stream:
        for packet in _pdml_packets(stream):
            if cancelled():
                raise CaptureImportError('Import cancelled.')
            frame = int(field(packet, 'frame.number', '0'))
            if (field(packet, 'sccp.message_type') in ('0x00', '0x01')
                    and _m2ua_ansi_candidate(packet, frame) is not None):
                frames.add(frame)
            if _checked_m2pa_sccp(packet, 5):
                m2pa_frames.add(frame)
    if not (frames or m2pa_frames):
        return {}
    trial = decoded.with_name('mtp3-ansi.pdml')
    options = [flag for name in selected for flag in DECODER_PROFILES[name][1]]
    try:
        if not run_decoder(trial, MTP3_ANSI_PROFILE, [*options, *DECODER_PROFILES[MTP3_ANSI_PROFILE][1]]):
            return {}
        validated = {}
        with trial.open('rb') as stream:
            for packet in _pdml_packets(stream):
                if cancelled():
                    raise CaptureImportError('Import cancelled.')
                frame = int(field(packet, 'frame.number', '0'))
                if frame not in frames or (carrier := _m2ua_ansi_candidate(packet, frame)) is None:
                    continue
                layers = [packet.findall(f'proto[@name="{name}"]')
                          for name in ('mtp3', 'sccp', 'ansi_tcap', 'ansi_map')]
                if any(len(nodes) != 1 for nodes in layers):
                    continue
                mtp3, sccp, tcap, _ = (nodes[0] for nodes in layers)
                tags = [tag for tag in fields(carrier, 'm2ua.parameter_tag') if tag.get('show') == '0x0300']
                if len(tags) != 1:
                    continue
                try:
                    tag_pos = int(tags[0].get('pos', ''))
                    lengths = [int(node.get('show', '')) for node in fields(carrier, 'm2ua.parameter_length')
                               if node.get('pos') == str(tag_pos + 2)]
                    start = int(sccp.get('pos', ''))
                    end = start + int(sccp.get('size', ''))
                    tcap_start = int(tcap.get('pos', ''))
                    tcap_size = int(tcap.get('size', ''))
                    carrier_start = int(carrier.get('pos', ''))
                    carrier_end = carrier_start + int(field(carrier, 'm2ua.message_length'))
                except ValueError:
                    continue
                address_warnings = {marker for address in sccp.iter('field')
                                    if address.get('name') in ('sccp.called.ni', 'sccp.calling.ni')
                                    and address.find('.//field[@name="sccp.international_standard_address"]') is not None
                                    for marker in address.findall('proto[@name="_ws.malformed"]')}
                if (carrier_start + 8 <= tag_pos and end <= carrier_end
                        and mtp3.get('pos') == str(tag_pos + 4) and mtp3.get('size') == '8'
                        and start == tag_pos + 12 and lengths == [end - tag_pos]
                        and tcap_size > 0 and tcap_start + tcap_size == end
                        and field(sccp, 'sccp.message_type') == '0x09'
                        and field(sccp, 'sccp.class') in ('0x00', '0x01')
                        and set(packet.findall('.//proto[@name="_ws.malformed"]')) <= address_warnings
                        and _sccp_udt_data_start(sccp, start, end) == tcap_start):
                    validated[frame] = MTP3_ANSI_PROFILE
        m2pa_verified, m2pa_ambiguous = _m2pa_24bit_candidates(original, trial, m2pa_frames, cancelled)
        validated.update(dict.fromkeys(m2pa_verified, MTP3_ANSI_PROFILE))
        if not (validated or m2pa_ambiguous):
            return {}

        def project(frame, packet):
            if frame in m2pa_ambiguous:
                return without_m2pa_routing(packet)
            return limit_recovered_m2pa(packet) if frame in m2pa_verified else packet

        _merge_pdml_frames(decoded, {MTP3_ANSI_PROFILE: trial}, validated, cancelled, max_output, project=project)
        return {MTP3_ANSI_PROFILE: _profile_digest(MTP3_ANSI_PROFILE)} if validated else {}
    finally:
        trial.unlink(missing_ok=True)


def _diameter_fragment_path(packet, transport, carrier, location):
    if (carrier['transport'] != 'SCTP' or transport not in list(packet)
            or packet.find('.//proto[@name="_ws.malformed"]') is not None):
        return None
    if len(fields(transport, 'sctp.assoc_index')) != 1:
        return None
    association = _sctp_association(transport, location)
    transport_layers = list(packet)[:list(packet).index(transport)]
    networks = [layer for layer in transport_layers if layer.get('name') in ('ip', 'ipv6')]
    if (not association or len(networks) != 1
            or any(layer.get('name') in ('udp', 'tcp', 'sctp') for layer in transport_layers)):
        return None
    network, = networks
    fields_by_layer = (
        (network, [f'{network.get("name")}.{side}' for side in ('src', 'dst')]),
        (transport, ['sctp.srcport', 'sctp.dstport', 'sctp.verification_tag']),
    )
    if any(len(fields(layer, name)) != 1 for layer, names in fields_by_layer for name in names):
        return None
    tags = _observed_vlan_stack(packet)
    if tags is None:
        return None
    return (association['scope'], tags, carrier['src'], carrier['dst'], carrier['src_port'],
            carrier['dst_port'], field(transport, 'sctp.verification_tag'))


def _diameter_data_fragment(chunk):
    # RFC 9260 §§3.3.1 and 6.9. Each decoded field must be unambiguous.
    names = ('chunk_type', 'chunk_length', 'data_tsn_raw', 'data_payload_proto_id',
             'data_sid', 'data_ssn', 'data_u_bit', 'data_b_bit', 'data_e_bit')
    if any(len(fields(chunk, 'sctp.' + name)) != 1 for name in names):
        return None
    size, tsn = (field(chunk, f'sctp.{name}') for name in ('chunk_length', 'data_tsn_raw'))
    ppid = field(chunk, 'sctp.data_payload_proto_id')
    if (field(chunk, 'sctp.chunk_type') != '0' or ppid not in ('0', '46')
            or not re.fullmatch(r'[0-9]{1,5}', size) or not 16 < int(size) <= 65535
            or not re.fullmatch(r'[0-9]{1,10}', tsn) or not 0 <= int(tsn) < 2**32):
        return None
    stream = tuple(field(chunk, f'sctp.data_{name}') for name in ('sid', 'ssn', 'u_bit'))
    first, last = (field(chunk, f'sctp.data_{side}_bit') for side in ('b', 'e'))
    if not all(stream) or first not in ('True', 'False') or last not in ('True', 'False'):
        return None
    return (int(size) - 16, int(tsn), (ppid, *stream), first == 'True', last == 'True')


def _diameter_sctp_chunks(transports, packet, parents):
    chunks = transports[0].findall('field[@name="sctp.chunk"]')
    for continuation in transports[1:]:
        # PDML may put later chunks under another SCTP element, with no
        # common header. Require contiguous byte positions and an exact owner.
        if not chunks or parents.get(continuation) is not packet:
            return None
        last_position = chunks[-1].get('pos', '')
        last_length = field(chunks[-1], 'sctp.chunk_length')
        if (not re.fullmatch(r'[0-9]{1,9}', last_position)
                or not re.fullmatch(r'[0-9]{1,5}', last_length) or not 4 <= int(last_length) <= 65535):
            return None
        next_position = str(int(last_position) + (int(last_length) + 3) // 4 * 4)
        if continuation.get('pos') != next_position or not len(continuation):
            return None
        if (continuation[0].get('pos') != next_position
                or any(child.get('name') != 'sctp.chunk' for child in continuation)):
            return None
        chunks.extend(continuation)
    return chunks


def _diameter_sctp_reassembly(proto, chunks, frame, path, prior_fragments):
    groups = [(chunk, group) for chunk in chunks for group in chunk.findall('field[@name="sctp.fragments"]')]
    if len(groups) != 1:
        return False
    (owner, group), = groups
    if not (final := _diameter_data_fragment(owner)):
        return False
    fragments = group.findall('field[@name="sctp.fragment"]')
    frame_labels = [node.get('show', '') for node in fragments]
    if len(frame_labels) < 2 or any(not re.fullmatch(r'[1-9][0-9]{0,8}', ref) for ref in frame_labels):
        return False
    references = list(map(int, frame_labels))
    if references[-1] != frame or references != sorted(references):
        return False
    # Several DATA chunks can share a capture frame. Match each fragment to
    # its expected TSN and require its own packet to prove the same path.
    current = [(path, fragment) for chunk in chunks[:chunks.index(owner)]
               if (fragment := _diameter_data_fragment(chunk))]
    if any(fragment[1] == final[1] for _, fragment in current):
        return False
    first_tsn = (final[1] - len(references) + 1) % 2**32
    parts = []
    for index, reference in enumerate(references[:-1]):
        observations = current if reference == frame else prior_fragments.get(reference, ())
        tsn = (first_tsn + index) % 2**32
        matches = [(scope, part) for scope, part in observations if part[1] == tsn]
        if len(matches) != 1 or matches[0][0] != path:
            return False
        parts.append(matches[0][1])
    parts.append(final)
    total = sum(part[0] for part in parts)
    if str(total) != proto.get('size') or str(total) != field(proto, 'diameter.length'):
        return False
    return all(
        node.get('size') == str(size)
        and stream == final[2] and first == (index == 0) and last == (index == len(parts) - 1)
        for index, (node, (size, _, stream, first, last)) in enumerate(zip(fragments, parts))
    )


def _diameter_sctp_payload(proto, chunks):
    # RFC 6733 assigns PPID 46 to cleartext. A decoded message on PPID 0
    # can also supply evidence when it owns the entire observed DATA chunk.
    position = proto.get('pos', '')
    length = field(proto, 'diameter.length')
    if (not re.fullmatch(r'[0-9]{1,9}', position) or not re.fullmatch(r'[0-9]{1,5}', length)
            or int(length) < 20 or int(length) % 4 or length != proto.get('size')):
        return False
    return sum(
        field(chunk, 'sctp.chunk_type') == '0'
        and field(chunk, 'sctp.data_payload_proto_id') in ('0', '46')
        and field(chunk, 'sctp.data_b_bit') == field(chunk, 'sctp.data_e_bit') == 'True'
        and chunk.get('pos') == str(int(position) - 16)
        and field(chunk, 'sctp.chunk_length') == str(int(length) + 16)
        for chunk in chunks
    ) == 1


def _sctp_association(transport, location):
    if transport is not None and transport.get('name') == 'sctp':
        indexes = fields(transport, 'sctp.assoc_index')
        if len(indexes) != 1:
            return None
        index = indexes[0].get('show', '')
        # Wireshark exposes the unsigned value 65535 for disabled or missing indexes.
        if re.fullmatch(r'[0-9]{1,5}', index) and int(index) < 65535:
            section = location.get('sectionNumber', '')
            interface = location['interfaceId']
            return {'index': index, 'section': section, 'interfaceId': interface,
                    'scope': f'{section}/{interface}/{index}'}


class CaptureImportStore:
    def __init__(self, root, executable=None, *, timeout=120, max_output=512 * 1024 * 1024):
        self.root = capture_root(root)
        self.executable = executable or os.environ.get('CALLFLOW_TSHARK_PATH') or shutil.which('tshark')
        self.timeout = timeout
        self.max_output = max_output
        self.lock = threading.RLock()
        self.workers = ThreadPoolExecutor(max_workers=2, thread_name_prefix='capture-import')
        self.running = {}
        self.version = None
        self.available_profiles = None
        self.inconclusive_profiles = set()
        self.decoder_preferences = None

    def _decoder_environment(self):
        profile = self.root / 'decoder-profile'
        profile.mkdir(parents=True, exist_ok=True)
        environment = {**os.environ, 'WIRESHARK_CONFIG_DIR': decoder_path(profile)}
        if time_zone := environment.get('CALLFLOW_TSHARK_TIME_ZONE'):
            environment['TZ'] = time_zone
        return environment

    def _verified_profiles(self):
        if self.available_profiles is None:
            profiles = []
            for profile, (protocol, options) in DECODER_PROFILES.items():
                if profile == RLS_PROFILE and not RLS_DISSECTOR.is_file():
                    continue
                try:
                    result = subprocess.run([str(self.executable), '-G', 'protocols', *options], capture_output=True,
                                            encoding='utf-8', errors='replace', timeout=10,
                                            creationflags=_creationflags(), env=self._decoder_environment())
                    if result.returncode == 0 and any(
                            row.split('\t')[2:3] == [protocol] for row in result.stdout.splitlines()):
                        profiles.append(profile)
                except (OSError, subprocess.SubprocessError) as error:
                    self.inconclusive_profiles.add(profile)
                    logger.debug('Capture decoder profile probe interrupted for %s (%s)',
                                 profile, type(error).__name__)
            self.available_profiles = profiles
        return self.available_profiles

    def preflight(self):
        if not self.executable:
            return {'available': False, 'reason': 'TShark is not configured on the application server.'}
        if self.version is None:
            try:
                # A cold Windows TShark start can exceed ten seconds while its
                # bundled libraries initialize. Keep preflight bounded, but do
                # not reject a valid decoder during normal startup.
                result = subprocess.run([str(self.executable), '--version'], capture_output=True,
                                        text=True, timeout=30, creationflags=_creationflags())
                if result.returncode or 'TShark' not in result.stdout:
                    raise CaptureImportError('TShark preflight failed.')
                self.version = result.stdout.splitlines()[0]
            except (OSError, subprocess.SubprocessError, CaptureImportError):
                return {'available': False, 'reason': 'The configured TShark executable could not be verified.'}
        with self.lock:
            if self.decoder_preferences is None:
                self.decoder_preferences = list(BASE_PREFERENCES)
                try:
                    result = subprocess.run([str(self.executable), '-G', 'currentprefs'], capture_output=True,
                                            encoding='utf-8', errors='replace', timeout=10,
                                            creationflags=_creationflags(), env=self._decoder_environment())
                    if result.returncode == 0 and re.search(r'^#?sctp\.association_index:', result.stdout, re.MULTILINE):
                        self.decoder_preferences.append(SCTP_ASSOCIATION_PREFERENCE)
                except (OSError, subprocess.SubprocessError):
                    pass
            return {'available': True, 'version': self.version,
                    'profiles': self._verified_profiles()}

    def directory(self, owner, identity):
        if not IDENTITY.fullmatch(str(identity)):
            raise FileNotFoundError
        return self.root / str(int(owner)) / identity

    def read(self, owner, identity):
        directory = self.directory(owner, identity)
        try:
            return json.loads((directory / 'job.json').read_text(encoding='utf-8'))
        except (OSError, ValueError) as exc:
            raise FileNotFoundError from exc

    def public_job(self, owner, identity):
        data = self.read(owner, identity)
        directory = self.directory(owner, identity)
        if self._upload_can_resume(directory, data) or (
                data['state'] in ACTIVE and not self._running_here(owner, identity)):
            with job_lock(directory):
                data = self.read(owner, identity)
                self._resume_upload(directory, data)
                if data['state'] in ACTIVE:
                    try:
                        self._schedule(owner, directory, data, recovering=True)
                    except CaptureQueueFull:
                        pass
                    except CaptureSourceUnavailable as error:
                        self._request_source(directory, data, error)
                    except CaptureImportError as error:
                        data.update(state='failed', error=str(error))
                        _json_write(directory / 'job.json', data)
        return self._public(data)

    @staticmethod
    def _public(data):
        result = {key: value for key, value in data.items()
                  if key not in ('runtime', 'attempt', 'resultDirectory', 'stagedUpload', 'nodeConfig', 'fxt',
                                 'analysisProfile', 'rotationDirectory', 'expectedParts')}
        config = data.get('nodeConfig')
        if config:
            result['nodeConfig'] = {key: config[key] for key in ('filename', 'kind', 'sha256')}
        if template := data.get('fxt'):
            result['fxt'] = {key: template[key] for key in ('filename', 'sha256')}
        if profile := data.get('analysisProfile'):
            result['analysisProfile'] = {key: profile[key] for key in ('id', 'label', 'sha256')}
            if 'ftpControlPort' in profile:
                result['analysisProfile']['ftpControlPort'] = profile['ftpControlPort']
        return result

    @staticmethod
    def _upload_can_resume(directory, data):
        return data['state'] == AWAITING_UPLOAD and (
            data.get('stagedUpload') or (
                not data.get('sha256') and not data.get('error') and (directory / 'original').is_file()))

    @staticmethod
    def _request_source(directory, data, error):
        data.pop('stagedUpload', None)
        if 'size' in data:
            data.setdefault('expectedSize', data['size'])
        data.update(state=AWAITING_UPLOAD, error=str(error))
        _json_write(directory / 'job.json', data)

    @staticmethod
    def _queue_source(directory, data):
        data.pop('stagedUpload', None)
        data.pop('error', None)
        data['state'] = 'queued'
        _json_write(directory / 'job.json', data)

    def _resume_upload(self, directory, data):
        if not self._upload_can_resume(directory, data):
            return
        original = directory / 'original'
        staged_name = data.get('stagedUpload')
        try:
            if staged_name:
                if not UPLOAD_FILE.fullmatch(staged_name):
                    raise CaptureSourceUnavailable()
                staged = directory / staged_name
                source = staged if staged.is_file() else original
                self._verified_source(source, data)
                if source == staged:
                    os.replace(staged, original)
            else:
                # Older intents may have installed a validated original before recording its hash.
                size = original.stat().st_size
                with original.open('rb') as source:
                    fmt = capture_format(source.read(24))
                if size != data.get('expectedSize') or size < (24 if fmt == 'pcap' else 28):
                    raise CaptureSourceUnavailable()
                data.update(format=fmt, size=size, sha256=_sha256(original))
        except CaptureSourceUnavailable as error:
            self._request_source(directory, data, error)
            if staged_name and UPLOAD_FILE.fullmatch(staged_name):
                with suppress(OSError):
                    (directory / staged_name).unlink(missing_ok=True)
            return
        except (OSError, CaptureImportError):
            if staged_name:
                raise
            self._request_source(directory, data, CaptureSourceUnavailable())
            return
        self._queue_source(directory, data)

    def _decoder_settings(self, decoder_profile):
        capabilities = self.preflight()
        if not capabilities['available']:
            raise CaptureImportError(capabilities['reason'])
        if decoder_profile not in ('default', 'auto') and decoder_profile not in capabilities['profiles']:
            raise CaptureImportError('The selected capture decoder profile is unavailable.')
        settings = {'decoder': capabilities['version'], 'decoderProfile': decoder_profile,
                    'decoderPreferences': self.decoder_preferences}
        if decoder_profile in DECODER_PROFILES:
            settings['decoderProfileSha256'] = _profile_digest(decoder_profile)
        return settings

    def reserve(self, owner, identity, filename, size, max_bytes, decoder_profile='default', node_config=None, *,
                fxt=None, analysis_profile=None, parts=None, ftp_control_port=None):
        if not isinstance(identity, str) or not IDENTITY.fullmatch(identity):
            raise CaptureImportError('Invalid capture import ID.')
        if not isinstance(filename, str) or type(size) is not int or not 0 < size <= max_bytes:
            raise CaptureImportError('A capture file within the upload limit is required.')
        if parts is not None:
            if not mergecap_path(self.executable):
                raise CaptureImportError('Joining capture parts requires mergecap on the application server.')
            if (not isinstance(parts, list) or not 2 <= len(parts) <= MAX_ROTATION_PARTS
                    or any(not isinstance(part, dict) or set(part) != {'filename', 'size'}
                           or not isinstance(part['filename'], str) or type(part['size']) is not int
                           or not 24 <= part['size'] <= max_bytes for part in parts)
                    or sum(part['size'] for part in parts) != size):
                raise CaptureImportError('Send the names and sizes of the ordered capture parts.')
            parts = [{'filename': capture_name(part['filename']), 'size': part['size']} for part in parts]
        settings = self._decoder_settings(decoder_profile)
        try:
            config = parse_node_config(node_config)
            template = parse_fxt(fxt)
            profile = snapshot_analysis_profile(analysis_profile, ftp_control_port=ftp_control_port)
        except ValueError as error:
            raise CaptureImportError(str(error)) from None
        directory = self.directory(owner, identity)
        directory.mkdir(parents=True, exist_ok=True)
        name = capture_name(filename)
        with job_lock(directory):
            try:
                data = self.read(owner, identity)
            except FileNotFoundError:
                data = {'id': identity, 'state': AWAITING_UPLOAD, 'filename': name,
                        'expectedSize': size, 'retained': False, **settings}
                if parts is not None:
                    data['expectedParts'] = parts
                if config:
                    data['nodeConfig'] = config
                if template:
                    data['fxt'] = template
                if profile:
                    data['analysisProfile'] = profile
                _json_write(directory / 'job.json', data)
            if data['filename'] != name or data.get('expectedSize') != size:
                raise CaptureImportError('This import belongs to a different file.')
            if data.get('expectedParts') != parts:
                raise CaptureImportError('This import belongs to a different set of capture parts.')
            if config and data.get('nodeConfig') != config:
                raise CaptureImportError('This import uses a different node mapping. Cancel it to start with another mapping.')
            if template and data.get('fxt') != template:
                raise CaptureImportError('This import uses a different FXT template. Cancel it to start with another template.')
            if profile:
                saved_profile = data.get('analysisProfile') or {}
                if any(saved_profile.get(key) != profile.get(key) for key in ('id', 'ftpControlPort')):
                    raise CaptureImportError('This import uses a different analysis profile or FTP control port.')
        return self.public_job(owner, identity)

    def create(self, owner, stream, filename, max_bytes, decoder_profile='default', *, import_id=None):
        if import_id is None:
            identity = uuid.uuid4().hex
            initial = self._decoder_settings(decoder_profile)
            directory = self.directory(owner, identity)
            directory.mkdir(parents=True)
            data = {'id': identity, 'state': AWAITING_UPLOAD,
                    'filename': Path(filename.replace('\\', '/')).name[:180] or 'capture.pcap',
                    'retained': False, **initial}
        else:
            identity = import_id
            directory = self.directory(owner, identity)
            data = self.read(owner, identity)
            if data['state'] == 'cancelled':
                return self._public(data)
            if data.get('expectedParts'):
                raise CaptureImportError('Upload all capture parts together in their recorded order.')
        temporary = directory / ('upload-' + uuid.uuid4().hex)
        digest, size = hashlib.sha256(), 0
        checkpointed = False
        try:
            with temporary.open('wb') as target:
                while chunk := stream.read(1024 * 1024):
                    size += len(chunk)
                    if size > max_bytes:
                        raise CaptureImportError('Capture exceeds the configured upload limit.')
                    digest.update(chunk)
                    target.write(chunk)
            if data.get('expectedSize', size) != size:
                raise CaptureImportError('The upload is incomplete. Select the original file again.')
            with temporary.open('rb') as source:
                fmt = capture_format(source.read(24))
            if size < (24 if fmt == 'pcap' else 28):
                raise CaptureImportError('The capture header is incomplete.')
            digest = digest.hexdigest()
            with job_lock(directory):
                if import_id is not None:
                    data = self.read(owner, identity)
                    if data['state'] == 'cancelled':
                        return self._public(data)
                    self._resume_upload(directory, data)
                if data.get('sha256') and data['sha256'] != digest:
                    raise CaptureImportError('This import belongs to a different file.')
                expected_capture = (data.get('nodeConfig') or {}).get('pcapSha256')
                if expected_capture and expected_capture != digest:
                    raise CaptureImportError('This topology belongs to a different PCAP. Select the matching capture.')
                if data['state'] == AWAITING_UPLOAD:
                    # Record the validated bytes before moving them to either side of a restart.
                    data.update(format=fmt, size=size, sha256=digest, stagedUpload=temporary.name)
                    _json_write(directory / 'job.json', data)
                    checkpointed = True
                    os.replace(temporary, directory / 'original')
                    self._queue_source(directory, data)
                    try:
                        self._schedule(owner, directory, data)
                    except CaptureQueueFull:
                        pass
        finally:
            if not checkpointed:
                temporary.unlink(missing_ok=True)
        return self.public_job(owner, identity)

    def create_rotation(self, owner, identity, uploaded, max_bytes):
        directory = self.directory(owner, identity)
        data = self.read(owner, identity)
        if data['state'] == 'cancelled':
            return self._public(data)
        expected = data.get('expectedParts')
        if expected is None or len(uploaded) != len(expected):
            raise CaptureImportError('Upload all capture parts together in their recorded order.')
        merger = mergecap_path(self.executable)
        if merger is None:
            raise CaptureImportError('Joining capture parts requires mergecap on the application server.')
        original_parts = directory / ('rotation-' + uuid.uuid4().hex)
        joined = directory / ('upload-' + uuid.uuid4().hex)
        original_parts.mkdir()
        checkpointed = False
        try:
            try:
                records = stage_rotation(uploaded, expected, original_parts, joined, merger,
                                         max_bytes, self.timeout, capture_format)
            except ValueError as error:
                raise CaptureImportError(str(error)) from None
            digest = _sha256(joined)
            with job_lock(directory):
                data = self.read(owner, identity)
                if data['state'] == 'cancelled':
                    return self._public(data)
                self._resume_upload(directory, data)
                if data.get('rotationParts') and data['rotationParts'] != records:
                    raise CaptureImportError('This import belongs to a different set of capture parts.')
                if data.get('sha256') and data['sha256'] != digest:
                    raise CaptureImportError('The joined capture changed. Start a new import.')
                expected_capture = (data.get('nodeConfig') or {}).get('pcapSha256')
                if expected_capture and expected_capture != digest:
                    raise CaptureImportError('This topology belongs to a different PCAP.')
                if data['state'] == AWAITING_UPLOAD:
                    data.update(format='pcapng', size=joined.stat().st_size, sha256=digest, stagedUpload=joined.name,
                                rotationDirectory=original_parts.name, rotationParts=records)
                    _json_write(directory / 'job.json', data)
                    checkpointed = True
                    os.replace(joined, directory / 'original')
                    self._queue_source(directory, data)
                    with suppress(CaptureQueueFull):
                        self._schedule(owner, directory, data)
        finally:
            if not checkpointed:
                joined.unlink(missing_ok=True)
                shutil.rmtree(original_parts)
        return self.public_job(owner, identity)

    def original_part(self, owner, identity, ordinal):
        data = self.read(owner, identity)
        parts = data.get('rotationParts', ())
        folder = data.get('rotationDirectory', '')
        if data['state'] != 'ready' or not 1 <= ordinal <= len(parts) or not ROTATION_DIRECTORY.fullmatch(folder):
            raise FileNotFoundError
        path = self.directory(owner, identity) / folder / f'{ordinal}.capture'
        self._verified_source(path, parts[ordinal - 1])
        return path, parts[ordinal - 1]['filename']

    def _running_here(self, owner, identity):
        with self.lock:
            future = self.running.get((owner, identity))
            return future is not None and not future.done()

    @staticmethod
    def _verified_source(source, data):
        try:
            valid = source.stat().st_size == data.get('size') and _sha256(source) == data.get('sha256')
        except OSError:
            valid = False
        if not valid:
            raise CaptureSourceUnavailable()

    def _schedule(self, owner, directory, data, *, recovering=False):
        lease = try_lock(directory / 'decode.lock')
        if lease is None:
            return
        try:
            if recovering:
                self._verified_source(directory / 'original', data)
                settings = self._decoder_settings(data.get('decoderProfile', 'default'))
                if (data.get('decoder') != settings['decoder']
                        or data.get('decoderProfileSha256') != settings.get('decoderProfileSha256')
                        or not set(data.get('decoderPreferences', BASE_PREFERENCES)) <= set(settings['decoderPreferences'])):
                    raise CaptureImportError('The recorded decoder configuration is unavailable. Retry decoding the retained capture.')
            with self.lock:
                if sum(not future.done() for future in self.running.values()) >= 8:
                    raise CaptureQueueFull('The capture import queue is full. Try again after another import finishes.')
                attempt = uuid.uuid4().hex
                data.update(state='queued', attempt=attempt)
                data.pop('error', None)
                _json_write(directory / 'job.json', data)
                identity = data['id']
                future = self.workers.submit(self._run, owner, identity, attempt)
                key = (owner, identity)
                self.running[key] = future

                def release(completed):
                    lease.close()
                    with self.lock:
                        if self.running.get(key) is completed:
                            self.running.pop(key)

                future.add_done_callback(release)
        except Exception:
            lease.close()
            raise

    def retry(self, owner, identity, decoder_profile):
        if not isinstance(decoder_profile, str):
            raise CaptureImportError('Invalid capture decoder profile.')
        directory = self.directory(owner, identity)
        with job_lock(directory):
            data = self.read(owner, identity)
            if data['state'] == 'failed' and not data.get('retained'):
                try:
                    self._verified_source(directory / 'original', data)
                except CaptureSourceUnavailable as error:
                    self._request_source(directory, data, error)
                else:
                    data.pop('decoderProfileSha256', None)
                    data.update(self._decoder_settings(decoder_profile))
                    self._schedule(owner, directory, data)
        return self.public_job(owner, identity)

    def _cancelled(self, owner, identity, attempt):
        job = self.read(owner, identity)
        return job['state'] == 'cancelled' or job.get('attempt') != attempt

    @staticmethod
    def _prune_attempts(directory, result):
        # The caller holds the decode lease. Only worker-created, unreferenced directories qualify.
        if directory.resolve() != directory:
            return
        for path in directory.glob('decoded-*'):
            if path.name != result and DECODE_DIRECTORY.fullmatch(path.name):
                with suppress(OSError):
                    if path.resolve() == path and path.is_dir():
                        shutil.rmtree(path)

    def _run(self, owner, identity, attempt):
        directory = self.directory(owner, identity)
        state_file = directory / 'job.json'
        storage_failure = directory / 'decode-storage-failure.json'
        reserved_failure = False
        result_directory = directory / ('decoded-' + attempt)
        decoded = result_directory / 'decoded.pdml'
        process = None
        timing_enabled = os.environ.get('CAPTURE_IMPORT_TIMING') == '1'
        timing_started = time.perf_counter()
        timing = {'version': 1, 'attempt': attempt, 'events': {}}

        def timing_mark(name):
            if timing_enabled:
                timing['events'][name] = round((time.perf_counter() - timing_started) * 1000, 3)

        next_cancel_check = 0.0

        def projection_cancelled():
            nonlocal next_cancel_check
            now = time.monotonic()
            if now < next_cancel_check:
                return False
            # Projection can visit several packets per millisecond. Poll the
            # on-disk job at the same frequency as the decoder process loop.
            next_cancel_check = now + 0.1
            return self._cancelled(owner, identity, attempt)

        try:
            timing_mark('workerStarted')
            with job_lock(directory):
                data = self.read(owner, identity)
                if data['state'] == 'cancelled' or data.get('attempt') != attempt:
                    return
                # Allocate a terminal record before decoder output can fill the volume.
                _json_write(storage_failure, {**data, 'state': 'failed', 'error': DECODE_STORAGE_ERROR})
                reserved_failure = True
                data['state'] = 'decoding'
                _json_write(state_file, data)
            timing_mark('decodingStateWritten')
            self._prune_attempts(directory, data.get('resultDirectory'))
            result_directory.mkdir()
            # Only this isolated child reads this saved file. No capture interface,
            # uploaded scripts, arbitrary profile names or user CLI flags are accepted.
            original = directory / 'original'
            arguments = ['-T', 'pdml']
            for preference in data.get('decoderPreferences', BASE_PREFERENCES):
                if preference not in (*BASE_PREFERENCES, SCTP_ASSOCIATION_PREFERENCE):
                    raise CaptureImportError('The recorded capture decoder configuration is unavailable.')
                arguments.extend(['-o', preference])
            requested = data.get('decoderProfile', 'default')
            profile = 'default' if requested == 'auto' else requested
            profile_digest = data.get('decoderProfileSha256')
            if profile in DECODER_PROFILES and _profile_digest(profile) != profile_digest:
                raise CaptureImportError('The decoder configuration changed. Retry importing the capture.')
            analysis_arguments = analysis_decoder_arguments(data.get('analysisProfile'))
            deadline = time.monotonic() + self.timeout

            def check_limits():
                if projection_cancelled():
                    raise CaptureImportError('Import cancelled.')
                if time.monotonic() > deadline:
                    raise CaptureImportError('Decoding timed out. Try a smaller capture.')

            def run_process(target, name, options):
                nonlocal process
                with target.open('wb') as output, (result_directory / 'decode.stderr').open('wb') as error:
                    process = subprocess.Popen([str(self.executable), *options], stdout=output,
                                               stderr=error, stdin=subprocess.DEVNULL,
                                               creationflags=_creationflags(), env=self._decoder_environment())
                    while process.poll() is None:
                        if self._cancelled(owner, identity, attempt):
                            raise CaptureImportError('Import cancelled.')
                        if time.monotonic() > deadline:
                            raise CaptureImportError('Decoding timed out. Try a smaller capture.')
                        if target.stat().st_size > self.max_output:
                            raise CaptureImportError('Decoded output exceeds the configured import limit.')
                        time.sleep(0.1)
                    if target.stat().st_size > self.max_output:
                        raise CaptureImportError('Decoded output exceeds the configured import limit.')
                    if process.returncode in TSHARK_OUTPUT_ERRORS:
                        # A failed candidate write cannot establish that the
                        # default decode represents all supported messages.
                        raise CaptureImportError(DECODE_STORAGE_ERROR)
                    if process.returncode:
                        logger.debug('Capture decoder returned %s for %s', process.returncode, name)
                    return process.returncode == 0

            try:
                sections = pcapng_sections(original, check_limits)
            except ValueError as error:
                raise CaptureImportError(str(error)) from error
            frame_fields = {'num', 'frame.number'}
            if sections:
                field_list = result_directory / 'decoder-fields.tsv'
                if not run_process(field_list, 'field catalog', ['-G', 'fields']):
                    raise CaptureImportError('The decoder field catalog could not be read.')
                with field_list.open(encoding='utf-8', errors='replace') as source:
                    for line in source:
                        check_limits()
                        columns = line.split('\t', 4)
                        if len(columns) >= 4 and columns[0] == 'F' and columns[3] == 'FT_FRAMENUM':
                            frame_fields.add(columns[2])
                field_list.unlink()
                if len(frame_fields) == 2:
                    raise CaptureImportError('The decoder did not identify frame reference fields.')

            def run_decoder(target, name, extra):
                def decode(capture, destination):
                    return run_process(destination, name, [
                        '-n', '-2', '-r', decoder_path(capture), *arguments, *extra, *analysis_arguments,
                    ])

                if sections:
                    try:
                        return _decode_sections(original, sections, target, result_directory, decode, frame_fields,
                                                check_limits, self.max_output, sparse='-Y' in extra)
                    except (ET.ParseError, ValueError) as error:
                        raise CaptureImportError('The decoder output could not be read. Retry decoding the retained capture.') from error
                return decode(original, target)

            timing_mark('decoderStarted')
            if not run_decoder(decoded, profile, DECODER_PROFILES.get(profile, (None, ()))[1]):
                raise CaptureImportError('The capture could not be decoded. Check that the file is intact.')
            selected_profiles = {}
            m3ua_ppid0_frames = None
            if requested == 'auto':
                try:
                    # A timed-out startup probe cannot rule out a profile. Auto detection
                    # still requires an eligible recording and a successful, verified decode.
                    available = set(self.preflight()['profiles']) | self.inconclusive_profiles
                    diameter_sctp_frames = set()
                    eligible = _auto_decoder_probe(decoded, projection_cancelled,
                                                   diameter_sctp_frames=diameter_sctp_frames)
                    # Restrict PPID 0 overrides to verified frames when the baseline already decodes Diameter.
                    selected_profiles = _auto_decode(decoded, available, run_decoder, projection_cancelled, eligible,
                                                     scoped_sctp=bool(diameter_sctp_frames))
                    if M3UA_PPID0_PROFILE in eligible and not selected_profiles.keys() & set(_AUTO_SCTP_PROFILES):
                        recovered, m3ua_ppid0_frames = _combine_sctp_decodes(
                            decoded, available, selected_profiles, run_decoder, projection_cancelled, self.max_output,
                            preserve_frames=diameter_sctp_frames)
                        selected_profiles.update(recovered)
                    if MTP3_ANSI_PROFILE in available and MTP3_ANSI_PROFILE in eligible:
                        selected_profiles.update(_try_ansi_mtp3(
                            decoded, selected_profiles, run_decoder, projection_cancelled,
                            self.max_output, original=directory / 'original'))
                    # Check the Japanese layout on the remaining baseline frames.
                    if MTP3_JAPAN_PROFILE in available and MTP3_JAPAN_PROFILE in eligible:
                        selected_profiles.update(_try_japanese_mtp3(
                            decoded, [name for name in selected_profiles if name != MTP3_ANSI_PROFILE],
                            run_decoder, projection_cancelled, self.max_output))
                    if RLS_PROFILE in available and RLS_PROFILE in eligible:
                        decoded, recovered = _recover_rls_frames(
                            decoded, selected_profiles, run_decoder, projection_cancelled, self.max_output)
                        selected_profiles.update(recovered)
                except ET.ParseError:
                    raise CaptureImportError('The decoder output could not be read. Retry decoding the retained capture.') from None
                if len(selected_profiles) == 1:
                    (profile, profile_digest), = selected_profiles.items()
            elif profile in DECODER_PROFILES:
                selected_profiles[profile] = profile_digest
            timing_mark('decoderFinished')
            if any(_profile_digest(name) != digest for name, digest in selected_profiles.items()):
                raise CaptureImportError('The decoder configuration changed. Retry importing the capture.')
            timing_mark('projectionStarted')
            try:
                with (gzip.open(decoded, 'rb') if decoded.suffix == '.gz' else decoded.open('rb')) as source:
                    summary = decode_pdml(source, result_directory, projection_cancelled,
                                          decoder_profile=tuple(selected_profiles), m3ua_ppid0_frames=m3ua_ppid0_frames,
                                          max_details=self.max_output, compress_details=True, timing_mark=timing_mark,
                                          unpublished_details=True,  # This attempt is hidden until the job is ready.
                                          node_config=data.get('nodeConfig'), fxt=data.get('fxt'),
                                          analysis_profile=data.get('analysisProfile'))
            except ET.ParseError as error:
                logger.warning('Invalid capture decoder XML at line %d, column %d', *error.position)
                raise CaptureImportError('The decoder output could not be read. Retry decoding the retained capture.') from None
            timing_mark('projectionFinished')
            if data.get('rotationParts') and summary['packetCount'] != sum(
                    part['frameCount'] for part in data['rotationParts']):
                raise CaptureImportError('The decoded frame count differs from the original parts.')
            if not summary['messageCount']:
                if summary.get('undecodedDlt152Packets') and requested != 'auto' and profile != RAW_NGAP_PROFILE:
                    raise CaptureImportError('DLT 152 is undecoded under this profile. Choose Bare NGAP for an NGAP capture.')
                if summary.get('undecodedDlt149Packets') and requested != 'auto' and profile != NR_RADIO_PROFILE:
                    raise CaptureImportError('No NR radio decode on DLT 149. Select NR radio for NR MAC, RLC or PDCP captures.')
                raise CaptureImportError('No supported signaling messages were decoded. The current draft was not changed.')
            decoded_digest = hashlib.sha256()
            timing_mark('compressionStarted')
            with ExitStack() as stack:
                compressed = decoded.suffix == '.gz'
                source = stack.enter_context(gzip.open(decoded, 'rb') if compressed else decoded.open('rb'))
                if not compressed:
                    archive = stack.enter_context(gzip.open(decoded.with_suffix('.pdml.gz'), 'wb', compresslevel=1))
                while chunk := source.read(1024 * 1024):
                    if self._cancelled(owner, identity, attempt):
                        raise CaptureImportError('Import cancelled.')
                    decoded_digest.update(chunk)
                    if not compressed:
                        archive.write(chunk)
            if compressed:
                decoded.replace(decoded.with_name('decoded.pdml.gz'))
            else:
                decoded.unlink()
            timing_mark('compressionFinished')
            with job_lock(directory):
                data = self.read(owner, identity)
                if data['state'] != 'cancelled' and data.get('attempt') == attempt:
                    if timing_enabled:
                        timing_mark('readyPublicationStarted')
                        with suppress(OSError):
                            _json_write(result_directory / 'timing.json', timing)
                    data.update(state='ready', summary=summary, decodedSha256=decoded_digest.hexdigest(),
                                resultDirectory=result_directory.name)
                    if requested == 'auto':
                        data['decoderProfile'] = profile
                        if selected_profiles and (len(selected_profiles) > 1 or m3ua_ppid0_frames is not None):
                            data.update(decoderProfile='auto', decoderProfiles=selected_profiles)
                        elif profile_digest:
                            data['decoderProfileSha256'] = profile_digest
                    _json_write(state_file, data)
        except Exception as exc:
            if isinstance(exc, OSError) and exc.errno == ENOSPC:
                exc = CaptureImportError(DECODE_STORAGE_ERROR)
            if not isinstance(exc, CaptureImportError):
                logger.exception('Unexpected capture import failure')
            if process is not None and process.poll() is None:
                process.kill()
                process.wait(timeout=10)
            with job_lock(directory):
                data = self.read(owner, identity)
                # Free the unpublished output before atomically writing the
                # failure record, particularly when this attempt filled the disk.
                self._prune_attempts(directory, data.get('resultDirectory'))
                if data['state'] != 'cancelled' and data.get('attempt') == attempt:
                    data.update(state='failed', error=str(exc) if isinstance(exc, CaptureImportError)
                                else 'The decoded capture could not be imported. No draft was created.')
                    try:
                        _json_write(state_file, data)
                    except OSError as error:
                        if error.errno != ENOSPC or not reserved_failure:
                            raise
                        _replace_record(storage_failure, state_file)
        finally:
            if process is not None and process.poll() is None:
                process.kill()
                process.wait(timeout=10)
            with suppress(OSError):
                self._prune_attempts(directory, self.read(owner, identity).get('resultDirectory'))
            if reserved_failure:
                with suppress(OSError):
                    storage_failure.unlink(missing_ok=True)

    def cancel(self, owner, identity):
        directory = self.directory(owner, identity)
        with job_lock(directory):
            data = self.read(owner, identity)
            if not data.get('retained'):
                data['state'] = 'cancelled'
                _json_write(directory / 'job.json', data)
        return self._public(data)

    def result_directory(self, owner, identity):
        data = self.read(owner, identity)
        if data['state'] != 'ready':
            raise CaptureImportError('The capture is not ready for review.')
        directory = self.directory(owner, identity)
        result = data.get('resultDirectory')
        if result:
            if not DECODE_DIRECTORY.fullmatch(result):
                raise CaptureImportError('The decoded capture is unavailable.')
            directory = directory / result
        return directory

    def index(self, owner, identity):
        return json.loads((self.result_directory(owner, identity) / 'index.json').read_text(encoding='utf-8'))

    def _browse(self, owner, identity):
        directory = self.result_directory(owner, identity)
        path = directory / INDEX_FILENAME
        if not path.is_file():
            with self.lock:
                if not path.is_file():
                    index = self.index(owner, identity)
                    write_browse_index(directory, index['messages'], index.get('sessions', []))
        return open_browse_index(path)

    def list_messages(self, owner, identity, page, query, protocol, context, **scope):
        with self._browse(owner, identity) as database:
            return message_page(database, page, query, protocol, context, **scope)

    def list_sessions(self, owner, identity, page, query, outcome, focus, kind='sip', template_filter=False):
        with self._browse(owner, identity) as database:
            return session_page(database, page, query, outcome, focus, kind, template_filter)

    def matching_sip_session(self, owner, identity, message_ids, first_message_id):
        with self._browse(owner, identity) as database:
            return matching_sip_session(database, message_ids, first_message_id)

    def observations(self, owner, identity, message_ids, *, include_positions=False):
        with self._browse(owner, identity) as database:
            rows = selected_rows(database, message_ids)
        observations = []
        for position, content in rows:
            message = json.loads(content)
            if include_positions:
                message['capturePosition'] = position
            observations.append(message)
        return {message['id']: message for message in observations}

    def detail_file(self, owner, identity, message_id):
        if not MESSAGE_ID.fullmatch(message_id):
            raise FileNotFoundError
        path = self.result_directory(owner, identity) / 'messages' / (message_id + '.json')
        if path.is_file():
            return path
        path = path.with_suffix('.json.gz')
        if not path.is_file():
            raise FileNotFoundError
        return path

    def list_message_ids(self, owner, identity, query, protocol, context):
        with self._browse(owner, identity) as database:
            return matching_ids(database, query, protocol, context)

    def project(self, owner, identity, selected, *, review=False, focus_message=None):
        with job_lock(self.directory(owner, identity)):
            job = self.read(owner, identity)
            with self._browse(owner, identity) as database:
                exchange_ids = []
                if review and focus_message is not None:
                    if not isinstance(focus_message, str) or not MESSAGE_ID.fullmatch(focus_message):
                        raise CaptureImportError('Select a decoded message to preview.')
                    rows, exchange_ids = review_rows(database, focus_message)
                    if not rows:
                        raise CaptureImportError('This message is unavailable in Preview.')
                else:
                    if (not isinstance(selected, list) or not selected
                            or any(not isinstance(item, str) or not MESSAGE_ID.fullmatch(item) for item in selected)):
                        raise CaptureImportError('Select at least one decoded message.')
                    rows = selected_rows(database, selected)
                    if len(rows) != len(selected) or len(set(selected)) != len(selected):
                        raise CaptureImportError('The message selection is invalid. Review the capture again.')
            namespace = identity if review else uuid.uuid4().hex
            base = f'/api/capture-imports/{identity}'
            revision = decode_revision(job, self.result_directory(owner, identity)) if job.get('decodedSha256') else None
            steps = []
            for _, content in rows:
                message = json.loads(content)
                steps.append({'id': f'import-{namespace}-{message["id"]}', 'type': 'message',
                    'stepNumber': len(steps) + 1, 'protocol': message['protocol'],
                    'messageName': message['messageName'], 'source': message['source'], 'target': message['target'],
                    'direction': message.get('direction', 'unknown'), 'mandatoryIEs': [], 'optionalIEs': [],
                    'isEnabled': True, 'ieLoadState': 'ready',
                    'capture': {'captureId': 'upload-' + identity, 'assetId': identity,
                        **({'decodeRevision': revision} if revision else {}),
                        'messageIds': [message['id']], 'frames': message['frames'],
                        'decoderOccurrence': message['decoderOccurrence'], 'relativeTime': message['relativeTime'],
                        'fields': [], 'detailUrl': base + '/messages/' + message['id'],
                        'readingFieldIds': message['readingFieldIds'],
                        'sourcePcapUrl': base + '/original', 'pcapSha256': job['sha256'],
                        'transport': message['transport'], 'srcIp': message['src'], 'dstIp': message['dst'],
                        'srcPort': message['src_port'], 'dstPort': message['dst_port'],
                        'mappingStatus': 'unresolved', 'warnings': message['warnings'],
                        'packetLocations': message['packetLocations'], 'fileFormat': job['format'],
                        **({'rotationSources': rotation_frame_sources(job, message['frames'])} if job.get('rotationParts') else {}),
                        **{key: message[key] for key in ('http', 'relayEvidence', 'nodeParticipants', 'sipParticipants', 'sipDiagnostic', 'icmpQueryPeer', 'icmpQuotedEndpoints', 'sctpAddressChangePeer', 'templateFieldIds', 'templateMatches', 'radioBearer')
                           if key in message}}})
            if not review and not job['retained']:
                job['retained'] = True
                _json_write(self.directory(owner, identity) / 'job.json', job)
            result = {'name': Path(job['filename']).stem, 'steps': steps, 'assetId': identity}
            if exchange_ids:
                result['exchangeIds'] = exchange_ids
            return result


def validate_case_assets(store, owner, content, is_public):
    """Validate the stored references, not a client-supplied ownership flag."""
    if isinstance(content, str):
        try:
            content = json.loads(content)
        except ValueError:
            return
    if not isinstance(content, dict):
        return
    # Resolve each owner-scoped source once per validation, not once per step.
    # Keep this local: subsequent saves must recheck current asset state/bindings.
    assets = {}
    for step in content.get('sequence', []):
        if not isinstance(step, dict):
            continue
        if is_public:
            annotation = step.get('annotation')
            suggestion = annotation.get('captureSuggestion') if isinstance(annotation, dict) else None
            if step.get('skippedCaptureDescriptions') or (isinstance(suggestion, dict) and suggestion.get('caseReference')):
                raise CaptureImportError('Uploaded captures are private. Save this Case privately; sharing requires a separate reviewed asset release.')
        if not isinstance(step.get('capture'), dict):
            continue
        capture = step['capture']
        asset = capture.get('assetId')
        looks_imported = str(capture.get('captureId', '')).startswith('upload-') or any(
            '/api/capture-imports/' in str(capture.get(key, '')) for key in ('detailUrl', 'sourcePcapUrl'))
        if not asset and not looks_imported:
            continue
        if is_public:
            raise CaptureImportError('Uploaded captures are private. Save this Case privately; sharing requires a separate reviewed asset release.')
        try:
            if asset not in assets:
                job = store.read(owner, asset)
                directory = store.result_directory(owner, asset)
                assets[asset] = (job, {m['id']: m for m in store.index(owner, asset)['messages']},
                                 decode_revision(job, directory))
            job, messages, revision = assets[asset]
        except (FileNotFoundError, TypeError):
            raise CaptureImportError('A capture asset is unavailable to this account.') from None
        mids = capture.get('messageIds')
        if not isinstance(mids, list) or len(mids) != 1 or not isinstance(mids[0], str) or mids[0] not in messages:
            raise CaptureImportError('An imported message reference is invalid.')
        if not capture_binding_matches(job, asset, messages[mids[0]], capture, revision):
            raise CaptureImportError('An imported capture binding changed. Import its source again.')


def capture_binding_matches(job, asset, message, capture, revision=None):
    base = f'/api/capture-imports/{asset}'
    expected = {'captureId': 'upload-' + asset, 'pcapSha256': job['sha256'],
                'detailUrl': base + '/messages/' + message['id'], 'sourcePcapUrl': base + '/original',
                'frames': message['frames'], 'decoderOccurrence': message['decoderOccurrence'],
                'relayEvidence': message.get('relayEvidence'),
                'nodeParticipants': message.get('nodeParticipants'), 'sipParticipants': message.get('sipParticipants'),
                'icmpQueryPeer': message.get('icmpQueryPeer'),
                'sctpAddressChangePeer': message.get('sctpAddressChangePeer'),
                'icmpQuotedEndpoints': message.get('icmpQuotedEndpoints'),
                'radioBearer': message.get('radioBearer'),
                'templateFieldIds': message.get('templateFieldIds'),
                'templateMatches': message.get('templateMatches'),
                'rotationSources': rotation_frame_sources(job, message['frames']),
                **({'readingFieldIds': message['readingFieldIds']} if 'readingFieldIds' in message else {})}
    return (job.get('retained') and all(capture.get(key) == value for key, value in expected.items())
            and ('sipDiagnostic' not in capture or capture['sipDiagnostic'] == message.get('sipDiagnostic'))
            and (revision is None or 'decodeRevision' not in capture or capture['decodeRevision'] == revision))


def decode_revision(job, directory):
    decoded_sha = job.get('decodedSha256') or _sha256(directory / 'index.json')
    inputs = [decoded_sha, job.get('resultDirectory'), (job.get('nodeConfig') or {}).get('sha256')]
    if template := job.get('fxt'):
        inputs.append(template['sha256'])
    if profile := job.get('analysisProfile'):
        inputs.append(profile['sha256'])
    return hashlib.sha256(json.dumps(inputs, separators=(',', ':')).encode()).hexdigest()


def _creationflags():
    return subprocess.CREATE_NO_WINDOW if os.name == 'nt' else 0


def _profile_digest(profile):
    if profile == RLS_PROFILE:
        return _sha256(RLS_DISSECTOR)
    if profile == RAW_NGAP_PROFILE:
        return hashlib.sha256(RAW_NGAP_PREFERENCE.encode('utf-8')).hexdigest()
    return hashlib.sha256('\0'.join(DECODER_PROFILES[profile][1]).encode('utf-8')).hexdigest()


def _sha256(path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()

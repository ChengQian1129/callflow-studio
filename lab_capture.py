"""Local capture adapter. Canonical standard-library records remain read-only."""
from __future__ import annotations
import argparse
import collections
import datetime as dt
import hashlib
import json
import os
import re
import struct
import subprocess
import xml.etree.ElementTree as ET
from email import policy
from email.parser import BytesParser
from pathlib import Path
from urllib.parse import urlsplit
from scripts.pdml_carrier import physical_carrier, physical_carrier_node, gtpu_payload_node, gtpu_payload_layers
from scripts.reading_authenticated_radio import AuthenticatedRadioDecode

ROOT = Path(__file__).resolve().parent
CAPTURES = ROOT / 'lab-data' / 'captures'
VERSION = 23

RRC_MESSAGE_NAMES = {
    'rrcSetupRequest': 'RRCSetupRequest', 'rrcSetup': 'RRCSetup',
    'rrcSetupComplete': 'RRCSetupComplete', 'rrcRelease': 'RRCRelease',
    'dlInformationTransfer': 'DLInformationTransfer',
    'ulInformationTransfer': 'ULInformationTransfer',
    'rrcReconfiguration': 'RRCReconfiguration',
    'rrcReconfigurationComplete': 'RRCReconfigurationComplete',
    'securityModeCommand': 'SecurityModeCommand',
    'securityModeComplete': 'SecurityModeComplete', 'paging': 'Paging',
    'ueCapabilityEnquiry': 'UECapabilityEnquiry', 'ueCapabilityInformation': 'UECapabilityInformation',
    'rrcReject': 'RRCReject',
    'rrcReestablishmentRequest': 'RRCReestablishmentRequest',
    'mib': 'MIB', 'systemInformationBlockType1': 'SIB1',
    # Public-warning broadcasts are carried in SystemInformation's SIB8
    # choice. Keep the broadcast as an ordinary RRC observation so the
    # reader can show the actual gNB -> UE delivery when it is captured.
    'sib8': 'SIB8',
}

LTE_RRC_MESSAGE_NAMES = {
    'rrcConnectionRequest': 'RRCConnectionRequest',
    'rrcConnectionSetup': 'RRCConnectionSetup',
    'rrcConnectionSetupComplete': 'RRCConnectionSetupComplete',
    'rrcConnectionReconfiguration': 'RRCConnectionReconfiguration',
    'rrcConnectionReconfigurationComplete': 'RRCConnectionReconfigurationComplete',
    'rrcConnectionRelease': 'RRCConnectionRelease',
    'securityModeCommand': 'SecurityModeCommand', 'securityModeComplete': 'SecurityModeComplete',
    'ueCapabilityEnquiry': 'UECapabilityEnquiry', 'ueCapabilityInformation': 'UECapabilityInformation',
    'dlInformationTransfer': 'DLInformationTransfer', 'ulInformationTransfer': 'ULInformationTransfer',
    'systemInformationBlockType1': 'SIB1', 'systemInformation': 'SystemInformation', 'masterInformationBlock': 'MIB',
}


def decode_http_json(body, content_types=()):
    """Decode complete JSON or the unique JSON root of SBI multipart/related.

    The caller must have reassembled DATA through END_STREAM. MIME failures
    leave the original DATA fields as evidence instead of guessing a JSON span.
    """
    types = set(content_types)
    if len(types) > 1:
        return None
    content_type = next(iter(types), '')
    if '\r' in content_type or '\n' in content_type:
        return None
    try:
        if content_type.lower().startswith('multipart/'):
            mime = BytesParser(policy=policy.default).parsebytes(
                ('Content-Type: ' + content_type + '\r\nMIME-Version: 1.0\r\n\r\n').encode('ascii') + body)
            if mime.get_content_type() != 'multipart/related' or not mime.is_multipart():
                return None
            if any(part.defects or any(getattr(header, 'defects', ()) for header in part.values())
                   for part in mime.walk()):
                return None
            parts = list(mime.iter_parts())
            roots = [part for part in parts if part.get_content_type() == 'application/json']
            if len(roots) != 1 or any(part.is_multipart() for part in parts):
                return None
            root = roots[0]
            if len(root.get_all('Content-Type', [])) != 1:
                return None
            start = mime.get_param('start')
            if start and root.get_all('Content-ID', []) != [start]:
                return None
            if not start and root is not parts[0]:
                return None
            if mime.get_param('type') not in (None, 'application/json'):
                return None
            if root.get('Content-Transfer-Encoding', 'binary').lower() not in {'binary', '8bit'}:
                return None
            body = root.get_payload(decode=True)
        decoded = json.loads(body.decode('utf-8'))
        return decoded
    except (ValueError, UnicodeError, TypeError):
        return None


def json_ie(value, identity='json', label='JSON payload', array_index=None):
    node = {'id':identity,'label':label,
            'description':'Decoded HTTP/2 DATA JSON; coordinates belong to the reassembled body, not a frame byte offset',
            'isReadOnly':True}
    if array_index is not None:
        node['arrayIndex'] = array_index
    if isinstance(value,(dict,list)):
        items = value.items() if isinstance(value,dict) else enumerate(value)
        node.update(type='container',isExpanded=True,
                    children=[json_ie(v,identity+'.'+str(i),str(k),k if isinstance(value,list) else None)
                              for i,(k,v) in enumerate(items)])
    else:
        node.update(type='leaf',valueType='text',value=value if isinstance(value,str) else json.dumps(value,ensure_ascii=False))
    return node


def decoded_protocol_ie(value, identity, label, remaining=None, depth=0):
    if remaining is None:
        remaining=[3000]
    remaining[0]-=1
    if remaining[0] < 0:
        return {'id':identity,'label':'Additional decoded fields omitted',
                'description':'The original decoded packet and exact frame bytes remain in the PCAP.',
                'type':'leaf','valueType':'text','value':'field limit reached','isReadOnly':True}
    description='Wireshark decoded protocol tree; coordinates are not frame byte offsets'
    if isinstance(value,dict):
        if depth>=32:
            return {'id':identity,'label':label,'description':description,
                    'type':'leaf','valueType':'text','value':'nested field depth limit reached','isReadOnly':True}
        children=[decoded_protocol_ie(child,identity+'.'+str(index),str(name),remaining,depth+1)
                  for index,(name,child) in enumerate(value.items())]
        return {'id':identity,'label':label,'description':description,
                'type':'container','isExpanded':depth<2,'children':children}
    if isinstance(value,list):
        children=[decoded_protocol_ie(child,identity+'.'+str(index),str(index),remaining,depth+1)
                  for index,child in enumerate(value)]
        return {'id':identity,'label':label,'description':description,
                'type':'container','isExpanded':depth<2,'children':children}
    return {'id':identity,'label':label,'description':description,
            'type':'leaf','valueType':'text',
            'value':value if isinstance(value,str) else json.dumps(value,ensure_ascii=False),
            'isReadOnly':True}


def _walk_json_items(value):
    if isinstance(value,dict):
        for key,child in value.items():
            yield key,child
            yield from _walk_json_items(child)
    elif isinstance(value,list):
        for child in value:
            yield from _walk_json_items(child)


def rrc_nas_metadata(packet):
    payloads = (fields(packet, 'nr-rrc.dedicatedNAS_Message')
                + fields(packet, 'lte-rrc.dedicatedInfoNAS') + fields(packet, 'lte-rrc.DedicatedInfoNAS'))
    if len(payloads) != 1:
        return None
    raw = payloads[0].get('show') or payloads[0].get('value', '')
    if not raw:
        return None
    try:
        digest = hashlib.sha256(bytes.fromhex(raw.replace(':', ''))).hexdigest()
    except ValueError:
        return None
    name = message_label(packet, ['nas-5gs.sm.message_type', 'nas-5gs.mm.message_type',
                                'nas-eps.nas_msg_emm_type', 'nas-eps.nas_msg_esm_type'], '')
    name = re.sub(r'^NAS EPS (?:Mobility Management Message Type|session management messages):\s*', '', name)
    return {'pduSha256': digest, 'messageName': name} if name else None


def enrich_rrc_nas_fields(decoded_fields, packet):
    """Use the decoder's full NAS tree and labels inside the observed RRC tree."""
    nas = next((p for p in packet.iter('proto') if p.get('name') in ('nas-5gs','nas-eps')), None)
    if nas is None:
        return decoded_fields
    # ASN.1 dissector coordinates refer to a decoded payload, not frame bytes.
    for element in nas.iter():
        element.set('lab-data-source', 'rrc-nas')
    replaced = False

    def visit(node):
        nonlocal replaced
        if not replaced and node['label'] == nas.get('name'):
            replaced = True
            return ie_node(nas, node['id'])
        if node.get('type') == 'container':
            return {**node, 'children': [visit(child) for child in node['children']]}
        return node

    return [visit(node) for node in decoded_fields]


def _decode_ueransim_rls(directory, root, messages, frames, mapper, first_time, nas_null_decipher=False):
    lua=root/'ueransim_rls.lua'
    if not lua.is_file():
        return first_time
    command=['tshark']
    if os.name=='posix' and os.geteuid()==0:
        command=['runuser','-u','nobody','--','tshark']
    arguments=['-X','lua_script:'+str(lua),'-n','-r',str(directory/'signaling.pcap'),'-Y','udp.port==4997']
    if nas_null_decipher:
        arguments += ['-o','nas-5gs.null_decipher:TRUE']
    result=subprocess.run(command+arguments+['-T','json'],capture_output=True,text=True,check=True,timeout=120)
    packets=json.loads(result.stdout or '[]')
    nas_by_frame = {}
    nas_packets = {}
    if any(key == 'nr-rrc.dedicatedNAS_Message' for packet in packets for key, _ in _walk_json_items(packet)):
        decoded=subprocess.run(command+arguments+['-T','pdml'],capture_output=True,text=True,check=True,timeout=120)
        for packet in ET.fromstring(decoded.stdout).iter('packet'):
            metadata = rrc_nas_metadata(packet)
            if metadata:
                number = int(field(packet, 'frame.number'))
                nas_by_frame[number] = metadata
                nas_packets[number] = packet
    existing={frame for message in messages if message['protocol']=='RRC' for frame in message['frames']}
    for packet in packets:
        layers=packet.get('_source',{}).get('layers',{})
        frame=layers.get('frame',{})
        rls=layers.get('ueransim_rls',{})
        rrc=layers.get('nr-rrc')
        if not isinstance(rrc,dict):
            continue
        frame_number=frame.get('frame.number')
        if not frame_number or int(frame_number) in existing:
            continue
        elements=[key[len('nr-rrc.'):-len('_element')] for key,_ in _walk_json_items(rrc)
                  if key.startswith('nr-rrc.') and key.endswith('_element')]
        name=next((RRC_MESSAGE_NAMES[key] for key in RRC_MESSAGE_NAMES if key in elements),None)
        if not name:
            continue
        number=int(frame_number)
        timestamp=float(frame.get('frame.time_epoch','0'))
        source_ip=layers.get('ip',{}).get('ip.src','')
        target_ip=layers.get('ip',{}).get('ip.dst','')
        udp=layers.get('udp',{})
        source_port=str(udp.get('udp.srcport',''))
        target_port=str(udp.get('udp.dstport',''))
        uplink=target_port=='4997'
        identity='r'+str(number).zfill(5)
        detail={'id':identity,'protocol':'RRC','messageName':name,'frames':[number],
                'timestamp':timestamp,'relative_time':0,'ran_ue_id':'','amf_ue_id':'',
                'source':'UE' if uplink else 'gNB','target':'gNB' if uplink else 'UE',
                'src_ip':source_ip,'dst_ip':target_ip,'src_port':source_port,'dst_port':target_port,
                'transport':'UDP','warnings':[],'encapsulation':'UERANSIM RLS simulated radio link / NR RRC',
                'radio_simulated':True,'fields':[decoded_protocol_ie({'ueransim_rls':rls,'nr-rrc':rrc},
                    identity+'.rrc','UERANSIM RLS / NR RRC decoded fields')]}
        if number in nas_packets:
            detail['fields'] = enrich_rrc_nas_fields(detail['fields'], nas_packets[number])
        nas_values=[value for key,value in _walk_json_items(rrc) if key=='nr-rrc.dedicatedNAS_Message'
                    and isinstance(value,str)]
        if len(nas_values)==1:
            try:
                detail['nas_pdu_sha256']=hashlib.sha256(bytes.fromhex(nas_values[0].replace(':',''))).hexdigest()
                detail['rrc_nas_sha256']=detail['nas_pdu_sha256']
                metadata = nas_by_frame.get(number)
                if metadata and metadata['pduSha256'] == detail['rrc_nas_sha256']:
                    detail['rrc_nas_message_name'] = metadata['messageName']
                if nas_null_decipher and any(key == 'nas-5gs.security_header_type' and value in ('2', '4')
                                             for key, value in _walk_json_items(rrc)):
                    detail['warnings'].append('Decoded with tshark null_decipher=TRUE for this NEA0 lab; does not decrypt NEA1/2/3 or validate integrity')
            except ValueError:
                detail['warnings'].append('RRC carries a NAS payload that could not be fingerprinted')
        detail['mapping']=mapper.match('RRC',name,detail['source'],detail['target'])
        message={key:value for key,value in detail.items() if key not in {'fields','mapping'}}
        message['fields']=detail['fields']
        message['mapping']=detail['mapping']
        messages.append(message)
        (directory/'messages'/(identity+'.json')).write_text(json.dumps(detail,ensure_ascii=False),encoding='utf-8')
        if number in frames:
            message['frame_data']=[{'number':number,**frames[number]}]
        first_time=timestamp if first_time is None else min(first_time,timestamp)
        existing.add(number)
    return first_time

def normalized(value):
    return re.sub(r'[^a-z0-9]', '', str(value).lower())

def fields(element, name):
    return [e for e in element.iter('field') if e.get('name') == name]

def field(element, name, default=''):
    found = fields(element, name)
    return (found[0].get('show') or found[0].get('value') or default) if found else default


def _ipv4_reassembled_frame_index(pdml_path):
    fragments_by_key = collections.defaultdict(list)
    targets_by_key = collections.defaultdict(set)
    timestamps = {}
    for _, packet in ET.iterparse(pdml_path, events=('end',)):
        if packet.tag != 'packet':
            continue
        frame = int(field(packet, 'frame.number', '0'))
        timestamp = float(field(packet, 'frame.time_epoch', '0'))
        timestamps[frame] = timestamp
        for ip in (proto for proto in packet.iter('proto') if proto.get('name') == 'ip'):
            offset = int(field(ip, 'ip.frag_offset', '0') or 0)
            more = field(ip, 'ip.flags.mf').lower() in {'1', 'true'}
            if not more and offset == 0:
                continue
            key = (field(ip, 'ip.src'), field(ip, 'ip.dst'), field(ip, 'ip.id'), field(ip, 'ip.proto'))
            fragments_by_key[key].append(frame)
            target = int(field(ip, 'ip.reassembled_in', '0') or 0)
            if target:
                targets_by_key[key].add(target)
        packet.clear()

    by_target = collections.defaultdict(set)
    for key, fragment_frames in fragments_by_key.items():
        targets = sorted(targets_by_key.get(key, ()))
        for frame in fragment_frames:
            target = next((candidate for candidate in targets if candidate >= frame), None)
            if target is not None:
                by_target[(target, key)].add(frame)
    return {
        (target, key): {
            'frames': sorted(fragment_frames | {target}),
            'timestamp': max((timestamps[frame] for frame in fragment_frames | {target} if frame in timestamps),
                             default=timestamps.get(target, 0)),
        }
        for (target, key), fragment_frames in by_target.items()
    }


def _message_ip_reassembly(packet, proto, frame, reassembled_frame_index, packet_parents):
    protocol_layers = list(packet.iter('proto'))
    message_layer = proto
    while message_layer is not None and message_layer not in protocol_layers:
        message_layer = packet_parents.get(message_layer)
    if message_layer is None:
        return {}

    message_position = protocol_layers.index(message_layer)
    ip_layer = next((layer for layer in reversed(protocol_layers[:message_position + 1])
                     if layer.get('name') == 'ip'), None)
    if ip_layer is None:
        return {}
    key = (field(ip_layer, 'ip.src'), field(ip_layer, 'ip.dst'),
           field(ip_layer, 'ip.id'), field(ip_layer, 'ip.proto'))
    return reassembled_frame_index.get((frame, key), {})

def message_label(element, names, fallback):
    for name in names:
        found = fields(element, name)
        if found:
            label = found[0].get('showname') or found[0].get('show') or ''
            return re.sub(r'\s+\((?:0x)?[0-9a-f]+\)$', '', re.sub(r'^Message [Tt]ype:\s*', '', label))
    return fallback

def ie_node(element, prefix, depth=0, max_depth=32):
    name = element.get('name') or element.get('show') or element.tag
    coordinate = 'decoded payload offset' if element.get('lab-data-source') else 'byte offset'
    meta = f"Wireshark: {name}; {coordinate}={element.get('pos', '?')}; size={element.get('size', '?')}"
    if element.get('lab-data-source') == 'authenticated-srb1':
        meta += '; source=independently authenticated SRB1 plaintext (not a frame byte position)'
    elif element.get('lab-data-source'):
        meta += '; source=Wireshark decoded ASN.1 payload (not a frame byte position)'
    if element.get('value'):
        meta += '; raw hex=' + element.get('value')
    node = {'id': prefix, 'label': element.get('showname') or element.get('show') or name, 'description': meta}
    children = list(element)
    if children:
        if depth >= max_depth:
            node.update(type='container', isExpanded=False, children=[{
                'id': prefix + '.details-omitted',
                'label': 'Nested fields omitted at depth limit',
                'description': 'The original packet bytes remain available in the PCAP.',
                'type': 'leaf', 'valueType': 'text', 'value': str(len(children)),
                'isReadOnly': True,
            }])
        else:
            node.update(type='container', isExpanded=depth < 2,
                        children=[ie_node(e, f'{prefix}.{i}', depth+1, max_depth)
                                  for i, e in enumerate(children)])
    else:
        node.update(type='leaf', valueType='text', value=element.get('show') or element.get('value') or '', isReadOnly=True)
    return node

def read_pcap(path):
    """Return exact captured bytes, without claiming they are reassembled PDUs."""
    result = {}
    with path.open('rb') as handle:
        header = handle.read(24)
        endian = '<' if header[:4] in (b'\xd4\xc3\xb2\xa1', b'\x4d\x3c\xb2\xa1') else '>'
        if header[:4] not in (b'\xd4\xc3\xb2\xa1', b'\xa1\xb2\xc3\xd4', b'\x4d\x3c\xb2\xa1', b'\xa1\xb2\x3c\x4d'):
            raise ValueError('Expected classic PCAP from tcpdump')
        number = 0
        while record := handle.read(16):
            if len(record) != 16:
                raise ValueError('Truncated PCAP header')
            _, _, captured, original = struct.unpack(endian+'IIII', record)
            raw = handle.read(captured)
            if len(raw) != captured:
                raise ValueError('Truncated PCAP frame')
            number += 1
            result[number] = {'hex': raw.hex(), 'captured_length': captured, 'original_length': original}
    return result

class TruthMapper:
    def __init__(self, root=ROOT):
        self.records = {}
        self.names = collections.defaultdict(list)
        self.http = []
        record_protocols = {}
        for protocol in ('NGAP', 'NAS-5GS', 'PFCP', 'HTTP-SBI', 'DIAMETER-Cx', 'RRC', 'S1AP', 'X2AP', 'XNAP', 'SIP', 'GTP-U'):
            for filename in ('messages_truth.jsonl', 'messages_demo_truth.jsonl'):
                path = root / 'specs' / 'output' / protocol / filename
                if not path.exists():
                    continue
                for line in path.read_text(encoding='utf-8-sig').splitlines():
                    if line.strip():
                        record = json.loads(line)
                        self.records[record['id']] = record
                        record_protocols[record['id']] = protocol
        for identity, record in self.records.items():
            protocol = record_protocols[identity]
            for name in {record.get('message', ''), record.get('message_key', {}).get('message', '')}:
                self.names[(protocol, normalized(name))].append(record)
            if protocol == 'HTTP-SBI':
                self.http.append(record)
        self.service_paths = {}
        # Read actual OpenAPI server bases rather than guessing the API from a short path.
        for path in (root / 'specs' / 'HTTP-SBI').glob('*.yaml'):
            data = path.read_text(encoding='utf-8-sig')
            match = re.search(r'(?m)^servers:\s*\n\s*-\s*url:\s*["\x27]?\{apiRoot\}([^"\x27\s]+)', data)
            if match:
                self.service_paths[path.name] = match.group(1).rstrip('/')

    @staticmethod
    def result(candidates, reason):
        candidates = list({r['id']: r for r in candidates}.values())
        return {'status': 'matched' if len(candidates) == 1 else 'ambiguous' if candidates else 'unmatched',
                'reason': reason, 'candidates': [{'id': r['id'], 'message': r.get('message'), 'primary_ref': r.get('primary_ref'), 'from': r.get('from'), 'to': r.get('to')} for r in candidates]}

    def match(self, protocol, name, source='', target='', http=None):
        if protocol != 'HTTP/SBI':
            if protocol == 'SIP':
                # Reason phrases are free text, not a different SIP response type.
                response = re.match(r'^SIP\s+(\d{3})\b', str(name), re.IGNORECASE)
                if response:
                    name = 'SIP ' + response.group(1)
            if protocol == 'NAS-5GS':
                # Tshark includes the initiating side; the standard library uses
                # one name with separate endpoint directions for these messages.
                name = re.sub(r'^(Deregistration (?:request|accept)) \((?:UE|network) (?:originating|terminated)\)$', r'\1', name)
            if protocol == 'DIAMETER':
                cx_name = re.sub(r'^Command Code:\s*', '', str(name), flags=re.IGNORECASE)
                cx_candidates = self.names.get(('DIAMETER-Cx', normalized(cx_name)), [])
                if cx_candidates:
                    cx_candidates = [r for r in cx_candidates if r.get('from') == source and r.get('to') == target]
                    return self.result(cx_candidates, 'Exact Cx command identity and endpoint direction')
            candidates = self.names.get((protocol, normalized(re.sub(r'^PFCP\s+', '', name))), [])
            if not candidates:
                candidates = self.names.get((protocol, normalized(name)), [])
            if len(candidates) > 1:
                directional = [r for r in candidates if r.get('from') == source and r.get('to') == target]
                if directional:
                    candidates = directional
            return self.result(candidates, 'Exact normalized protocol/message identity; endpoint direction only disambiguates')
        http = http or {}
        path = urlsplit(http.get('path', '')).path
        if not path or not http.get('method'):
            return self.result([], 'HTTP method/path unavailable; response requires correlated request')
        candidates = []
        if not http.get('status') and http.get('callback_ids'):
            return self.result([self.records[i] for i in http['callback_ids'] if i in self.records],
                               'Callback URI bound to an earlier captured service request')
        if http.get('status'):
            # Responses in this truth library carry operation/status, not the request URI.
            request_records = [self.records[i] for i in http.get('request_ids', []) if i in self.records]
            conflicting = []
            for record in self.http:
                if str((record.get('http') or {}).get('status', '')) != str(http['status']):
                    continue
                key = record.get('message_key') or {}
                for req in request_records:
                    req_key = req.get('message_key') or {}
                    if (key.get('interface'), key.get('operation'), (record.get('primary_ref') or {}).get('source_file')) == (req_key.get('interface'), req_key.get('operation'), (req.get('primary_ref') or {}).get('source_file')):
                        # Some copied library records have a correct status field
                        # but a different status in their human-readable title.
                        # Do not expose that title/documentation as wire identity.
                        title_statuses = re.findall(r'(?<!\d)[1-5]\d{2}(?!\d)', str(record.get('message', '')))
                        key_statuses = re.findall(r'(?<!\d)[1-5]\d{2}(?!\d)', str(key.get('message', '')))
                        if any(code != str(http['status']) for code in title_statuses + key_statuses):
                            conflicting.append(record['id'])
                            break
                        candidates.append(record)
                        break
            reason = 'Response status + request identity correlated by TCP/HTTP2 stream; same OpenAPI interface and operation'
            if conflicting:
                reason += '; canonical response title/status conflict excluded: ' + ', '.join(conflicting)
            return self.result(candidates, reason)
        body=http.get('body_json')
        if (http.get('callback_values')==['Nnrf_NFManagement_NFStatusNotify'] and http['method']=='POST'
                and isinstance(body,dict) and body.get('event') in {'NF_REGISTERED','NF_DEREGISTERED','NF_PROFILE_CHANGED'}
                and isinstance(body.get('nfInstanceUri'),str) and urlsplit(body['nfInstanceUri']).scheme in {'http','https'}):
            callbacks=[r for r in self.http if (r.get('message_key') or {}).get('interface')=='Nnrf_NFManagement'
                       and normalized((r.get('message_key') or {}).get('operation',''))=='onnfstatusevent'
                       and (r.get('http') or {}).get('method')=='POST'
                       and (r.get('http') or {}).get('uri_template')=='{$request.body#/nfStatusNotificationUri}']
            return self.result(callbacks,'Captured 3gpp-sbi-callback operation identity + POST + decoded NF event body; URI is runtime-selected, not guessed from its path')
        exact_candidates = []
        suffix_candidates = []
        for record in self.http:
            ref = record.get('primary_ref') or {}
            source_file = ref.get('source_file') or record.get('source_file') or ''
            base = self.service_paths.get(Path(source_file).name)
            spec = record.get('http') or {}
            template = spec.get('uri_template') or (record.get('message_key', {}).get('http') or {}).get('uri_template')
            if not template or '{$' in template:
                continue
            if not base and not re.sub(r'\{[^}]+\}|/', '', template):
                # An arbitrary callback URI cannot identify an API operation.
                continue
            if spec.get('method') != http['method'] or spec.get('status'):
                continue
            route = base + template if base else template
            parts = re.split(r'(\{[^}]+\})', route)
            pattern = ''.join('[^/]+' if p.startswith('{') else re.escape(p) for p in parts)
            if base and re.fullmatch(pattern, path):
                exact_candidates.append(record)
            elif not base and re.fullmatch('.*' + pattern, path):
                suffix_candidates.append(record)
        if exact_candidates:
            return self.result(exact_candidates, 'OpenAPI server base + URI template + method/status; alternatives remain explicit')
        return self.result(suffix_candidates, 'Unique URI-template suffix + method/status where the OpenAPI file omits its server base; alternatives remain explicit')

def refresh_truth_mappings(messages, mapper):
    """Rebind stored observations without decoding or modifying packet fields."""
    requests = {}
    callbacks = {}
    callback_rules = {
        ('Npcf_SMPolicyControl', 'CreateSMPolicy'): ('notificationUri', 'SmPolicyUpdateNotification', '/update'),
        ('Nsmf_PDUSession', 'PostSmContexts'): ('smContextStatusUri', 'smContextStatusNotification', ''),
    }
    for message in messages:
        http = message.get('http')
        if not http:
            message['mapping'] = mapper.match(message['protocol'], message['messageName'], message['source'], message['target'])
        elif http.get('kind') == 'request':
            http.pop('callback_ids', None)
            message['mapping'] = mapper.match('HTTP/SBI', message['messageName'], http=http)
            requests[(http.get('tcp_stream'), http.get('stream_id'))] = message
            body = http.get('body_json')
            if not isinstance(body, dict):
                continue
            for candidate in message['mapping']['candidates']:
                record = mapper.records[candidate['id']]
                key = record.get('message_key') or {}
                rule = callback_rules.get((key.get('interface'), key.get('operation')))
                if not rule or not isinstance(body.get(rule[0]), str):
                    continue
                callback_path = urlsplit(body[rule[0]]).path.rstrip('/') + rule[2]
                ids = [r['id'] for r in mapper.http if (r.get('message_key') or {}).get('interface') == key.get('interface')
                       and (r.get('message_key') or {}).get('operation') == rule[1]
                       and not (r.get('http') or {}).get('status')]
                callbacks.setdefault(callback_path, set()).update(ids)
    for message in messages:
        http = message.get('http')
        if http and http.get('kind') == 'request' and urlsplit(http.get('path', '')).path in callbacks:
            http['callback_ids'] = sorted(callbacks[urlsplit(http['path']).path])
            message['mapping'] = mapper.match('HTTP/SBI', message['messageName'], http=http)
    for message in messages:
        http = message.get('http')
        if not http or http.get('kind') == 'request':
            continue
        request = requests.get((http.get('tcp_stream'), http.get('stream_id')))
        if request:
            http['method'], http['path'] = request['http']['method'], request['http']['path']
            http['request_ids'] = [c['id'] for c in request['mapping']['candidates']]
            http['request_id'] = request['id']
            request['http']['response_id'] = message['id']
        message['mapping'] = mapper.match('HTTP/SBI', message['messageName'], http=http) if http.get('status') else mapper.result([], 'Response status unavailable')


def import_capture(directory: Path, root=ROOT, pdml_path=None):
    directory = directory.resolve()
    mapper = TruthMapper(root)
    context_path = directory / 'context.json'
    context = json.loads(context_path.read_text(encoding='utf-8')) if context_path.exists() else {}
    endpoints = context.get('endpoints', {})
    sockets = context.get('socket_roles', {})
    tcp_sockets = {**context.get('tcp_socket_roles', {}), **sockets}
    sctp_port_roles = context.get('sctp_port_roles', {})
    frames = read_pcap(directory / 'signaling.pcap')
    messages, http_groups = [], {}
    http_bodies, complete_bodies, invalid_bodies = {}, set(), set()
    packet_count, first_time = 0, None
    detail_dir = directory / 'messages'
    detail_dir.mkdir(exist_ok=True)
    ngap_pdu_indexes = collections.defaultdict(int)
    ngap_pdu_index_by_proto = {}
    packet_parents = {}
    reassembled_frame_index = None

    def enclosing_ngap_pdu_index(element):
        ancestor = element
        while ancestor in packet_parents:
            ancestor = packet_parents[ancestor]
            if ancestor.tag == 'proto' and ancestor.get('name') == 'ngap':
                return ngap_pdu_index_by_proto.get(ancestor)
        return None

    def add(protocol, label, packet, proto, source=None, target=None, extra=None):
        nonlocal first_time
        frame = int(field(packet, 'frame.number'))
        packet_timestamp = float(field(packet, 'frame.time_epoch', '0'))
        reassembly = _message_ip_reassembly(packet, proto, frame,
                                            reassembled_frame_index, packet_parents)
        message_frames = reassembly.get('frames', [frame])
        timestamp = reassembly.get('timestamp', packet_timestamp)
        first_time = timestamp if first_time is None else min(first_time, timestamp)
        carrier, _ = physical_carrier(packet)
        src, dst = carrier['src'], carrier['dst']
        def role(ip, port):
            if carrier['transport'] == 'TCP':
                return tcp_sockets.get(ip+':'+port, endpoints.get(ip, ip) if ip != '127.0.0.1' else 'SBI-client')
            if carrier['transport'] == 'SCTP' and protocol in sctp_port_roles:
                roles = sctp_port_roles[protocol]
                return roles.get(port, roles.get('default', endpoints.get(ip, ip)))
            if carrier['transport'] == 'UDP':
                return sockets.get(ip+':'+port, endpoints.get(ip, ip))
            return endpoints.get(ip, ip)
        # One SCTP packet can carry unrelated NGAP PDUs. Bind IDs and NAS bytes
        # to this PDU (or its enclosing NGAP), never to the whole packet.
        scope = proto
        ancestor = proto
        while ancestor in packet_parents:
            ancestor = packet_parents[ancestor]
            if ancestor.tag == 'proto' and ancestor.get('name') in {'ngap','nr-rrc'}:
                scope = ancestor
                break
        message = {'id': f'm{len(messages)+1:05d}', 'protocol': protocol, 'messageName': label, 'frames': message_frames,
                   'timestamp': timestamp, 'relative_time': 0, 'ran_ue_id': field(scope, 'ngap.RAN_UE_NGAP_ID'), 'amf_ue_id': field(scope, 'ngap.AMF_UE_NGAP_ID'), 'source': source or role(src, carrier['src_port']), 'target': target or role(dst, carrier['dst_port']),
                   'src_ip': src, 'dst_ip': dst, 'src_port': carrier['src_port'],
                   'dst_port': carrier['dst_port'],
                   'transport': carrier['transport'],
                   'fields': [ie_node(proto, f'f{frame}.{len(messages)}')], 'warnings': []}
        nas_payload = fields(scope, 'ngap.NAS_PDU') or fields(scope, 'ngap.pDUSessionNAS_PDU') or fields(scope, 'nr-rrc.dedicatedNAS_Message')
        if nas_payload and nas_payload[0].get('value'):
            message['nas_pdu_sha256'] = hashlib.sha256(bytes.fromhex(nas_payload[0].get('value'))).hexdigest()
        if extra:
            message.update(extra)
        if 'pdu_index' not in message:
            pdu_index = enclosing_ngap_pdu_index(proto)
            if pdu_index is not None:
                message['pdu_index'] = pdu_index
        if protocol in {'S1AP', 'SGsAP'}:
            sms_tpdu = field(packet, 'gsm_a.rp.tpdu')
            if sms_tpdu:
                message['sms_tpdu'] = sms_tpdu
        if protocol == 'S1AP' and label == 'InitialUEMessage':
            security_header = field(packet, 'nas-eps.security_header_type')
            if security_header:
                message['nas_eps_security_header_type'] = security_header
        if protocol == 'S1AP':
            emm_type = field(packet, 'nas-eps.nas_msg_emm_type')
            if emm_type:
                message['nas_eps_emm_type'] = emm_type
            if emm_type == '0x48':
                active_flag = field(packet, 'nas-eps.emm.active_flg')
                if active_flag:
                    message['nas_eps_tau_active_flag'] = active_flag
                update_type = field(packet, 'nas-eps.emm.update_type_value')
                if update_type:
                    message['nas_eps_tau_update_type'] = update_type
        if protocol == 'NAS-5GS':
            session_id = field(proto, 'nas-5gs.pdu_session_id')
            if session_id:
                message['nas_pdu_session_id'] = session_id
            dnn = field(proto, 'nas-5gs.cmn.dnn')
            if dnn:
                message['nas_dnn'] = dnn
            ssts = [e.get('show') for e in fields(proto, 'nas-5gs.mm.sst') if e.get('show')]
            sds = [e.get('show') for e in fields(proto, 'nas-5gs.mm.mm_sd') if e.get('show')]
            if ssts:
                message['nas_snssai_ssts'] = ssts
            if sds:
                message['nas_snssai_sds'] = sds
        if protocol == 'NGAP':
            session_ids = [e.get('show') for e in fields(proto, 'ngap.pDUSessionID') if e.get('show')]
            if session_ids:
                message['ngap_pdu_session_ids'] = session_ids
            ssts = [e.get('show') for e in fields(proto, 'ngap.sST') if e.get('show')]
            sds = [e.get('show') for e in fields(proto, 'ngap.sD') if e.get('show')]
            if ssts:
                message['ngap_ssts'] = ssts
            if sds:
                message['ngap_sds'] = sds
        messages.append(message)
        return message

    decoded_pdml = Path(pdml_path) if pdml_path else directory / 'signaling.pdml'
    radio_decode = AuthenticatedRadioDecode(directory, decoded_pdml, context.get('authenticated_radio_decode'))
    reassembled_frame_index = _ipv4_reassembled_frame_index(decoded_pdml)
    for _, packet in ET.iterparse(decoded_pdml, events=('end',)):
        if packet.tag != 'packet':
            continue
        packet_count += 1
        authenticated_radio = radio_decode.check_packet(packet)
        packet_parents = {child: parent for parent in packet.iter() for child in parent}
        carrier, _ = physical_carrier(packet)
        src = carrier['src']
        protos = list(packet.iter('proto'))
        seen_nas = set()
        tunneled = {node for gtp in list(packet) if gtp.get('name') == 'gtp'
            for _, layer in gtpu_payload_layers(packet, gtp) for node in layer.iter('proto')}
        for proto in protos:
            if proto in tunneled:
                continue
            pname = proto.get('name')
            if pname == 'ngap':
                known = [e.get('name', '')[5:-8] for e in proto.iter('field') if e.get('name', '').endswith('_element') and ('NGAP', normalized(e.get('name', '')[5:-8])) in mapper.names]
                transfers = [e.get('name', '')[5:-8] for e in proto.iter('field') if e.get('name', '').startswith('ngap.') and e.get('name', '').endswith('Transfer_element')]
                label = known[0] if known else transfers[0] if transfers else 'NGAP procedure ' + field(proto, 'ngap.procedureCode', '?')
                extra = {'encapsulation': 'SCTP NGAP' if carrier['transport'] == 'SCTP' else 'SBI embedded N2 SM transfer'}
                if carrier['transport'] == 'SCTP':
                    frame = int(field(packet, 'frame.number'))
                    ngap_pdu_indexes[frame] += 1
                    extra['pdu_index'] = ngap_pdu_indexes[frame]
                    ngap_pdu_index_by_proto[proto] = ngap_pdu_indexes[frame]
                add('NGAP', label, packet, proto, extra=extra)
            elif pname in {'s1ap', 'x2ap', 'xnap'}:
                protocol = pname.upper()
                ignored = {'S1AP_PDU', 'X2AP_PDU', 'XnAP_PDU', 'XNAP_PDU', 'initiatingMessage', 'successfulOutcome',
                           'unsuccessfulOutcome', 'value', 'protocolIEs', 'ProtocolIE_Field',
                           'privateIEs', 'criticality'}
                candidates = []
                for element in proto.iter('field'):
                    field_name = element.get('name', '')
                    if not field_name.startswith(pname + '.') or not field_name.endswith('_element'):
                        continue
                    label = field_name[len(pname)+1:-len('_element')]
                    if label not in ignored and label not in candidates:
                        candidates.append(label)
                label = candidates[0] if candidates else protocol + ' procedure ' + field(proto, pname + '.procedureCode', '?')
                add(protocol, label, packet, proto,
                    extra={'encapsulation': 'SCTP ' + protocol})
            elif pname == 'sgsap':
                label = message_label(proto, ['sgsap.msg_type'], 'SGsAP message').split(': ', 1)[-1]
                add('SGsAP', label, packet, proto,
                    extra={'encapsulation': 'SCTP SGsAP',
                           'imsi': field(proto, 'e212.imsi'),
                           'sgsap_type': field(proto, 'sgsap.msg_type')})
            elif pname == 'nr-rrc':
                names = RRC_MESSAGE_NAMES
                name = next((label for field_name, label in names.items() if fields(proto, 'nr-rrc.'+field_name+'_element')), None)
                if name:
                    # Wireshark retains original frame positions for the Lua subset TVB.
                    offset = int(proto.get('pos', '0'))
                    # ASN.1 OCTET STRING subdissectors can create a decoded data
                    # source (e.g. NAS or CellGroupConfig) whose positions restart
                    # at zero. Preserve its coordinates without claiming frame offsets.
                    def mark_data_source(element, decoded=False):
                        position = element.get('pos', '')
                        decoded = decoded or bool(element.get('lab-data-source')) or (position.isdigit() and int(position) < offset)
                        if decoded and not element.get('lab-data-source'):
                            element.set('lab-data-source', 'decoded')
                        for child in element:
                            mark_data_source(child, decoded)
                    mark_data_source(proto)
                    embedded_carrier = next((p.get('name') for p in protos
                                             if p.get('name') in {'xnap', 'ngap', 's1ap'}), None)
                    if embedded_carrier:
                        add('RRC', name, packet, proto, extra={
                            'encapsulation': 'RRC container transported inside ' + embedded_carrier.upper() + '; not an observed Uu transmission',
                            'embedded_only': True})
                    else:
                        uplink = carrier['transport'] == 'UDP' and carrier['dst_port'] == '4997'
                        message = add('RRC', name, packet, proto, 'UE' if uplink else 'gNB', 'gNB' if uplink else 'UE',
                            {'encapsulation': ('UERANSIM RLS simulated radio link / independently authenticated SRB1 plaintext'
                                if authenticated_radio else 'UERANSIM RLS simulated radio link / NR RRC (frame payload offset '+str(offset)+')'),
                             'radio_simulated': True})
                        if authenticated_radio:
                            message['fields'].append(ie_node(next(p for p in protos if p.get('name') == 'ueransim_rls'),
                                                            message['id']+'.radio-wire'))
                        nas = rrc_nas_metadata(proto)
                        if nas:
                            message['nas_pdu_sha256'] = nas['pduSha256']
                            message['nas_message_name'] = nas['messageName']
            elif pname == 'nas-5gs' and not any(p.get('name') == 'ueransim_rls' for p in protos):
                identity = tuple((e.get('name'), e.get('pos')) for e in proto.iter('field') if e.get('name') in ('nas-5gs.mm.message_type', 'nas-5gs.sm.message_type'))
                if identity and all(item in seen_nas for item in identity):
                    continue
                seen_nas.update(identity)
                label = message_label(proto, ['nas-5gs.mm.message_type', 'nas-5gs.sm.message_type'], 'Security-protected NAS (payload undecoded)')
                over_ngap = carrier['transport'] == 'SCTP'
                from_amf = endpoints.get(src) == 'AMF' or carrier['src_port'] == '38412'
                source = ('AMF' if from_amf else 'UE') if over_ngap else None
                target = ('UE' if from_amf else 'AMF') if over_ngap else None
                message = add('NAS-5GS', label, packet, proto, source, target, {'encapsulation': 'NGAP NAS-PDU' if over_ngap else 'SBI embedded NAS'})
                if 'undecoded' in label:
                    message['warnings'].append('Protected NAS payload undecoded: message identity and IE values unavailable')
                if context.get('nas_null_decipher') and field(proto, 'nas-5gs.security_header_type') in ('2', '4'):
                    message['warnings'].append('Decoded with tshark null_decipher=TRUE for this NEA0 lab; does not decrypt NEA1/2/3 or validate integrity')
                # Tshark nests a 5GSM payload as fields, without necessarily creating another proto.
                if fields(proto, 'nas-5gs.mm.message_type') and fields(proto, 'nas-5gs.sm.message_type'):
                    sm_type = fields(proto, 'nas-5gs.sm.message_type')[0]
                    parents = {child: parent for parent in proto.iter() for child in parent}
                    sm_root = parents.get(sm_type, proto)
                    sm_label = message_label(sm_root, ['nas-5gs.sm.message_type'], '5GSM payload')
                    sm = add('NAS-5GS', sm_label, packet, sm_root, source, target, {'encapsulation': '5GSM inside NAS transport', 'parent_message_id': message['id']})
                    sm['warnings'] = list(message['warnings'])
            elif pname == 'sip' and not any(p.get('name') == 'gtp' for p in protos):
                method = field(proto, 'sip.Method')
                status = field(proto, 'sip.Status-Code')
                label = method or ('SIP ' + status + ' ' + field(proto, 'sip.Status-Line')).strip()
                message = add('SIP', label or 'SIP', packet, proto,
                              extra={'call_id': field(proto, 'sip.Call-ID'),
                                     'cseq': field(proto, 'sip.CSeq.seq')})
                message['fields'].extend(ie_node(p, f'sdp{message["id"]}.{i}')
                                         for i, p in enumerate(protos) if p.get('name') == 'sdp')
            elif pname == 'pfcp':
                add('PFCP', message_label(proto, ['pfcp.msg_type'], 'PFCP'), packet, proto, extra={'seid': field(proto, 'pfcp.seid'), 'sequence': field(proto, 'pfcp.seqno')})
            elif pname == 'gtp':
                message = add('GTP-U', message_label(proto, ['gtp.message'], 'GTP-U'), packet, proto, extra={'teid': field(proto, 'gtp.teid'), 'user_plane': True})
                outer = physical_carrier_node(packet, proto, f'f{field(packet, "frame.number")}.{len(messages)-1}', ie_node)
                if outer:
                    message['fields'].append(outer)
                payload = gtpu_payload_node(packet, proto, f'f{field(packet, "frame.number")}.{len(messages)-1}', ie_node)
                if payload:
                    message['fields'].append(payload)
            elif pname == 'gtpv2':
                add('GTPv2-C', message_label(proto, ['gtpv2.message_type'], 'GTPv2-C'), packet, proto,
                    extra={'teid': field(proto, 'gtpv2.teid'), 'control_plane': True})
            elif pname == 'diameter':
                command = message_label(proto, ['diameter.cmd.code'], 'Diameter')
                request_flag = field(proto, 'diameter.flags.request')
                suffix = ' Request' if request_flag in ('True', '1') else ' Answer' if request_flag in ('False', '0') else ''
                add('DIAMETER', command + suffix, packet, proto,
                    extra={'command_code': field(proto, 'diameter.cmd.code'),
                           'application_id': field(proto, 'diameter.applicationId'),
                           'request_flag': request_flag})
            elif pname == 'http2' and carrier['transport'] == 'TCP':
                for stream in [e for e in proto if e.get('name') == 'http2.stream']:
                    sid = field(stream, 'http2.streamid')
                    if not sid or sid == '0' or field(stream, 'http2.type') not in ('0', '1', '9'):
                        continue
                    tcp_stream = carrier['tcp_stream']
                    key = (tcp_stream, sid, src, carrier['src_port'])
                    method, path, status = (field(stream, n) for n in ('http2.headers.method', 'http2.headers.path', 'http2.headers.status'))
                    if key not in http_groups:
                        http = {'tcp_stream': tcp_stream, 'stream_id': sid, 'method': method, 'path': path, 'status': status, 'kind': 'unknown'}
                        http_groups[key] = add('HTTP/SBI', 'HTTP/2 stream '+sid, packet, stream, extra={'http': http})
                    else:
                        message = http_groups[key]
                        frame = int(field(packet, 'frame.number'))
                        if frame not in message['frames']:
                            message['frames'].append(frame)
                        message['fields'].append(ie_node(stream, f'http{frame}.{len(message["fields"])}'))
                        for k, v in [('method', method), ('path', path), ('status', status)]:
                            if v:
                                message['http'][k] = v
                    header = http_groups[key]['http']
                    if status or field(stream, 'http2.request_in'):
                        header['kind'] = 'response'
                    elif method or path or field(stream, 'http2.headers.scheme') or field(stream, 'http2.response_in'):
                        header['kind'] = 'request'
                    tls_protos=[p for p in protos if p.get('name')=='tls']
                    if tls_protos:
                        message=http_groups[key]
                        message['http']['tls_decrypted']=True
                        message['encapsulation']='HTTP/2 over TLS; decoded using local session-key log; original PCAP encrypted'
                        warning='HTTP/2 inside TLS is decoded with local session keys. The original PCAP retains encrypted bytes; decoded-field offsets refer to the decrypted data.'
                        if warning not in message['warnings']:
                            message['warnings'].append(warning)
                        if not any(n.get('description','').startswith('Wireshark: tls;') for n in message['fields']):
                            message['fields'].extend(ie_node(p,f'tls{field(packet,"frame.number")}.{i}') for i,p in enumerate(tls_protos))
                    callback_values=set(http_groups[key]['http'].get('callback_values',[]))
                    content_types=set(http_groups[key]['http'].get('content_types',[]))
                    for header in fields(stream,'http2.header'):
                        if field(header,'http2.header.name').lower()=='3gpp-sbi-callback':
                            callback_values.add(field(header,'http2.header.value'))
                        if field(header,'http2.header.name').lower()=='content-type':
                            content_types.add(field(header,'http2.header.value'))
                    if callback_values:
                        http_groups[key]['http']['callback_values']=sorted(callback_values)
                    if content_types:
                        http_groups[key]['http']['content_types']=sorted(content_types)
                    if field(stream,'http2.type') == '0':
                        for data in fields(stream,'http2.data.data'):
                            encoded = data.get('value') or data.get('show','').replace(':','')
                            try:
                                http_bodies.setdefault(key,bytearray()).extend(bytes.fromhex(encoded))
                            except ValueError:
                                # Raw dissector fields remain the evidence if
                                # the complete payload cannot be recovered.
                                invalid_bodies.add(key)
                        if field(stream,'http2.flags.end_stream').lower() in {'1','true'}:
                            complete_bodies.add(key)
        packet.clear()

    radio_decode.finish()
    if not radio_decode.enabled:
        first_time=_decode_ueransim_rls(directory,root,messages,frames,mapper,first_time,context.get('nas_null_decipher',False))

    for key, body in http_bodies.items():
        if key not in complete_bodies or key in invalid_bodies or not body:
            continue
        decoded = decode_http_json(body,http_groups[key]['http'].get('content_types',[]))
        if decoded is None:
            continue
        message = http_groups[key]
        message['http']['body_json'] = decoded
        message['fields'].append(json_ie(decoded,message['id']+'.json'))

    requests = {}
    for message in messages:
        http = message.get('http')
        if http and http['kind'] == 'request':
            message['messageName'] = (http['method'] or 'HTTP request') + ' ' + http['path']
            message['mapping'] = mapper.match('HTTP/SBI', message['messageName'], http=http)
            requests[(http['tcp_stream'], http['stream_id'])] = message
    for message in messages:
        http = message.get('http')
        if http and http['kind'] != 'request':
            request = requests.get((http['tcp_stream'], http['stream_id']))
            if request:
                http['method'], http['path'] = request['http']['method'], request['http']['path']
                http['request_ids'] = [c['id'] for c in request['mapping']['candidates']]
                http['request_id'] = request['id']
                request['http']['response_id'] = message['id']
            message['messageName'] = 'HTTP ' + (http['status'] or '(headers unavailable)') + ' ' + http['path']
            message['mapping'] = mapper.match('HTTP/SBI', message['messageName'], http=http) if http['status'] else mapper.result([], 'Response status unavailable; cannot map a response to a request definition')
        elif not http:
            message['mapping'] = mapper.match(message['protocol'], message['messageName'], message['source'], message['target'])
        message['relative_time'] = round(message['timestamp'] - (first_time or message['timestamp']), 6)
        if http and http['kind'] == 'unknown':
            message['warnings'].append('HTTP/2 header context was not captured or could not be decoded')

    refresh_truth_mappings(messages, mapper)
    messages.sort(key=lambda m: (m['timestamp'], int(m['frames'][0]), m.get('pdu_index', 0), int(m['id'][1:])))
    summaries = []
    for number, message in enumerate(messages, 1):
        message['stepNumber'] = number
        message['frame_data'] = [{'number': f, **frames[f]} for f in message['frames'] if f in frames]
        (detail_dir / (message['id']+'.json')).write_text(json.dumps(message, ensure_ascii=False), encoding='utf-8')
        summaries.append({k: v for k, v in message.items() if k not in ('fields', 'frame_data')})
    summary = {'id': directory.name, 'parser_version': VERSION, 'packet_count': packet_count, 'message_count': len(messages),
               'protocol_counts': dict(collections.Counter(m['protocol'] for m in messages)),
               'mapping_counts': dict(collections.Counter(m['mapping']['status'] for m in messages)),
               'captured_at': dt.datetime.fromtimestamp(first_time, dt.timezone.utc).isoformat() if first_time else None,
               'duration_seconds': max((m['relative_time'] for m in messages), default=0),
               'pcap_sha256': hashlib.sha256((directory/'signaling.pcap').read_bytes()).hexdigest(), 'context': context, 'messages': summaries,
               'notes': ['NAS UE/AMF endpoints derive from NGAP direction; captured IP/ports remain in details.',
                         'HTTP/2 messages aggregate captured HEADERS/DATA by TCP stream, HTTP/2 stream and direction.',
                         'Standard mappings are identity matches, not conformance certification; canonical truth library unchanged.']}
    temporary = directory / 'capture.json.tmp'
    temporary.write_text(json.dumps(summary, ensure_ascii=False, indent=2), encoding='utf-8')
    temporary.replace(directory / 'capture.json')
    return {k: v for k, v in summary.items() if k != 'messages'}

if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('action', choices=['import'])
    parser.add_argument('directory', type=Path)
    args = parser.parse_args()
    print(json.dumps(import_capture(args.directory), ensure_ascii=False, indent=2))

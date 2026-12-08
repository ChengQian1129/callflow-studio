"""Capture-local endpoint identity, declarations and wire observations."""
from bisect import bisect_left, bisect_right
from collections import Counter, defaultdict
import hashlib
from math import isfinite
from ipaddress import ip_address
from itertools import groupby
import json
import re

from lab_capture import field, fields
from utils.capture_import_n3 import ngap_n3_bindings, ngap_n3_event
from utils.capture_import_rls import nas_relay_payload


CONFIG_LIMIT = 64 * 1024
MAC48 = re.compile(r'(?:[0-9a-f]{2}:){5}[0-9a-f]{2}', re.IGNORECASE | re.ASCII)
BLUETOOTH_HOST_LABELS = {'host', 'controller', 'remote'}
NODE_ROLES = {
    'AMF', 'gNB', 'ng-eNB', 'NG-RAN', 'UE', 'SMF', 'UPF', 'NRF', 'NSSF',
    'AUSF', 'UDM', 'UDR', 'PCF', 'BSF', 'SCP', 'SEPP', 'AF', 'SC', 'SMSF',
    'P-CSCF', 'I-CSCF', 'S-CSCF', 'IMS-AS', 'SBC', 'MGCF', 'MGW',
    'MME', 'SGSN', 'eNB', 'SGW', 'PGW', 'SGW-C', 'SGW-U', 'PGW-C', 'PGW-U', 'PCRF', 'HSS',
    'gNB-CU', 'gNB-DU', 'gNB-CU-CP', 'gNB-CU-UP',
}
SCOPE_KEYS = {'protocol', 'transport', 'port', 'peerAddress', 'peerPort',
              'sectionNumber', 'interfaceId', 'connection', 'pointCode', 'networkAppearance'}
RLS_ROLES = {'uplink': ('UE', 'gNB'), 'downlink': ('gNB', 'UE')}


def _address(value, *, allow_special=False):
    if not isinstance(value, str) or '%' in value:
        raise ValueError('Node mapping requires an IPv4 or IPv6 address.')
    try:
        parsed = ip_address(value)
    except ValueError:
        raise ValueError('Node mapping requires an IPv4 or IPv6 address.') from None
    if not allow_special and (parsed.is_unspecified or parsed.is_multicast):
        raise ValueError('Node mapping requires a specific unicast address.')
    return str(parsed)


def _label(value):
    if (not isinstance(value, str) or not 1 <= len(value) <= 72
            or value != value.strip() or not value.isprintable()
            or value.lower().startswith('unknown')):
        raise ValueError('Node labels must be printable, 1-72 characters, and distinct from Unknown.')
    try:
        ip_address(value)
    except ValueError:
        return value
    raise ValueError('Use a node name as the label.')


def _endpoint_rule(entry):
    if not isinstance(entry, dict) or not entry.keys() <= SCOPE_KEYS | {'address'}:
        raise ValueError('Invalid endpoint fields in the topology JSON.')
    result = {'address': _address(entry.get('address'))}
    for key in SCOPE_KEYS.intersection(entry):
        value = entry[key]
        if key == 'peerAddress':
            result[key] = _address(value)
        elif key in ('port', 'peerPort'):
            if type(value) is not int or not 1 <= value <= 65535:
                raise ValueError('Topology ports must be integers from 1 to 65535.')
            result[key] = str(value)
        elif key in ('pointCode', 'networkAppearance'):
            maximum = 0xffffff if key == 'pointCode' else 0xffffffff
            if type(value) is not int or not 0 <= value <= maximum:
                raise ValueError(f'Topology {key} must be an integer from 0 to {maximum}.')
            result[key] = str(value)
        elif key == 'transport':
            if value not in ('TCP', 'UDP', 'SCTP'):
                raise ValueError('Topology transport must be TCP, UDP or SCTP.')
            result[key] = value
        elif not isinstance(value, str) or not re.fullmatch(r'[A-Za-z0-9/_:-]{1,48}', value):
            raise ValueError('Invalid topology selector.')
        else:
            result[key] = value
    return result


def _json_object(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError('Repeated key in topology JSON.')
    return result


def _topology(text):
    try:
        data = json.loads(text, object_pairs_hook=_json_object)
    except (json.JSONDecodeError, RecursionError):
        raise ValueError('Invalid topology JSON.') from None
    if (not isinstance(data, dict) or data.get('version') != 1
            or not data.keys() <= {'version', 'nodes', 'pcapSha256', 'sipErrorOrigins'}
            or not isinstance(data.get('nodes'), list)):
        raise ValueError('Topology JSON requires version 1 and a nodes array.')
    pcap = data.get('pcapSha256')
    if pcap is not None and (not isinstance(pcap, str) or not re.fullmatch(r'[a-f0-9]{64}', pcap)):
        raise ValueError('Invalid topology capture SHA-256.')
    declarations, ids = [], set()
    for node in data['nodes']:
        if not isinstance(node, dict) or not node.keys() <= {'id', 'name', 'role', 'endpoints'}:
            raise ValueError('Invalid node fields in the topology JSON.')
        identity, role, endpoints = node.get('id'), node.get('role'), node.get('endpoints')
        if (not isinstance(identity, str) or not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.-]{0,63}', identity)
                or identity in ids or not isinstance(endpoints, list) or not endpoints):
            raise ValueError('Topology nodes require unique IDs and at least one endpoint.')
        if role is not None and (not isinstance(role, str) or role not in NODE_ROLES):
            raise ValueError('Invalid network-function role in the topology JSON.')
        ids.add(identity)
        name = _label(node.get('name'))
        declarations.extend({'id': identity, 'label': name, 'role': role, **_endpoint_rule(entry)}
                            for entry in endpoints)
    origins = data.get('sipErrorOrigins', [])
    if not isinstance(origins, list) or len(origins) > 128:
        raise ValueError('Invalid SIP error origin evidence.')
    response_frames = set()
    for origin in origins:
        if (not isinstance(origin, dict) or set(origin) != {
                'requestFrame', 'responseFrame', 'nodeId', 'side', 'evidenceSha256'}
                or not pcap
                or type(origin['requestFrame']) is not int or type(origin['responseFrame']) is not int
                or not 1 <= origin['requestFrame'] < origin['responseFrame'] <= 250_000
                or not isinstance(origin['nodeId'], str) or origin['nodeId'] not in ids
                or origin['side'] not in ('calling', 'called')
                or not isinstance(origin['evidenceSha256'], str)
                or not re.fullmatch(r'[a-f0-9]{64}', origin['evidenceSha256'])
                or origin['responseFrame'] in response_frames):
            raise ValueError('Invalid or conflicting SIP error origin evidence.')
        response_frames.add(origin['responseFrame'])
    return declarations, pcap, origins


def _hosts(text):
    declarations = []
    for number, line in enumerate(text.splitlines(), 1):
        line = line.partition('#')[0].strip()
        if not line:
            continue
        try:
            endpoint, name = line.split(maxsplit=1)
            try:
                if endpoint.lower() in BLUETOOTH_HOST_LABELS:
                    address = 'bluetooth:' + endpoint.lower()
                else:
                    address = endpoint.lower() if MAC48.fullmatch(endpoint) else _address(endpoint, allow_special=True)
                selector = {'address': address}
            except ValueError:
                scoped = re.fullmatch(r'(?:\[([^\]]+)\]|([^:]+)):([0-9]{1,5})', endpoint)
                if not scoped:
                    raise
                ipv6, ipv4, port = scoped.groups()
                address = _address(ipv6 or ipv4)
                if (':' in address) != bool(ipv6):
                    raise ValueError('Use IP:port or [IPv6]:port for a scoped hosts entry.')
                selector = _endpoint_rule({'address': address, 'port': int(port)})
            declarations.append({'id': str(number), 'label': _label(name), 'role': None, **selector})
        except ValueError as error:
            raise ValueError(f'Invalid hosts entry on line {number}. {error}') from None
    return declarations, None, []


def parse_node_config(source):
    if source is None:
        return None
    if not isinstance(source, dict) or source.keys() != {'filename', 'text'}:
        raise ValueError('Select a topology JSON or hosts file.')
    filename, text = source['filename'], source['text']
    if (not isinstance(filename, str) or not filename or len(filename) > 180
            or '/' in filename or '\\' in filename or not filename.isprintable()
            or not isinstance(text, str) or not text):
        raise ValueError('Select a topology JSON or hosts file.')
    try:
        raw = text.encode('utf-8')
    except UnicodeError:
        raise ValueError('Node mapping must use UTF-8 text.') from None
    if len(raw) > CONFIG_LIMIT:
        raise ValueError('Node mapping exceeds 64 KiB.')
    text = text.removeprefix('\ufeff')
    kind = 'topology' if filename.lower().endswith('.json') else 'hosts'
    declarations, pcap, origins = (_topology if kind == 'topology' else _hosts)(text)
    if not 1 <= len(declarations) <= 512:
        raise ValueError('Node mapping requires 1-512 endpoint declarations.')
    return {'filename': filename, 'kind': kind, 'sha256': hashlib.sha256(raw).hexdigest(),
            'pcapSha256': pcap, 'declarations': declarations,
            **({'sipErrorOrigins': origins} if origins else {})}


def ngap_n3_observation(proto, scope, node_ids):
    if observation := _ran_pdu_message(proto, outer_only=True):
        return ngap_n3_event(observation, scope, node_ids)


def ngap_nas_relay(proto, node_ids):
    outer = _ran_pdu_message(proto, outer_only=True)
    if not outer or outer[0] != 'initiatingMessage':
        return None
    _, message, body = outer
    # TS 38.413 V17.4.0 §8.6.1–3 specifies transparent NAS relay.
    directions = {'InitialUEMessage': 'uplink', 'UplinkNASTransport': 'uplink',
                  'DownlinkNASTransport': 'downlink'}
    if message in directions and (payload := nas_relay_payload(body, 'ngap.NAS_PDU', node_ids)):
        return directions[message], *payload


def ngap_amf_identity(proto, node_ids):
    outer = _ran_pdu_message(proto, outer_only=True)
    if outer is None or outer[:2] != ('successfulOutcome', 'NGSetupResponse'):
        return None
    body = outer[2]
    names = fields(body, 'ngap.AMFName')
    served = fields(body, 'ngap.ServedGUAMIList')
    if len(names) != 1 or len(served) != 1:
        return None
    name, = names
    advertised, = served
    items = fields(advertised, 'ngap.ServedGUAMIItem_element')
    # TS 38.413 V17.4.0 §§8.7.1.2 and 9.2.6.2. A display name alone
    # does not establish identity. Require one explicit served GUAMI.
    if advertised.get('show') != '1' or len(items) != 1:
        return None
    guamis = fields(items[0], 'ngap.gUAMI_element')
    if len(guamis) != 1 or not name.get('show'):
        return None
    identity = []
    for field_name, width in (('pLMNIdentity', 6), ('aMFRegionID', 2), ('aMFSetID', 4), ('aMFPointer', 2)):
        values = fields(guamis[0], 'ngap.' + field_name)
        if len(values) != 1 or not re.fullmatch(f'[0-9a-fA-F]{{{width}}}', values[0].get('value', '')):
            return None
        identity.append(values[0].get('value').lower())
    if int(identity[2], 16) & 0x3f or int(identity[3], 16) & 3:
        return None
    return (name.get('show'), *identity), node_ids[guamis[0]]


def ngap_roles(proto):
    if proto.find('.//proto[@name="_ws.malformed"]') is not None:
        return None
    body = proto
    message_name = None
    if proto.find('./field[@name="ngap.NGAP_PDU"]') is not None:
        outer = _ran_pdu_message(proto, outer_only=True)
        if outer is None or outer[0] != _ran_pdu_kind(outer[1]):
            return None
        _, message_name, body = outer

    def matches(name):
        if message_name is not None:
            return message_name == name
        return bool(fields(proto, 'ngap.' + name + '_element'))

    # TS 38.413 clauses 8.6.1-8.6.3 and 8.7.1 define the directed procedures.
    if matches('NGSetupRequest'):
        # TS 38.413 V17.9.0 §9.3.1.5 defines a single identity choice.
        choices = {'ngap.globalGNB_ID_element': ('0', 'gNB'),
                   'ngap.globalNgENB_ID_element': ('1', 'ng-eNB')}
        ran = 'NG-RAN'
        if message_name is None:
            types = [role for name, (_, role) in choices.items() for _ in fields(body, name)]
            if len(types) == 1:
                ran, = types
        else:
            identities = fields(body, 'ngap.GlobalRANNodeID')
            if len(identities) == 1:
                identity, = identities
                branches = [child for child in identity if child.get('name', '').startswith('ngap.')
                            and child.get('name', '').endswith('_element')]
                if len(branches) == 1 and (choice := choices.get(branches[0].get('name'))):
                    if identity.get('show') == choice[0]:
                        ran = choice[1]
        return ran, 'AMF', 'NG Setup request'
    if matches('NGSetupResponse') or matches('NGSetupFailure'):
        return 'AMF', 'NG-RAN', 'NG Setup outcome'
    if matches('InitialUEMessage') or matches('UplinkNASTransport'):
        return 'NG-RAN', 'AMF', 'Uplink NGAP NAS transport'
    if matches('DownlinkNASTransport'):
        return 'AMF', 'NG-RAN', 'Downlink NGAP NAS transport'
    # TS 38.413 V17.9.0 §§8.3.1, 8.3.4, 8.5.1 and 8.7.2–8.7.3.
    for source, target, messages in (
        ('AMF', 'NG-RAN', ('InitialContextSetupRequest', 'UEContextModificationRequest',
                           'Paging', 'AMFConfigurationUpdate',
                           'RANConfigurationUpdateAcknowledge', 'RANConfigurationUpdateFailure')),
        ('NG-RAN', 'AMF', ('InitialContextSetupResponse', 'InitialContextSetupFailure',
                           'UEContextModificationResponse', 'UEContextModificationFailure', 'RANConfigurationUpdate',
                           'AMFConfigurationUpdateAcknowledge', 'AMFConfigurationUpdateFailure')),
    ):
        for message in messages:
            if matches(message):
                return source, target, message
    # TS 38.413 V17.9.0 §§8.7.7–8.7.8 and 8.8.1–8.8.2.
    for message in ('OverloadStart', 'OverloadStop', 'DownlinkRANConfigurationTransfer'):
        if matches(message):
            return 'AMF', 'NG-RAN', message
    if matches('UplinkRANConfigurationTransfer'):
        return 'NG-RAN', 'AMF', 'UplinkRANConfigurationTransfer'
    # TS 38.413 V17.9.0 §§8.10.2, 8.11, 8.12, 8.15 and 8.16.
    for source, target, messages in (
        ('AMF', 'NG-RAN', ('DownlinkUEAssociatedNRPPaTransport', 'DownlinkNonUEAssociatedNRPPaTransport',
                           'TraceStart', 'DeactivateTrace', 'LocationReportingControl', 'DownlinkRIMInformationTransfer')),
        ('NG-RAN', 'AMF', ('UplinkUEAssociatedNRPPaTransport', 'UplinkNonUEAssociatedNRPPaTransport',
                           'TraceFailureIndication', 'CellTrafficTrace', 'LocationReportingFailureIndication',
                           'LocationReport', 'SecondaryRATDataUsageReport', 'UplinkRIMInformationTransfer')),
    ):
        for message in messages:
            if matches(message):
                return source, target, message
    # TS 38.413 V17.9.0 §§9.2.13.1–9.2.13.5. Capability check and ID mapping
    # have opposite initiators.
    for source, target, messages in (
        ('AMF', 'NG-RAN', ('UERadioCapabilityCheckRequest', 'UERadioCapabilityIDMappingResponse')),
        ('NG-RAN', 'AMF', ('UERadioCapabilityInfoIndication', 'UERadioCapabilityCheckResponse',
                           'UERadioCapabilityIDMappingRequest')),
    ):
        for message in messages:
            if matches(message):
                return source, target, message
    # TS 38.413 sections 8.3.2–8.3.3.
    for message in ('UEContextReleaseRequest', 'UEContextReleaseComplete'):
        if matches(message):
            return 'NG-RAN', 'AMF', message
    if matches('UEContextReleaseCommand'):
        return 'AMF', 'NG-RAN', 'UEContextReleaseCommand'
    # TS 38.413 sections 8.4.1–8.4.7.
    for message in (
        'HandoverRequired',
        'HandoverRequestAcknowledge',
        'HandoverFailure',
        'HandoverNotify',
        'PathSwitchRequest',
        'HandoverCancel',
        'UplinkRANStatusTransfer',
    ):
        if matches(message):
            return 'NG-RAN', 'AMF', message
    for message in (
        'HandoverCommand',
        'HandoverCancelAcknowledge',
        'HandoverPreparationFailure',
        'HandoverRequest',
        'PathSwitchRequestAcknowledge',
        'PathSwitchRequestFailure',
        'DownlinkRANStatusTransfer',
    ):
        if matches(message):
            return 'AMF', 'NG-RAN', message
    # TS 38.413 sections 8.2.1–8.2.3 define the direction of each NGAP message.
    for procedure, initiation in (('Setup', 'Request'), ('Release', 'Command'), ('Modify', 'Request')):
        stem = 'PDUSessionResource' + procedure
        if matches(stem + initiation):
            return 'AMF', 'NG-RAN', 'PDU Session Resource ' + procedure + ' ' + initiation
        if matches(stem + 'Response'):
            return 'NG-RAN', 'AMF', 'PDU Session Resource ' + procedure + ' Response'
    # TS 38.413 V17.9.0 §§9.2.1.7–9.2.1.9, 9.2.2.10 and 9.2.5.4–9.2.5.5.
    for source, target, messages in (
        ('AMF', 'NG-RAN', ('PDUSessionResourceModifyConfirm', 'RerouteNASRequest')),
        ('NG-RAN', 'AMF', ('PDUSessionResourceModifyIndication', 'PDUSessionResourceNotify',
                           'RRCInactiveTransitionReport', 'NASNonDeliveryIndication')),
    ):
        for message in messages:
            if matches(message):
                return source, target, message
    return None


def s1ap_roles(proto):
    if proto.find('.//proto[@name="_ws.malformed"]') is not None:
        return None
    # TS 36.413 V17.6.0 sections 8.2.1–8.2.4, 8.3.1–8.3.3, 8.4.1–8.4.4,
    # 8.6.2.1–8.6.2.3 and 8.7.3.
    directions = {
        'S1SetupRequest': ('eNB', 'MME'),
        'S1SetupResponse': ('MME', 'eNB'),
        'S1SetupFailure': ('MME', 'eNB'),
        'InitialUEMessage': ('eNB', 'MME'),
        'UplinkNASTransport': ('eNB', 'MME'),
        'DownlinkNASTransport': ('MME', 'eNB'),
        'InitialContextSetupRequest': ('MME', 'eNB'),
        'InitialContextSetupResponse': ('eNB', 'MME'),
        'InitialContextSetupFailure': ('eNB', 'MME'),
        'UEContextReleaseRequest': ('eNB', 'MME'),
        'UEContextReleaseCommand': ('MME', 'eNB'),
        'UEContextReleaseComplete': ('eNB', 'MME'),
        'E_RABSetupResponse': ('eNB', 'MME'),
        'E_RABModifyResponse': ('eNB', 'MME'),
        'E_RABReleaseResponse': ('eNB', 'MME'),
        'E_RABReleaseIndication': ('eNB', 'MME'),
        'E_RABModificationIndication': ('eNB', 'MME'),
        'E_RABSetupRequest': ('MME', 'eNB'),
        'E_RABModifyRequest': ('MME', 'eNB'),
        'E_RABReleaseCommand': ('MME', 'eNB'),
        'E_RABModificationConfirm': ('MME', 'eNB'),
        'Paging': ('MME', 'eNB'),
        'UECapabilityInfoIndication': ('eNB', 'MME'),
        'HandoverRequired': ('eNB', 'MME'),
        'HandoverRequestAcknowledge': ('eNB', 'MME'),
        'HandoverFailure': ('eNB', 'MME'),
        'HandoverNotify': ('eNB', 'MME'),
        'PathSwitchRequest': ('eNB', 'MME'),
        'HandoverCommand': ('MME', 'eNB'),
        'HandoverPreparationFailure': ('MME', 'eNB'),
        'HandoverRequest': ('MME', 'eNB'),
        'PathSwitchRequestAcknowledge': ('MME', 'eNB'),
        'PathSwitchRequestFailure': ('MME', 'eNB'),
        # TS 36.413 V17.6.0 §§9.1.5.13–9.1.5.14, 9.1.8.7–9.1.8.12 and 8.13–8.14.
        'ENBStatusTransfer': ('eNB', 'MME'),
        'MMEStatusTransfer': ('MME', 'eNB'),
        'ENBConfigurationUpdate': ('eNB', 'MME'),
        'ENBConfigurationUpdateAcknowledge': ('MME', 'eNB'),
        'ENBConfigurationUpdateFailure': ('MME', 'eNB'),
        'MMEConfigurationUpdate': ('MME', 'eNB'),
        'MMEConfigurationUpdateAcknowledge': ('eNB', 'MME'),
        'MMEConfigurationUpdateFailure': ('eNB', 'MME'),
        'ENBDirectInformationTransfer': ('eNB', 'MME'),
        'MMEDirectInformationTransfer': ('MME', 'eNB'),
        # TS 36.413 V17.6.0 §§9.1.7.4–9.1.7.5.
        'NASNonDeliveryIndication': ('eNB', 'MME'),
        'RerouteNASRequest': ('MME', 'eNB'),
    }
    if proto.find('./field[@name="s1ap.S1AP_PDU"]') is not None:
        outer = _ran_pdu_message(proto, outer_only=True)
        if outer and outer[0] == _ran_pdu_kind(outer[1]) and (roles := directions.get(outer[1])):
            return (*roles, 'S1AP ' + outer[1])
        return None
    matches = [message for message in directions if fields(proto, 's1ap.' + message + '_element')]
    if len(matches) == 1:
        message, = matches
        return (*directions[message], 'S1AP ' + message)
    return None


SPLIT_RAN_DIRECTIONS = {
    # TS 38.473 V19.3.0 sections 8.2.3–8.2.7, 8.3.1–8.3.6, 8.4.1–8.4.4 and 8.5–8.13.
    # Section 8.2.8 permits either end to initiate F1 Removal.
    'f1ap': (('gNB-DU', 'gNB-CU'), {
        'F1SetupRequest', 'InitialULRRCMessageTransfer', 'ULRRCMessageTransfer',
        'UEContextSetupResponse', 'UEContextSetupFailure', 'UEContextReleaseRequest',
        'UEContextReleaseComplete', 'UEContextModificationResponse',
        'UEContextModificationFailure', 'UEContextModificationRequired', 'WriteReplaceWarningResponse',
        'GNBDUConfigurationUpdate', 'GNBCUConfigurationUpdateAcknowledge', 'GNBCUConfigurationUpdateFailure',
        'GNBDUStatusIndication', 'UEInactivityNotification', 'RRCDeliveryReport',
        'CellTrafficTrace', 'DUCURadioInformationTransfer',
        'GNBDUResourceCoordinationResponse', 'PWSCancelResponse', 'PWSRestartIndication', 'PWSFailureIndication',
        'BAPMappingConfigurationAcknowledge',
        'BAPMappingConfigurationFailure',
        'GNBDUResourceConfigurationAcknowledge',
        'GNBDUResourceConfigurationFailure',
        'IABTNLAddressResponse',
        'IABTNLAddressFailure',
        'IABUPConfigurationUpdateResponse',
        'IABUPConfigurationUpdateFailure',
        'MIABF1SetupOutcomeNotification',
        'DUCUAccessAndMobilityIndication',
        'ReferenceTimeInformationReport',
        'PositioningAssistanceInformationFeedback',
        'PositioningMeasurementResponse',
        'PositioningMeasurementFailure',
        'PositioningMeasurementReport',
        'PositioningMeasurementFailureIndication',
        'TRPInformationResponse',
        'TRPInformationFailure',
        'PositioningInformationResponse',
        'PositioningInformationFailure',
        'PositioningActivationResponse',
        'PositioningActivationFailure',
        'E_CIDMeasurementInitiationResponse',
        'E_CIDMeasurementInitiationFailure',
        'E_CIDMeasurementFailureIndication',
        'E_CIDMeasurementReport',
        'PositioningInformationUpdate',
        'PRSConfigurationResponse',
        'PRSConfigurationFailure',
        'MeasurementPreconfigurationConfirm',
        'MeasurementPreconfigurationRefuse',
    }, {
        'F1SetupResponse', 'F1SetupFailure', 'DLRRCMessageTransfer',
        'UEContextSetupRequest', 'UEContextReleaseCommand', 'UEContextModificationRequest',
        'UEContextModificationConfirm', 'UEContextModificationRefuse', 'WriteReplaceWarningRequest',
        'GNBCUConfigurationUpdate', 'GNBDUConfigurationUpdateAcknowledge', 'GNBDUConfigurationUpdateFailure', 'Paging',
        'TraceStart', 'DeactivateTrace', 'CUDURadioInformationTransfer',
        'GNBDUResourceCoordinationRequest', 'PWSCancelRequest', 'SystemInformationDeliveryCommand',
        'BAPMappingConfiguration',
        'GNBDUResourceConfiguration',
        'IABTNLAddressRequest',
        'IABUPConfigurationUpdateRequest',
        'MIABF1SetupTriggering',
        'AccessAndMobilityIndication',
        'ReferenceTimeInformationReportingControl',
        'PositioningAssistanceInformationControl',
        'PositioningMeasurementRequest',
        'PositioningMeasurementAbort',
        'PositioningMeasurementUpdate',
        'TRPInformationRequest',
        'PositioningInformationRequest',
        'PositioningActivationRequest',
        'PositioningDeactivation',
        'E_CIDMeasurementInitiationRequest',
        'E_CIDMeasurementTerminationCommand',
        'PRSConfigurationRequest',
        'MeasurementPreconfigurationRequired',
        'MeasurementActivation',
        'PosSystemInformationDeliveryCommand',
        'SRSInformationReservationNotification',
    }),
    # TS 38.463 V16.9.0 sections 8.2.3–8.2.6, 8.2.8–8.2.10, 8.3.1–8.3.8,
    # 8.3.10–8.3.11, 8.4 and 8.5.1. Section 8.2.7 permits either end to initiate E1 Release.
    'e1ap': (('gNB-CU-UP', 'gNB-CU-CP'), {
        'GNB_CU_UP_E1SetupRequest', 'GNB_CU_CP_E1SetupResponse', 'GNB_CU_CP_E1SetupFailure',
        'BearerContextSetupResponse', 'BearerContextSetupFailure', 'BearerContextModificationResponse',
        'BearerContextModificationFailure', 'BearerContextModificationRequired',
        'BearerContextReleaseComplete', 'BearerContextReleaseRequest',
        'GNB_CU_UP_ConfigurationUpdate', 'GNB_CU_CP_ConfigurationUpdateAcknowledge',
        'GNB_CU_CP_ConfigurationUpdateFailure',
        'GNB_CU_UP_StatusIndication', 'ResourceStatusResponse', 'ResourceStatusFailure', 'ResourceStatusUpdate',
        'BearerContextInactivityNotification', 'DLDataNotification', 'ULDataNotification',
        'DataUsageReport', 'MRDC_DataUsageReport', 'CellTrafficTrace',
        'IAB_UPTNLAddressUpdateAcknowledge', 'IAB_UPTNLAddressUpdateFailure',
    }, {
        'GNB_CU_CP_E1SetupRequest', 'GNB_CU_UP_E1SetupResponse', 'GNB_CU_UP_E1SetupFailure',
        'BearerContextSetupRequest', 'BearerContextModificationRequest',
        'BearerContextModificationConfirm', 'BearerContextReleaseCommand',
        'GNB_CU_CP_ConfigurationUpdate', 'GNB_CU_UP_ConfigurationUpdateAcknowledge',
        'GNB_CU_UP_ConfigurationUpdateFailure',
        'ResourceStatusRequest', 'TraceStart', 'DeactivateTrace', 'IAB_UPTNLAddressUpdate',
    }),
}


def _ran_pdu_message(proto, *, outer_only=False):
    protocol = proto.get('name')
    pdu_name = 'XnAP' if protocol == 'xnap' else protocol.upper()
    field_name = f'{protocol}.{pdu_name}_PDU'
    pdus = proto.findall(f'./field[@name="{field_name}"]') if outer_only else fields(proto, field_name)
    if len(pdus) != 1 or len(pdus[0]) != 1:
        return None
    wrapper, = pdus[0]
    kind = wrapper.get('name', '').removeprefix(protocol + '.').removesuffix('_element')
    if kind not in ('initiatingMessage', 'successfulOutcome', 'unsuccessfulOutcome'):
        return None
    value_name = (kind + 'value' if kind == 'initiatingMessage' and protocol in ('f1ap', 'e1ap', 'ngap', 's1ap')
                  else kind + '_value')
    values = [node for node in wrapper if node.get('name') == f'{protocol}.{value_name}_element']
    if len(values) != 1 or len(values[0]) != 1:
        return None
    witness, = values[0]
    name = witness.get('name', '').removeprefix(protocol + '.').removesuffix('_element')
    if witness.get('name') != f'{protocol}.{name}_element':
        return None
    return kind, name, witness


def ran_setup_observation(proto, node_ids):
    protocol = proto.get('name')
    x2 = protocol == 'x2ap'
    name, pdu, procedure, ie_id, id_field = (
        ('X2', 'X2AP', '6', '21', 'GlobalENB_ID_element') if x2 else
        ('Xn', 'XnAP', '17', '14', 'GlobalNG_RANNode_ID'))
    outer = _ran_pdu_message(proto, outer_only=True)
    if outer is None or outer[:2] not in (('initiatingMessage', name + 'SetupRequest'),
                                        ('successfulOutcome', name + 'SetupResponse')):
        return None
    kind, _, body = outer
    wrapper = proto.find(f'./field[@name="{protocol}.{pdu}_PDU"]/field[@name="{protocol}.{kind}_element"]')
    if [node.get('show') for node in wrapper.findall(f'./field[@name="{protocol}.procedureCode"]')] != [procedure]:
        return None
    # TS 36.423 V18.4.0 §§8.3.3.2, 9.1.2.3–4 and 9.2.22, and
    # TS 38.423 V18.9.0 §§8.4.1, 9.1.3.1–2 and 9.2.2.1–4.
    # The mandatory identity IE identifies the sender of this Setup message.
    identity = None
    ies = body.findall(f'./field[@name="{protocol}.protocolIEs"]/field/field[@name="{protocol}.ProtocolIE_Field_element"]')
    advertised = [(ie, [node.get('show') for node in ie.findall(f'./field[@name="{protocol}.id"]')])
                  for ie in ies]
    matches = [(ie, identifiers) for ie, identifiers in advertised if ie_id in identifiers]
    if len(matches) == 1 and matches[0][1] == [ie_id]:
        ids = matches[0][0].findall(f'./field[@name="{protocol}.protocolIE_Field_value_element"]'
                                   f'/field[@name="{protocol}.{id_field}"]')
        if len(ids) == 1 and (parsed := _x2_enb_id(ids[0]) if x2 else _xn_node_id(ids[0])):
            value, role = parsed
            label = 'Global eNB ID' if x2 else 'Global NG-RAN Node ID'
            identity = value, role, label, node_ids[ids[0]]
    return node_ids[body], identity


def _ran_id_value(node, plmn_name, kind, bits, identifier):
    plmns = node.findall(f'./field[@name="{plmn_name}"]')
    plmn = plmns[0].get('value', '').lower() if len(plmns) == 1 else ''
    if not re.fullmatch(r'[0-9]{2}[0-9f][0-9]{3}', plmn):
        return None
    mcc = plmn[1] + plmn[0] + plmn[3]
    mnc = plmn[5] + plmn[4] + (plmn[2] if plmn[2] != 'f' else '')
    padding = -bits % 8
    if not re.fullmatch(f'[0-9a-fA-F]{{{(bits + padding) // 4}}}', identifier):
        return None
    value = int(identifier, 16)
    if value & ((1 << padding) - 1):
        return None
    return f'{mcc}-{mnc} / {kind} {value >> padding}'


def _ran_enb_bits(choice, variants):
    variants_present = [(variants[child.get('name')], child.get('value', '')) for child in choice
                        if child.get('name') in variants]
    if len(variants_present) == 1:
        (kind, bits), identifier = variants_present[0]
        return kind, bits, identifier
    return None


def _x2_enb_id(node):
    choices = node.findall('./field[@name="x2ap.eNB_ID"]')
    variants = {'x2ap.macro_eNB_ID': ('Macro', 20), 'x2ap.home_eNB_ID': ('Home', 28),
                'x2ap.short_Macro_eNB_ID': ('Short Macro', 18), 'x2ap.long_Macro_eNB_ID': ('Long Macro', 21)}
    if len(choices) == 1 and (bits := _ran_enb_bits(choices[0], variants)):
        if value := _ran_id_value(node, 'x2ap.pLMN_Identity', *bits):
            return value, 'eNB'
    return None


def _xn_node_id(node):
    nodes = [child for child in node if child.get('name') in ('xnap.gNB_element', 'xnap.ng_eNB_element')]
    if len(nodes) != 1:
        return None
    peer, = nodes
    if peer.get('name') == 'xnap.gNB_element':
        choices = peer.findall('./field[@name="xnap.gnb_id"]')
        if len(choices) != 1 or choices[0].get('show') != '0':
            return None
        lengths = choices[0].findall('./field[@name="per.bit_string_length"]')
        ids = choices[0].findall('./field[@name="xnap.gnb_ID"]')
        width = lengths[0].get('show', '') if len(lengths) == 1 else ''
        if len(ids) == 1 and re.fullmatch(r'2[2-9]|3[0-2]', width):
            if value := _ran_id_value(peer, 'xnap.plmn_id', 'gNB', int(width), ids[0].get('value', '')):
                return f'{value} ({width} bits)', 'gNB'
    else:
        choices = peer.findall('./field[@name="xnap.enb_id"]')
        variants = {'xnap.enb_ID_macro': ('ng-eNB Macro', 20), 'xnap.enb_ID_shortmacro': ('ng-eNB Short Macro', 18),
                    'xnap.enb_ID_longmacro': ('ng-eNB Long Macro', 21)}
        if len(choices) == 1 and (bits := _ran_enb_bits(choices[0], variants)):
            if value := _ran_id_value(peer, 'xnap.plmn_id', *bits):
                return value, 'ng-eNB'
    return None


RAN_PROCEDURE_DIRECTIONS = {
    # TS 36.423 V18.4.0 sections 8.7.4.2–8.7.4.3, SgNB Addition Preparation.
    'x2ap': {
        ('initiatingMessage', 'SgNBAdditionRequest'): ('MeNB', 'SgNB'),
        ('successfulOutcome', 'SgNBAdditionRequestAcknowledge'): ('SgNB', 'MeNB'),
        ('unsuccessfulOutcome', 'SgNBAdditionRequestReject'): ('SgNB', 'MeNB'),
    },
    # TS 38.423 V18.9.0 sections 8.2.1, 8.2.2, 8.2.4 and 8.2.12.
    'xnap': {
        ('initiatingMessage', 'HandoverRequest'): ('Source NG-RAN node', 'Target NG-RAN node'),
        ('successfulOutcome', 'HandoverRequestAcknowledge'): ('Target NG-RAN node', 'Source NG-RAN node'),
        ('unsuccessfulOutcome', 'HandoverPreparationFailure'): ('Target NG-RAN node', 'Source NG-RAN node'),
        ('initiatingMessage', 'SNStatusTransfer'): ('Source NG-RAN node', 'Target NG-RAN node'),
        ('initiatingMessage', 'RetrieveUEContextRequest'): ('New NG-RAN node', 'Old NG-RAN node'),
        ('successfulOutcome', 'RetrieveUEContextResponse'): ('Old NG-RAN node', 'New NG-RAN node'),
        ('unsuccessfulOutcome', 'RetrieveUEContextFailure'): ('Old NG-RAN node', 'New NG-RAN node'),
        ('initiatingMessage', 'RetrieveUEContextConfirm'): ('New NG-RAN node', 'Old NG-RAN node'),
    },
}


def ran_peer_procedure_roles(proto):
    if not (message := _ran_pdu_message(proto)):
        return None
    kind, name, witness = message
    if roles := RAN_PROCEDURE_DIRECTIONS[proto.get('name')].get((kind, name)):
        return roles, witness
    return None


def xn_handover_observation(proto, node_ids):
    if not (message := _ran_pdu_message(proto)):
        return None
    kind, name, witness = message
    if (kind, name) not in {
        ('initiatingMessage', 'HandoverRequest'), ('successfulOutcome', 'HandoverRequestAcknowledge'),
        ('unsuccessfulOutcome', 'HandoverPreparationFailure'), ('initiatingMessage', 'HandoverCancel'),
        ('initiatingMessage', 'UEContextRelease'),
    }:
        return None
    ids = {}
    for item in witness.findall('./field[@name="xnap.protocolIEs"]/field/field[@name="xnap.ProtocolIE_Field_element"]'):
        selector = item.find('./field[@name="xnap.id"]')
        key = selector.get('show') if selector is not None else None
        if key not in ('73', '79'):
            continue
        values = item.findall('./field[@name="xnap.protocolIE_Field_value_element"]/field[@name="xnap.NG_RANnodeUEXnAPID"]')
        value = values[0].get('show', '') if len(values) == 1 else ''
        ids[key] = value if key not in ids and re.fullmatch(r'[0-9]{1,10}', value) else None
    return name, ids.get('73'), ids.get('79'), node_ids[witness]


def _link_xn_handover_releases(messages):
    # TS 38.423 V18.9.0 sections 8.2.1, 8.2.3 and 8.2.7. A release alone can
    # also be for dual connectivity or retrieval, so require this handover's exchange.
    pending = {}
    for message in messages:
        if not (observation := message.pop('_xnHandover', None)):
            continue
        name, source_id, target_id, field_id = observation
        source = _selectors(message, 'source', None)
        target = _selectors(message, 'target', None)
        if not (source and target and source_id):
            continue
        endpoints = (_endpoint_key(message, 'source', source), _endpoint_key(message, 'target', target))
        forward = name in ('HandoverRequest', 'HandoverCancel')
        key = (*(endpoints if forward else endpoints[::-1]), source_id)
        if name == 'HandoverRequest':
            pending[key] = (None, key in pending)
        elif name in ('HandoverCancel', 'HandoverPreparationFailure'):
            pending.pop(key, None)
        elif name == 'HandoverRequestAcknowledge' and key in pending:
            previous, ambiguous = pending[key]
            pending[key] = (target_id, ambiguous or not target_id or previous not in (None, target_id))
        elif name == 'UEContextRelease':
            bound, ambiguous = pending.pop(key, (None, True))
            if target_id and bound == target_id and not ambiguous:
                message['_ranPeerProcedureRoles'] = {
                    'source': {'name': 'Target NG-RAN node', 'fieldId': field_id},
                    'target': {'name': 'Source NG-RAN node', 'fieldId': field_id},
                }


def _ran_pdu_kind(name):
    # TS 38.413 and TS 36.413 classify Handover Command as the reply to Handover Required.
    if name == 'HandoverCommand' or name.endswith(('Response', 'Complete', 'Confirm', 'Acknowledge')):
        return 'successfulOutcome'
    if name.endswith(('Failure', 'Refuse')):
        return 'unsuccessfulOutcome'
    return 'initiatingMessage'


def split_ran_roles(proto):
    protocol = proto.get('name')
    direction, upstream, downstream = SPLIT_RAN_DIRECTIONS[protocol]
    # An embedded or malformed PDU cannot attest the observed transmitter's role.
    if proto.find('.//proto[@name="_ws.malformed"]') is not None:
        return None
    if not (message := _ran_pdu_message(proto, outer_only=True)):
        return None
    kind, name, witness = message
    if name not in upstream and name not in downstream:
        return None
    if kind != _ran_pdu_kind(name):
        return None
    roles = direction if name in upstream else direction[::-1]
    return (*roles, protocol.upper() + ' ' + name), witness


def f1u_observation(proto, captured_length):
    # TS 38.425 V17.3.0 sections 5.4.1–5.4.2 and 5.5.2.1–5.5.2.2.
    if [node.get('show') for node in proto if node.get('name') == 'gtp.message'] != ['0xff']:
        return None
    extensions = [node for node in proto if node.get('name') == 'gtp.ext_hdr']
    containers = [node for extension in extensions for node in extension.iter('proto')
                  if node.get('name') == 'nrup']
    header_types = fields(proto, 'gtp.ext_hdr.next')
    if len(containers) != 1 or sum(node.get('value') == '84' for node in header_types) != 1:
        return None
    container, = containers
    pdu_types = fields(container, 'nrup.pdu_type')
    if len(pdu_types) != 1:
        return None
    witness, = pdu_types
    kind = witness.get('show')
    if kind == '0':
        discard = fields(container, 'nrup.dl_disc_blks')
        label = 'DL User Data with Discard Blocks' if [node.get('show') for node in discard] == ['True'] else 'DL User Data'
        return ('gNB-CU-UP', 'gNB-DU', 'NR-U DL User Data'), witness, label
    if kind == '1':
        label = 'DL Data Delivery Status'
        # PDML can put the T-PDU bytes in a separate fake-field-wrapper.
        header_length = proto.get('size', '')
        lengths = fields(proto, 'gtp.length')
        length = lengths[0].get('show', '') if len(lengths) == 1 else ''
        if all(value.isdecimal() for value in (header_length, length, captured_length)) and (
                int(header_length) < int(length) + 8 <= int(captured_length)):
            label = 'UL User Data with DL Data Delivery Status'
        return ('gNB-DU', 'gNB-CU-UP', 'NR-U DL Data Delivery Status'), witness, label
    return None


def vxlan_context(protos):
    """Bind the decoded VXLAN header and inner Ethernet to the outer UDP."""
    tunnels = [i for i, layer in enumerate(protos) if layer.get('name') == 'vxlan']
    if len(tunnels) != 1:
        return None
    index, = tunnels
    if index < 2 or index + 1 >= len(protos):
        return None
    outer, udp, tunnel, ethernet = protos[index - 2:index + 2]
    if (outer.get('name') not in ('ip', 'ipv6') or udp.get('name') != 'udp'
            or ethernet.get('name') != 'eth'):
        return None

    def unique(layer, name):
        values = fields(layer, name)
        return values[0].get('show', '') if len(values) == 1 else ''

    try:
        start = int(udp.get('pos', ''))
        end = start + int(unique(udp, 'udp.length'))
        ethernet_start = int(ethernet.get('pos', ''))
        vni = int(unique(tunnel, 'vxlan.vni'))
        if (unique(tunnel, 'vxlan.flag_i') not in ('True', '1') or not 0 <= vni < 2**24
                or int(tunnel.get('pos', '')) != start + 8
                or ethernet_start != start + 16 or ethernet_start >= end):
            return None
    except ValueError:
        return None
    inner = next((layer for layer in protos[index + 2:] if layer.get('name') in ('ip', 'ipv6', 'arp')), None)
    if inner is not None and inner.get('name') == 'arp':
        inner = ethernet
    return tunnel, outer, inner, vni, end


def vxlan_participants(proto, protos, context, node_ids):
    tunnel, outer, inner, vni, end = context
    is_tunnel = proto is tunnel
    network = outer if is_tunnel else inner
    if network is None:
        return None
    if not is_tunnel:
        between = protos[protos.index(network) + 1:protos.index(proto)]
        if any(layer.get('name') in ('ip', 'ipv6', 'icmp', 'icmpv6', 'gtp', 'vxlan') for layer in between):
            return None
        try:
            position = int(proto.get('pos', ''))
            if not int(network.get('pos', '')) < position < end:
                return None
        except ValueError:
            return None
    namespace = 'VXLAN underlay' if is_tunnel else f'VXLAN overlay {vni}'
    return _header_participants(network, namespace, node_ids)


def icmp_participants(proto, protos, node_ids):
    # RFC 792 and RFC 4443 section 2.4 distinguish the outer message from
    # the original packet quoted by an error. RFC 4861 also defines NDP targets.
    expected = 'ipv6' if proto.get('name') == 'icmpv6' else 'ip'
    network_headers = [layer for layer in protos[:protos.index(proto)]
                       if layer.get('name') in ('ip', 'ipv6')]
    if len(network_headers) != 1 or network_headers[0].get('name') != expected:
        return None
    network, = network_headers
    return _header_participants(network, 'IPv6' if expected == 'ipv6' else 'IPv4', node_ids)


def ip_control_participants(proto, preceding_layers, overlay, node_ids):
    # Group records, encapsulated packets and advertised virtual addresses
    # can differ from the actual endpoints in the immediate IP carrier.
    name = proto.get('name')
    unresolved = (name, (None, None))
    network_headers = [layer for layer in preceding_layers if layer.get('name') in ('ip', 'ipv6')]
    if overlay:
        inner = overlay[2]
        if inner not in network_headers or network_headers[-1] is not inner:
            return unresolved
        network = inner
    elif len(network_headers) == 1:
        network, = network_headers
    else:
        return unresolved
    ipv6 = network.get('name') == 'ipv6'
    expected = '2'
    if name == 'pim':
        versions = proto.findall('field[@name="pim.version"]')
        version = versions[0].get('show') if len(versions) == 1 else None
        if version not in ('1', '2'):
            return unresolved
        expected = '2' if version == '1' else '103'
    elif name == 'vrrp':
        expected = '112'
    if ipv6 and expected == '2':
        return unresolved
    try:
        start = int(proto.get('pos', ''))
        ip_start = int(network.get('pos', ''))
        protocol = network.findall('field[@name="ipv6.nxt"]' if ipv6 else 'field[@name="ip.proto"]')
        if len(protocol) != 1 or protocol[0].get('show') != expected:
            return unresolved
        if ipv6:
            header_length = 40
        else:
            lengths = network.findall('field[@name="ip.hdr_len"]')
            if len(lengths) != 1:
                return unresolved
            header_length = int(lengths[0].get('show', ''))
            if not 20 <= header_length <= 60 or header_length % 4:
                return unresolved
        if ip_start < 0 or ip_start + header_length != start or (overlay and start >= overlay[4]):
            return unresolved
    except ValueError:
        return unresolved
    namespace = f'VXLAN overlay {overlay[3]}' if overlay else 'IPv6' if ipv6 else 'IPv4'
    if name == 'vrrp':
        # A VRRP destination is link-local. The same addresses can appear
        # on multiple VLANs in one mirrored capture interface.
        link_start = preceding_layers.index(overlay[0]) if overlay else 0
        link_layers = preceding_layers[link_start:preceding_layers.index(network)]
        tags = [layer.findall('field[@name="vlan.id"]') for layer in link_layers if layer.get('name') == 'vlan']
        if any(len(tag) != 1 or not re.fullmatch(r'[0-9]{1,4}', tag[0].get('show', ''))
               or int(tag[0].get('show')) > 4095 for tag in tags):
            return unresolved
        namespace = (namespace, name, *(int(tag[0].get('show')) for tag in tags))
    return _header_participants(network, namespace, node_ids) or unresolved


def icmp_quoted_endpoints(proto, node_ids):
    # RFC 792 and RFC 4443 sections 3.1–3.4 place the quoted IP header
    # immediately after the eight-byte ICMP error header.
    name = proto.get('name')
    ipv6 = name == 'icmpv6'
    types = ('1', '2', '3', '4') if ipv6 else ('3', '4', '5', '11', '12')
    observed_types = [node.get('show') for node in proto if node.get('name') == name + '.type']
    if len(observed_types) != 1 or observed_types[0] not in types:
        return None
    position = proto.get('pos', '')
    if not position.isascii() or not position.isdecimal():
        return None
    expected = 'ipv6' if ipv6 else 'ip'
    headers = [layer for layer in proto.iter('proto') if layer.get('name') == expected
               and layer.get('pos') == str(int(position) + 8)]
    if len(headers) != 1:
        return None
    network, = headers
    endpoints = _header_participants(network, expected, node_ids)
    if not endpoints or not all(endpoints[1]):
        return None
    return {side: {'address': endpoint[0], 'fieldId': endpoint[3]}
            for side, endpoint in zip(('source', 'target'), endpoints[1])}


def icmp_query_observation(proto, preceding_layers, participants):
    # RFC 792 uses the identifier and sequence number in these query pairs.
    types = {'8': ('Echo', True), '0': ('Echo', False), '13': ('Timestamp', True),
             '14': ('Timestamp', False), '17': ('Address Mask', True), '18': ('Address Mask', False)}
    values = []
    for name in ('type', 'code', 'ident', 'seq'):
        matches = [node.get('show', '') for node in proto if node.get('name') == 'icmp.' + name]
        if len(matches) != 1 or not re.fullmatch(r'[0-9]{1,5}', matches[0]):
            return None
        values.append(matches[0])
    icmp_type, code, identity, sequence = values
    source, target = participants[1]
    if code != '0' or icmp_type not in types or not source or not target or source[0] == target[0]:
        return None
    if any(ip_address(endpoint[0]).is_multicast or endpoint[0] == '255.255.255.255' for endpoint in (source, target)):
        return None
    if int(identity) > 65535 or int(sequence) > 65535:
        return None
    tags = tuple(node.get('show', '') for layer in preceding_layers if layer.get('name') == 'vlan'
                 for node in layer if node.get('name') == 'vlan.id')
    if len(tags) != sum(layer.get('name') == 'vlan' for layer in preceding_layers):
        return None
    family, request = types[icmp_type]
    endpoints = (source[0], target[0]) if request else (target[0], source[0])
    return (participants[0], tags, family, identity, sequence, *endpoints), request


def link_icmp_queries(messages):
    exchanges = defaultdict(lambda: ([], []))
    for message in messages:
        if observation := message.pop('_icmpQuery', None):
            key, request = observation
            location = message['packetLocations'][0]
            scope = (location.get('sectionNumber', ''), location['interfaceId'])
            exchanges[(*scope, *key)][0 if request else 1].append(message)
    for requests, replies in exchanges.values():
        if len(requests) != 1 or len(replies) != 1:
            continue
        request, = requests
        reply, = replies
        if request['order'] >= reply['order']:
            continue
        for current, peer, kind in ((request, reply, 'reply'), (reply, request, 'request')):
            current['icmpQueryPeer'] = {'messageId': peer['id'], 'frame': peer['order'][0], 'kind': kind}


def link_sctp_address_changes(messages):
    # RFC 5061 §4.1 copies the request serial into the acknowledgement.
    # The requester's address may change before the acknowledgement arrives.
    exchanges = defaultdict(lambda: ([], []))
    for message in messages:
        if not (observation := message.pop('_sctpAddressChange', None)):
            continue
        serial, request, tags = observation
        association = message['_sctpControlAssociation']['scope']
        responder = message['dst'] if request else message['src']
        ports = (message['src_port'], message['dst_port']) if request else (message['dst_port'], message['src_port'])
        exchanges[association, tags, responder, ports, serial][0 if request else 1].append(message)
    for requests, replies in exchanges.values():
        if len(requests) != 1 or len(replies) != 1:
            continue
        request, = requests
        reply, = replies
        if request['order'][0] >= reply['order'][0]:
            continue
        for current, peer, kind in ((request, reply, 'reply'), (reply, request, 'request')):
            current['sctpAddressChangePeer'] = {'messageId': peer['id'], 'frame': peer['order'][0], 'kind': kind}


def ethernet_participants(proto, protos, node_ids, layer_scope):
    """Use the transmitting Ethernet header and its link-layer destination."""
    layers = protos[:protos.index(proto)]
    headers = [layer for layer in layers if layer.get('name') == 'eth']
    namespace = (layer_scope,)
    if len(headers) != 1:
        return namespace, (None, None)
    ethernet, = headers
    vlan_stack = []
    for layer in layers[layers.index(ethernet) + 1:]:
        if layer.get('name') in ('ethertype', 'llc'):
            continue
        tags = [node.get('show', '') for node in layer if node.get('name') == 'vlan.id']
        if layer.get('name') != 'vlan' or len(tags) != 1 or not tags[0].isdecimal():
            return namespace, (None, None)
        vlan_stack.append(tags[0])
    namespace += tuple(vlan_stack)
    _, (source, target) = _header_participants(ethernet, namespace, node_ids) or (namespace, (None, None))
    if source and (source[0] == '00:00:00:00:00:00' or _group_mac(source[0])):
        source = None
    if target and target[0] == '00:00:00:00:00:00':
        target = None
    if target and _group_mac(target[0]):
        address, label, witness, field_id = target
        label = 'Ethernet broadcast' if address == 'ff:ff:ff:ff:ff:ff' else 'Multicast ' + label
        target = (address, label, witness, field_id)
    return namespace, (source, target)


def _group_mac(address):
    return bool(int(address[:2], 16) & 1)


def _header_participants(network, namespace, node_ids):
    sides = []
    for side in ('src', 'dst'):
        name = network.get('name') + '.' + side
        candidates = [node for node in network if node.get('name') == name]
        endpoint = None
        if len(candidates) == 1:
            node, = candidates
            if network.get('name') == 'eth':
                mac = node.get('show', '').lower()
                if MAC48.fullmatch(mac):
                    endpoint = (mac, mac, name, node_ids[node])
                sides.append(endpoint)
                continue
            try:
                address = ip_address(node.get('show', ''))
            except ValueError:
                address = None
            if address and not address.is_unspecified:
                label = ('Multicast ' if address.is_multicast else '') + str(address)
                endpoint = (str(address), label, name, node_ids[node])
        sides.append(endpoint)
    return (namespace, sides) if any(sides) else None


def zigbee_participants(proto, protos, node_ids):
    name = proto.get('name')
    if name == 'wpan':
        address_layer = proto
        fields_by_side = (('wpan.src64', 'wpan.src16'), ('wpan.dst64', 'wpan.dst16'))
        namespace = 'IEEE 802.15.4'
    else:
        networks = [layer for layer in protos if layer.get('name') == 'zbee_nwk']
        if len(networks) != 1 or name not in ('zbee_nwk', 'zbee_aps'):
            return None
        address_layer, = networks
        fields_by_side = (('zbee_nwk.src',), ('zbee_nwk.dst',))
        namespace = 'Zigbee NWK'

    macs = [layer for layer in protos if layer.get('name') == 'wpan']
    pan_ids = {node.get('show', '').lower() for mac in macs for field in ('wpan.src_pan', 'wpan.dst_pan')
               for node in fields(mac, field)}
    pans = pan_ids - {'0xffff'}
    pan = next(iter(pans)) if len(macs) == len(pans) == 1 else ''
    sides = []
    for candidates in fields_by_side:
        observed = None
        for candidate in candidates:
            nodes = fields(address_layer, candidate)
            if not nodes:
                continue
            if len(nodes) == 1:
                node, = nodes
                value = node.get('show', '').lower()
                if re.fullmatch(r'(?:[0-9a-f]{2}:){7}[0-9a-f]{2}', value):
                    observed = (('extended', value), 'EUI-64 ' + value)
                elif re.fullmatch(r'0x[0-9a-f]{4}', value) and re.fullmatch(r'0x[0-9a-f]{4}', pan):
                    observed = (('short', pan, value), 'Short address ' + value)
                if observed:
                    identity, label = observed
                    observed = (identity, label, candidate, node_ids[node])
            break
        sides.append(observed)
    return (namespace, sides) if any(sides) else None


def bundled_ss7_carriers(packet, carriers, *, m3ua_ppid0=False):
    """Associate routing headers with unique complete SCTP DATA ranges."""
    chunks = {}
    for sctp in packet.findall('proto[@name="sctp"]'):
        for chunk in sctp.findall('field[@name="sctp.chunk"]'):
            if ([node.get('show') for node in fields(chunk, 'sctp.chunk_type')] != ['0']
                    or any([node.get('show') for node in fields(chunk, 'sctp.data_' + flag + '_bit')]
                           != ['True'] for flag in ('b', 'e'))):
                continue
            lengths = fields(chunk, 'sctp.chunk_length')
            ppids = fields(chunk, 'sctp.data_payload_proto_id')
            if len(lengths) != 1 or len(ppids) != 1:
                continue
            ppid = ppids[0].get('show')
            if ppid not in ('2', '3', '5') and not (ppid == '0' and m3ua_ppid0):
                continue
            try:
                start = int(chunk.get('pos', ''))
                length = int(lengths[0].get('show', ''))
            except ValueError:
                continue
            if start >= 0 and length > 16:
                span = (start + 16, start + length)
                chunks.setdefault(span, []).append('m3ua' if ppid in ('0', '3') else 'mtp3')

    roots = set(packet.findall('proto'))
    bounded = []
    for carrier in carriers:
        if carrier not in roots or not (span := _ss7_span(carrier)):
            continue
        start, end = span
        ranges = [extent for extent in chunks if extent[0] <= start < end <= extent[1]]
        if len(ranges) == 1:
            bounded.append((carrier, end, ranges[0]))
    counts = Counter(extent for _, _, extent in bounded)
    return [(carrier, end, extent[1]) for carrier, end, extent in bounded
            if counts[extent] == 1 and chunks[extent] == [carrier.get('name')]]


def _ss7_span(proto):
    try:
        start, size = int(proto.get('pos', '')), int(proto.get('size', ''))
    except ValueError:
        return None
    if start >= 0 and size > 0 and not any(node.get('lab-data-source') for node in proto.iter()):
        return start, start + size
    return None


def ss7_message_carrier(proto, carriers, bounded, *, direct):
    if len(carriers) == 1:
        return carriers[0]
    if direct and (span := _ss7_span(proto)):
        start, end = span
        candidates = [carrier for carrier, payload_start, chunk_end in bounded
                      if payload_start <= start < end <= chunk_end]
        if len(candidates) == 1:
            return candidates[0]
    return None


def ss7_point_codes(carrier, node_ids):
    name = carrier.get('name')
    prefix = 'm3ua.protocol_data_' if name == 'm3ua' else 'mtp3.'
    codes = {'fields': {}}
    point_code_sizes = []
    for side, suffix in (('source', 'opc'), ('target', 'dpc')):
        values = fields(carrier, prefix + suffix)
        value = values[0].get('show', '') if len(values) == 1 else ''
        if not re.fullmatch(r'[0-9]{1,8}', value) or int(value) > 0xffffff:
            continue
        codes[side] = str(int(value))
        codes['fields'][side] = (prefix + suffix, node_ids[values[0]])
        point_code_sizes.append(values[0].get('size'))
    if not codes['fields']:
        return {}
    indicator = fields(carrier, prefix + ('ni' if name == 'm3ua' else 'network_indicator'))
    network = ''
    if indicator:
        value = indicator[0].get('show', '') if len(indicator) == 1 else ''
        network = str(int(value, 16)) if re.fullmatch(r'(?:0x0)?[0-3]', value) else None
    family = name
    if name == 'mtp3':
        if all(size == '3' for size in point_code_sizes) and carrier.get('size') == '8':
            # ANSI and Chinese ITU both use 24-bit point codes. Keep this
            # routing label separate from the 14-bit and Japanese layouts.
            family = 'mtp3-24-bit'
        elif fields(carrier, 'mtp3.sls_spare'):
            family = 'mtp3-japan'
    codes['domain'] = (family, network)
    # RFC 4666 section 3.3.1 scopes M3UA point codes to the Network Appearance.
    appearances = fields(carrier, 'm3ua.network_appearance') if name == 'm3ua' else []
    if appearances:
        value = appearances[0].get('show', '') if len(appearances) == 1 else ''
        if not re.fullmatch(r'[0-9]{1,10}', value) or int(value) > 0xffffffff:
            codes['networkAppearance'] = None
        else:
            codes['networkAppearance'] = str(int(value))
    return codes


def observed_transport_sockets(layers, transport, node_ids):
    networks = [layer for layer in layers if layer.get('name') in ('ip', 'ipv6')]
    transports = [layer for layer in layers if layer.get('name') in ('tcp', 'udp', 'sctp')]
    if len(networks) != 1 or len(transports) != 1 or transports[0] is not transport:
        return None
    network, = networks
    protocol = transport.get('name')
    if layers.index(network) >= layers.index(transport):
        return None
    sockets = []
    for side in ('src', 'dst'):
        addresses = fields(network, f'{network.get("name")}.{side}')
        ports = fields(transport, f'{protocol}.{side}port')
        if len(addresses) != 1 or len(ports) != 1:
            return None
        address_field, = addresses
        port_field, = ports
        try:
            address = ip_address(address_field.get('show', ''))
        except ValueError:
            return None
        port = port_field.get('show', '')
        if address.is_unspecified or address.is_multicast or not re.fullmatch(r'[0-9]{1,5}', port) or not 1 <= int(port) <= 65535:
            return None
        host = f'[{address}]' if address.version == 6 else str(address)
        sockets.append({'label': f'{host}:{port}', 'transport': protocol.upper(),
                        'fieldIds': [node_ids[address_field], node_ids[port_field]]})
    return sockets


GTPV2_INDIRECT_FORWARDING_RESPONSES = {'167': '166', '169': '168'}
GTPV2_BEARER_RESOURCE_TRIGGERS = {'95', '97', '99'}
GTPV2_PATH_RESPONSES = {'69': '68', '96': '95', '98': '97', '100': '99', **GTPV2_INDIRECT_FORWARDING_RESPONSES}
GTPV2_PATH_MESSAGES = set(GTPV2_PATH_RESPONSES) | set(GTPV2_PATH_RESPONSES.values())
GTPV2_CONTROL_RESPONSES = {'33': '32', '35': '34', '37': '36', '171': '170', '177': '176', **GTPV2_PATH_RESPONSES}
GTPV2_EXCHANGED_MESSAGES = set(GTPV2_CONTROL_RESPONSES) | set(GTPV2_CONTROL_RESPONSES.values())
GTPV2_SCOPED_MESSAGES = (GTPV2_EXCHANGED_MESSAGES - {'32', '33'}) | {'70'}


def _gtpv2_control_digest(proto, udp, kind, seq, teid):
    if kind not in GTPV2_EXCHANGED_MESSAGES:
        return None
    payloads = fields(udp, 'udp.payload')
    if len(payloads) != 1:
        return None
    payload, = payloads
    try:
        datagram = bytes.fromhex(payload.get('value', ''))
        start = int(proto.get('pos', '')) - int(payload.get('pos', ''))
        size = int(proto.get('size', ''))
    except ValueError:
        return None
    if start < 0 or size < 12 or start + size > len(datagram) or payload.get('size') != str(len(datagram)):
        return None
    data = datagram[start:start + size]
    if (int.from_bytes(data[2:4], 'big') + 4 != size or data[0] >> 5 != 2 or not (data[0] & 8)
            or data[1] != int(kind) or data[4:8].hex() != teid or data[8:11].hex() != seq):
        return None
    return hashlib.sha256(data).digest()


def gtpv2_control_header(proto, udp):
    versions = fields(proto, 'gtpv2.version')
    if (len(versions) != 1 or versions[0].get('show') != '2'
            or proto.find('.//proto[@name="_ws.malformed"]') is not None):
        return None
    kinds = proto.findall('./field[@name="gtpv2.message_type"]')
    seqs = proto.findall('./field[@name="gtpv2.seq"]')
    teids = proto.findall('./field[@name="gtpv2.teid"]')
    if len(kinds) == len(seqs) == len(teids) == 1:
        kind, seq, teid = kinds[0].get('show'), seqs[0].get('value', ''), teids[0].get('value', '')
        if re.fullmatch(r'[0-9a-fA-F]{6}', seq) and re.fullmatch(r'[0-9a-fA-F]{8}', teid):
            causes = [ie for ie in proto if
                      [child.get('show') for child in ie.findall('./field[@name="gtpv2.ie_type"]')] == ['2']
                      and [child.get('show') for child in ie.findall('./field[@name="gtpv2.instance"]')] == ['0']]
            accepted = len(causes) == 1 and [
                node.get('show') for node in causes[0].findall('./field[@name="gtpv2.cause"]')] == ['16']
            seq, teid = seq.lower(), teid.lower()
            origin = [node.get('show') for ie in proto for node in ie.findall('./field[@name="gtpv2.node_type"]')
                      ] if kind == '70' else []
            return kind, seq, teid, accepted, _gtpv2_control_digest(proto, udp, kind, seq, teid), origin
    return None


def gtpv2_control_role(proto, source, header):
    """Bind the applicable top-level control F-TEID to this packet's sender."""
    kind, seq, *_ = header
    if kind not in ('32', '33', '36', '166', '167'):
        return None
    # TS 29.274 V17.9.0 §§7.2.1–2, 7.2.9.1, 7.2.18–19 and 8.22.
    by_instance = defaultdict(list)
    for ie in proto:
        if [node.get('show') for node in ie.findall('./field[@name="gtpv2.ie_type"]')] != ['87']:
            continue
        instances = ie.findall('./field[@name="gtpv2.instance"]')
        if len(instances) != 1:
            return None
        by_instance[instances[0].get('show')].append(ie)
    instance = '1' if kind == '33' and not by_instance['0'] else '0'
    if len(by_instance[instance]) != 1:
        return None
    ie, = by_instance[instance]
    interfaces = ie.findall('./field[@name="gtpv2.f_teid_interface_type"]')
    if len(interfaces) != 1:
        return None
    witness, = interfaces
    role = {('32', '0', '10'): 'MME', ('32', '0', '17'): 'SGSN', ('32', '0', '6'): 'SGW',
            ('36', '0', '10'): 'MME', ('36', '0', '17'): 'SGSN', ('36', '0', '6'): 'SGW',
            ('33', '0', '11'): 'SGW', ('33', '1', '7'): 'PGW', ('166', '0', '10'): 'MME',
            ('166', '0', '17'): 'SGSN', ('167', '0', '11'): 'SGW'}.get((kind, instance, witness.get('show')))
    addresses = [node.get('show', '') for name in ('gtpv2.f_teid_ipv4', 'gtpv2.f_teid_ipv6')
                 for node in ie.findall(f'./field[@name="{name}"]')]
    try:
        matches = sum(ip_address(value) == ip_address(source) for value in addresses)
    except ValueError:
        return None
    teids = ie.findall('./field[@name="gtpv2.f_teid_gre_key"]')
    teid = teids[0].get('value', '') if len(teids) == 1 else ''
    if role and matches == 1 and re.fullmatch(r'[0-9a-fA-F]{8}', teid) and int(teid, 16):
        return role, witness, seq, kind, teid.lower()
    return None


def _selectors(message, direction, carrier):
    local, peer = ('src', 'dst') if direction == 'source' else ('dst', 'src')
    transport = message['transport']
    location = message['packetLocations'][0]
    connection = ''
    if transport == 'TCP' and message['tcp_stream']:
        connection = 'tcp:' + message['tcp_stream']
    elif transport == 'SCTP':
        association = (carrier.get('association') if carrier else
                       message.get('_s1Association') or message.get('_splitRanAssociation')
                       or message.get('_ss7Association') or message.get('_sctpControlAssociation')
                       or message.get('_diameterAssociation'))
        if association:
            connection = 'sctp:' + association['index']
    try:
        address, remote = _address(message[local]), _address(message[peer])
    except ValueError:
        return None
    local_port, peer_port = message[local + '_port'], message[peer + '_port']
    point_codes = message.get('_ss7PointCodes', {})
    point_code = point_codes.get(direction)
    if ((address, local_port) == (remote, peer_port)
            and point_codes.get('source') == point_codes.get('target')):
        return None
    protocol = 'NGAP' if carrier is not None else message['protocol']
    return {'address': address, 'peerAddress': remote, 'port': local_port,
            'peerPort': peer_port, 'transport': transport,
            'protocol': protocol,
            'sectionNumber': location.get('sectionNumber') or '0',
            'interfaceId': location.get('interfaceId') or '0', 'connection': connection,
            **({'sctpPathVlans': message['_sctpPathVlans']}
               if protocol in ('NGAP', 'S1AP', 'X2AP', 'XNAP', 'F1AP', 'E1AP', 'SCTP')
               and message.get('_sctpPathVlans') else {}),
            **({'udpTcpPathVlans': message['_udpTcpPathVlans']} if '_udpTcpPathVlans' in message else {}),
            **({'pointCode': point_code, 'pointCodeDomain': point_codes['domain'],
                'networkAppearance': point_codes.get('networkAppearance', ''),
                'pointCodeVlans': message.get('_ss7Vlans', ())}
               if point_code is not None else {})}


def _endpoint_key(message, side, selectors):
    if selectors is None:
        return (side, message['packetLocations'][0]['frame'])
    key = tuple(selectors.values())
    return (*key, 'unbound GTPv2-C') if side in message.get('_gtpv2UnboundSides', ()) else key


def _scope_gtpv2_sessions(messages, advertised, allocations, witnesses, local_senders):
    """Track bearer procedures and session deletion against observed control tunnels."""
    # TS 29.274 V17.9.0 §§7.2.1–2, 7.2.7–8, 7.2.9.1, 7.2.10.1 and 7.2.11.1–3.
    # §§7.2.21–22 release access bearers on S11 while retaining control tunnels.
    exchanges = defaultdict(lambda: ([], []))
    events, failure_origins = [], {}
    for message in messages:
        header = message.pop('_gtpv2ControlHeader', None)
        if not header or (header[0] not in GTPV2_SCOPED_MESSAGES and header[0] not in ('32', '33')):
            continue
        kind, seq, teid, accepted, digest, origin = header
        source = _selectors(message, 'source', None)
        target = _selectors(message, 'target', None)
        if source and target:
            sender = _endpoint_key(message, 'source', source)
            recipient = _endpoint_key(message, 'target', target)
            request = kind not in GTPV2_CONTROL_RESPONSES
            peers = (sender, recipient) if request else (recipient, sender)
            transaction = (peers, GTPV2_CONTROL_RESPONSES.get(kind, kind), seq)
            event = (message, kind, (recipient, teid), accepted, digest)
            if kind == '70':
                failure_origins[message['id']] = origin
            elif kind not in ('68', '69') or int(seq, 16) & 0x800000:
                exchanges[transaction][0 if request else 1].append(event)
            if kind in GTPV2_BEARER_RESOURCE_TRIGGERS and int(seq, 16) & 0x800000:
                # TS 29.274 V17.9.0 §7.6. A triggered request keeps the command's
                # sequence on this hop while also opening its own request/reply exchange.
                exchanges[((recipient, sender), '68', seq)][1].append(event)
            events.append(event)
        if kind in GTPV2_SCOPED_MESSAGES:
            message['_gtpv2UnboundSides'] = {'source', 'target'}

    partners, repeated_responses = {}, {}
    for requests, responses in exchanges.values():
        if not requests or not responses:
            continue
        ordered = sorted(requests + responses, key=lambda item: item[0]['order'])
        request_kind = requests[0][1]
        runs = [list(run) for _, run in groupby(ordered, key=lambda item: item[1] == request_kind)]
        if (len(runs) % 2 or runs[0][0][1] != request_kind
                or not all(_same_gtpv2_pdu([item[4] for item in run]) for run in runs)):
            continue
        reused = len(runs) > 2
        # A PDU appearing in two runs could be a delayed retransmission.
        digests = {run[0][4] for run in runs}
        if reused and (None in digests or len(digests) != len(runs)):
            continue
        for request_run, response_run in zip(runs[::2], runs[1::2]):
            primary = response_run[0][0]
            partners[primary['id']] = request_run, reused
            for repeated, *_ in response_run[1:]:
                repeated_responses[repeated['id']] = primary
                if allocation := allocations.get(repeated['id']):
                    advertised[allocation].remove(repeated['order'])
    established, retired, notification_targets = {}, {}, {}
    for message, kind, tunnel, accepted, _ in events:
        order = message['order']
        prior, reused = partners.get(message['id'], ((), False))
        if kind == '33' and prior:
            request = prior[0][0]
            if allocations.get(request['id']) == tunnel:
                requester_role = witnesses[request['id']][0][0]
                if requester_role == 'SGW' and (sender := local_senders.get(message['id'])):
                    role, field_id, _, _, teid = sender
                    selectors = _selectors(message, 'source', None)
                    local = (_endpoint_key(message, 'source', selectors), teid)
                    advertised[local].append(order)
                    allocations[message['id']] = local
                    witnesses[message['id']] = (
                        (role, None, 'GTPv2-C control F-TEID and S5/S8 request', request['packetLocations'][0]['frame']),
                        field_id,
                    )
                if accepted and (local := allocations.get(message['id'])):
                    s4_or_s11 = requester_role in ('MME', 'SGSN') and witnesses[message['id']][0][0] == 'SGW'
                    established[frozenset((local, tunnel))] = (order, tunnel, s4_or_s11)
                    if s4_or_s11:
                        origin_type = '0' if requester_role == 'MME' else '1'
                        notification_targets[tunnel] = ('176', order, local, origin_type)
                        notification_targets[local] = ('177', order, tunnel, origin_type)
        if kind not in GTPV2_SCOPED_MESSAGES:
            continue
        if primary := repeated_responses.get(message['id']):
            message['_gtpv2UnboundSides'] = primary['_gtpv2UnboundSides'].copy()
            continue
        last_retired = retired.get(tunnel, [0])
        known_target = any(last_retired < start < order for start in advertised.get(tunnel, ()))
        if kind in ('70', '170', '171', '176', '177'):
            expected_kind, opened, peer, origin_type = notification_targets.get(tunnel, (None, order, None, None))
            target_direction = {'70': '177', '170': '177', '171': '176'}.get(kind, kind)
            known_target = (target_direction == expected_kind
                            and (kind not in ('170', '171') or origin_type == '0')
                            and last_retired < opened < order and retired.get(peer, [0]) < opened)
        if kind in GTPV2_PATH_MESSAGES:
            known_target = False
        if known_target:
            message['_gtpv2UnboundSides'].discard('target')
            # Failure Indication is independent of the notification transaction.
            if kind == '70' and failure_origins[message['id']] in ([], [origin_type]):
                message['_gtpv2UnboundSides'].discard('source')
        if sender := local_senders.get(message['id']):
            role, field_id, _, _, _ = sender
            message['_gtpv2UnboundSides'].discard('source')
            procedure = 'Delete Session' if kind == '36' else 'Create Indirect Data Forwarding Tunnel'
            witnesses[message['id']] = (role, None, f'GTPv2-C {procedure} sender F-TEID'), field_id
        if not prior:
            continue
        request, request_kind, request_tunnel, _, _ = prior[0]
        pair = frozenset((request_tunnel, tunnel))
        opened, session_requester, s4_or_s11 = established.get(pair, (order, None, False))
        if kind in GTPV2_PATH_RESPONSES or request_kind == '68':
            # TS 29.274 V17.9.0 §§7.2.3–4, 7.2.9.2, 7.2.10.2, 7.2.12–13 and 7.2.15–19.
            # Create, Update and Delete Bearer run towards the session requester.
            # Bearer Resource Command (§§7.2.5–6) and indirect forwarding run in the opposite direction.
            if kind in GTPV2_INDIRECT_FORWARDING_RESPONSES:
                correct_direction = s4_or_s11 and tunnel == session_requester
            elif request_kind == '68':
                correct_direction = tunnel == session_requester
            else:
                correct_direction = request_tunnel == session_requester
            on_live_session = (correct_direction and retired.get(request_tunnel, [0]) < opened < request['order']
                               and last_retired < opened)
            # A different forwarding SGW can be contacted with TEID zero (§5.5.2).
            # Both advertised control endpoints identify the exchange without opening a PDN session.
            new_forwarding_peer = (kind == '167' and accepted and not reused and request_tunnel[1] == '00000000'
                                   and sender and all((witness := local_senders.get(item['id']))
                                                      and witness[4] == tunnel[1] for item, *_ in prior))
            if on_live_session or new_forwarding_peer:
                for item, *_ in prior:
                    item['_gtpv2UnboundSides'].clear()
                message['_gtpv2UnboundSides'].clear()
            continue
        missing_target = ('target' in message['_gtpv2UnboundSides']
                          or any('target' in seen[0]['_gtpv2UnboundSides'] for seen in prior))
        missing_pair = (kind in ('37', '171', '177') or reused) and opened >= request['order']
        if missing_target or missing_pair:
            sender = local_senders.get(request['id'])
            if (kind == '37' and accepted and not reused and request_tunnel[1] != '00000000' and sender
                    and all((repeat := local_senders.get(item['id'])) and repeat[0] == sender[0]
                            and repeat[4] == tunnel[1] for item, *_ in prior)):
                # The accepted exchange identifies the peers even if capture started after setup.
                # It does not establish a tunnel or change its tracked lifetime.
                role, field_id, *_ = sender
                peer = {'MME': 'SGW', 'SGSN': 'SGW', 'SGW': 'PGW'}[role]
                for item, *_ in prior:
                    item['_gtpv2UnboundSides'].discard('target')
                message['_gtpv2UnboundSides'].clear()
                witnesses[message['id']] = (
                    (peer, role, 'GTPv2-C accepted Delete Session exchange', request['packetLocations'][0]['frame']),
                    field_id,
                )
            continue
        if kind == '37' and any(
                sender[4] != tunnel[1] for item, *_ in prior if (sender := local_senders.get(item['id']))):
            continue
        for repeated_request, *_ in prior:
            repeated_request['_gtpv2UnboundSides'].discard('source')
        message['_gtpv2UnboundSides'].discard('source')
        if kind == '37' and accepted:
            established.pop(pair)
            retired[request_tunnel] = retired[tunnel] = order


def _same_gtpv2_pdu(digests):
    return len(digests) == 1 or bool(digests and digests[0] and all(digest == digests[0] for digest in digests))


def _ss7_observed_lane(selectors):
    if not selectors or 'pointCode' not in selectors or not selectors['connection'].startswith('sctp:'):
        return None
    _, network = selectors['pointCodeDomain']
    if network not in ('0', '1', '2', '3'):
        return None
    if any(len(tag) != 1 or not re.fullmatch(r'[0-9]{1,4}', tag[0]) or int(tag[0]) > 4095
           for tag in selectors['pointCodeVlans']):
        return None
    # Upper-layer protocols share this signaling point only on the same
    # observed SCTP path and within the same point-code domain.
    return ('ss7-signaling-point', *(value for field, value in selectors.items() if field != 'protocol'))


def _specific_roles(roles):
    roles = set(roles)
    for generic, family in (
        ('NG-RAN', {'gNB', 'ng-eNB'}),
        ('SGW', {'SGW-C'}),
        ('PGW', {'PGW-C'}),
        ('PFCP CP function', {'SMF', 'SGW-C', 'PGW-C'}),
        ('PFCP UP function', {'UPF', 'SGW-U', 'PGW-U'}),
    ):
        if roles.intersection(family):
            roles.discard(generic)
    return roles


def _radio_participants(message, radio, context_ids):
    scope = radio.get('scope')
    reason = radio.get('unresolved')
    identity_conflict = radio.get('identityConflict')
    if scope and len(context_ids[scope]) > 1:
        identity_conflict = 'Conflicting UEIds in the NR radio context'
    direction = radio.get('direction')
    if not reason:
        message['direction'] = direction
    roles = ('UE', 'gNB') if direction == 'uplink' else ('gNB', 'UE')
    for side, role in zip(('source', 'target'), roles):
        key = ('nr-radio-observation', message['id'], side)
        if reason:
            yield side, key, (key, None, {'status': 'unresolved', 'reason': reason})
        else:
            proof = {'status': 'observed', 'role': role,
                     'evidence': {'basis': 'NR radio direction (' + radio['directionField'] + ')',
                                  'messageId': message['id'], 'frame': message['packetLocations'][0]['frame']}}
            if identity_conflict:
                proof['reason'] = identity_conflict
            yield side, key, (key if identity_conflict else (*scope, role), role, proof)


def _observed_host_alias(rules, port):
    specific = [rule for rule in rules if rule.get('port') == port]
    candidates = specific or [rule for rule in rules if 'port' not in rule]
    return candidates[0] if len(candidates) == 1 else None


DIAMETER_PEER_PURPOSES = {
    ('0', '257'): 'Capability',
    ('0', '280'): 'Watchdog',
    ('16777251', '316'): 'UpdateLocation',
    ('16777251', '317'): 'CancelLocation',
    ('16777251', '318'): 'Authentication',
    ('16777216', '300'): 'UserAuthorization',
    ('16777216', '301'): 'ServerAssignment',
    ('16777216', '302'): 'LocationQuery',
    ('16777216', '303'): 'MultimediaAuthentication',
}
DIAMETER_IDENTITY_EVIDENCE = {
    'Capability': 'Diameter Capabilities Exchange Origin-Host',
    'Watchdog': 'Diameter Device Watchdog Origin-Host',
}
DIAMETER_ROLE_EVIDENCE = {
    'UpdateLocation': (None, 'HSS', 'Diameter Update Location exchange'),
    'CancelLocation': ('HSS', None, 'Diameter Cancel Location exchange'),
    'Authentication': ('MME', 'HSS', 'Diameter S6a E-UTRAN Authentication Information'),
    'ServerAssignment': ('S-CSCF', 'HSS', 'Diameter Cx Server Assignment'),
    'LocationQuery': ('I-CSCF', 'HSS', 'Diameter Cx Location Query'),
    'UserAuthorization': ('I-CSCF', 'HSS', 'Diameter Cx User Authorization'),
    'MultimediaAuthentication': ('S-CSCF', 'HSS', 'Diameter Cx Multimedia Authentication'),
}


def _diameter_location_evidence(proto, avps, code, request):
    session = [node.get('show') for avp in avps for node in avp.findall('field[@name="diameter.Session-Id"]')]
    destination = [node.get('show', '').rstrip('.').lower() for avp in avps
                   for node in avp.findall('field[@name="diameter.Destination-Host"]')]
    if len(session) != 1 or not session[0] or len(destination) > 1 or (destination and not destination[0]):
        return None

    def avp_number(name, avp_code):
        matching = [(avp, node) for avp in avps for node in avp.findall(f'field[@name="diameter.{name}"]')]
        if len(matching) != 1:
            return None, None
        (avp, node), = matching
        value = node.get('show', '')
        if ([field.get('show') for field in avp.findall('field[@name="diameter.avp.code"]')] != [avp_code]
                or [field.get('show') for field in avp.findall('field[@name="diameter.avp.vendorId"]')] != ['10415']
                or not re.fullmatch(r'[0-9]{1,10}', value) or int(value) > 0xffffffff):
            return None, None
        return int(value), node

    role, evidence = None, None
    if request and code == '316':
        # TS 29.272 V17.8.0 §§7.2.3–4 and table 7.3.7/1.
        flags, evidence = avp_number('ULR-Flags', '1405')
        if flags is None:
            return None
        role = 'MME' if flags & 2 else 'SGSN'
    elif request:
        # TS 29.272 V17.8.0 §§7.2.7–8, 7.3.24 and 7.3.152.
        cancellation, evidence = avp_number('Cancellation-Type', '1420')
        if cancellation not in (0, 1, 2, 4):
            return None
        role = {0: 'MME', 1: 'SGSN'}.get(cancellation)
        if fields(proto, 'diameter.CLR-Flags'):
            flags, flag_field = avp_number('CLR-Flags', '1638')
            if flags is None:
                return None
            indicated_role = 'MME' if flags & 1 else 'SGSN'
            role = indicated_role if role is None or role == indicated_role else None
            evidence = flag_field if role else evidence
    return (session[0], next(iter(destination), None), role), evidence


def diameter_peer_message(proto, node_ids):
    def unique(name):
        found = fields(proto, 'diameter.' + name)
        return found[0].get('show', '') if len(found) == 1 else ''

    purpose = DIAMETER_PEER_PURPOSES.get(
        (unique('applicationId'), unique('cmd.code')))
    if purpose is None or unique('version') != '0x01':
        return None
    request = unique('flags.request')
    if request not in ('True', 'False'):
        return None
    avps = proto.findall('field[@name="diameter.avp"]')
    if request == 'False':
        standard_result = fields(proto, 'diameter.Result-Code')
        experimental_result = fields(proto, 'diameter.Experimental-Result-Code')
        if purpose == 'UserAuthorization' and experimental_result:
            # TS 29.229 V17.3.0 §§6.1.2 and 6.2.1.1–2.
            groups = [group for avp in avps for group in avp.findall('field[@name="diameter.Experimental-Result"]')]
            if (standard_result or len(groups) != 1 or len(experimental_result) != 1
                    or fields(groups[0], 'diameter.Experimental-Result-Code') != experimental_result
                    or [node.get('show') for node in fields(groups[0], 'diameter.Vendor-Id')] != ['10415']
                    or experimental_result[0].get('show') not in ('2001', '2002')):
                return None
        elif unique('Result-Code') != '2001' or (purpose == 'UserAuthorization'
                and fields(proto, 'diameter.Experimental-Result')):
            return None
    hop, end = unique('hopbyhopid'), unique('endtoendid')
    if not all(re.fullmatch(r'0x[0-9a-f]{8}', value, re.IGNORECASE) for value in (hop, end)):
        return None
    identity = []
    for name in ('Origin-Host', 'Origin-Realm'):
        matching = [node for avp in proto.findall('field[@name="diameter.avp"]')
                    for node in avp.findall(f'field[@name="diameter.{name}"]')]
        if len(matching) != 1:
            return None
        value = matching[0].get('show', '')
        if not 1 <= len(value) <= 253 or not all(
            re.fullmatch(r'[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?', label)
            for label in value.rstrip('.').split('.')
        ):
            return None
        identity.append((value.rstrip('.').lower(), node_ids[matching[0]]))
    field_id = identity[0][1]
    if purpose == 'Watchdog' and (
        unique('flags.proxyable') != 'False' or unique('flags.error') != 'False'
        or any(fields(proto, 'diameter.' + name) for name in (
            'Proxy-Info', 'Route-Record', 'Experimental-Result', 'Experimental-Result-Code',
        ))
    ):
        return None
    if purpose in DIAMETER_ROLE_EVIDENCE:
        if unique('flags.error') != 'False' or any(
            fields(proto, 'diameter.' + key) for key in ('Proxy-Info', 'Route-Record')
        ):
            return None
    location = None
    if purpose in ('UpdateLocation', 'CancelLocation'):
        if fields(proto, 'diameter.Experimental-Result-Code'):
            return None
        match = _diameter_location_evidence(proto, avps, unique('cmd.code'), request == 'True')
        if match is None:
            return None
        location, evidence = match
        if evidence is not None:
            field_id = node_ids[evidence]
    elif purpose == 'Authentication':
        if any(fields(proto, 'diameter.' + name) for name in (
            'Experimental-Result-Code', 'Requested-UTRAN-GERAN-Authentication-Info',
            'UTRAN-Vector', 'GERAN-Vector',
        )):
            return None
        if request == 'True':
            matching = [node for avp in proto.findall('field[@name="diameter.avp"]')
                        for node in avp.findall('field[@name="diameter.Requested-EUTRAN-Authentication-Info"]')]
            if len(matching) != 1:
                return None
        else:
            matching = fields(proto, 'diameter.E-UTRAN-Vector')
            if not matching:
                return None
        field_id = node_ids[matching[0]]
    elif purpose == 'UserAuthorization':
        # TS 29.228 V19.2.0 §6.1.1 and TS 29.229 V17.3.0 §§6.1.1–2.
        names = ('Public-Identity', 'Visited-Network-Identifier') if request == 'True' else (
            'Server-Name', 'Server-Capabilities')
        matching = [node for avp in avps for name in names
                    for node in avp.findall(f'field[@name="diameter.{name}"]')]
        if (not matching or (request == 'True' and len(matching) != 2)
                or len({node.get('name') for node in matching}) != len(matching)):
            return None
        field_id = node_ids[matching[0]]
    elif purpose == 'MultimediaAuthentication':
        # TS 29.228 clause 6.3. Require the IMS authentication data at
        # the upper AVP level on both sides of the successful exchange.
        if fields(proto, 'diameter.Experimental-Result-Code'):
            return None
        matching = [avp for avp in proto.findall('field[@name="diameter.avp"]')
                    if [node.get('show') for node in avp.findall('field[@name="diameter.avp.code"]')] == ['612']
                    and [node.get('show') for node in avp.findall('field[@name="diameter.avp.vendorId"]')] == ['10415']]
        if not matching or (request == 'True' and not unique('Server-Name')):
            return None
        field_id = node_ids[matching[0]]
    elif purpose in ('ServerAssignment', 'LocationQuery'):
        # TS 29.228 clauses 6.1.2 and 6.1.4. Successful location responses
        # carry the assigned server or selection capabilities.
        if fields(proto, 'diameter.Experimental-Result-Code'):
            return None
        if purpose == 'ServerAssignment':
            key = 'Server-Assignment-Type' if request == 'True' else 'Result-Code'
        elif request == 'True':
            key = 'Public-Identity'
        else:
            key = 'Server-Name' if unique('Server-Name') else 'Server-Capabilities'
        matching = [node for avp in proto.findall('field[@name="diameter.avp"]')
                    for node in avp.findall(f'field[@name="diameter.{key}"]')]
        if len(matching) != 1:
            return None
        field_id = node_ids[matching[0]]
    return purpose, (request == 'True', hop, end, identity[0][0], identity[1][0], field_id, location)


def _diameter_peer_evidence(messages, purpose, peers=None, *, exchange_roles=None):
    exchanges = defaultdict(lambda: ([], []))
    for message in messages:
        capability = message.pop('_diameter' + purpose, None)
        if capability is None:
            continue
        request, hop, end, host, realm, field_id, location = capability
        sides = tuple(_selectors(message, side, None) for side in ('source', 'target'))
        if all(sides):
            source, target = (_endpoint_key(message, side, selectors)
                              for side, selectors in zip(('source', 'target'), sides))
            peer_pair = (source, target) if request else (target, source)
            frame = message['packetLocations'][0]['frame']
            exchanges[peer_pair, hop, end][not request].append(
                (source, host, realm, field_id, frame, message['id'], location))
    claims = defaultdict(dict)
    for requests, answers in exchanges.values():
        if len(requests) != 1 or len(answers) != 1 or requests[0][4] >= answers[0][4]:
            continue
        pair = (requests[0], answers[0])
        if purpose == 'Watchdog' and pair[0][1:3] == pair[1][1:3]:
            continue
        if peers is not None:
            identities = {item[1:3] for item in pair}
            if len(identities) != 2 or any(set(peers.get(key, {})) != {(host, realm)}
                                           for key, host, realm, *_ in pair):
                continue
        roles = DIAMETER_ROLE_EVIDENCE[purpose][:2] if peers is not None else ()
        if purpose in ('UpdateLocation', 'CancelLocation'):
            request_session, destination, serving_role = pair[0][6]
            if request_session != pair[1][6][0] or (destination and destination != pair[1][1]):
                continue
            roles = (serving_role, 'HSS') if purpose == 'UpdateLocation' else ('HSS', serving_role)
        for index, item in enumerate(pair):
            key, host, realm, field_id, frame, message_id, _ = item
            label = (host, realm) if peers is None else roles[index]
            if label is None:
                continue
            witness = {
                'basis': (DIAMETER_IDENTITY_EVIDENCE[purpose] if peers is None
                          else DIAMETER_ROLE_EVIDENCE[purpose][2]),
                'fieldId': field_id, 'frame': frame, 'peerFrame': pair[1 - index][4], 'messageId': message_id,
            }
            claims[key].setdefault(label, witness)
            if exchange_roles is not None:
                exchange_roles[message_id, key] = (label, witness)
                exchange_roles[pair[1 - index][5], key] = (label, witness)
    return claims


def _ambiguous_m3ua_network_observations(messages):
    networks = defaultdict(set)
    observations = {}
    for message in messages:
        codes = message.get('_ss7PointCodes', {})
        association = message.get('_ss7Association')
        if not association or codes.get('domain', ('', None))[0] != 'm3ua' or codes['domain'][1] is None:
            continue
        scope = association['scope'], message.get('_ss7Vlans', ())
        appearance = codes.get('networkAppearance')
        if appearance:
            networks[scope].add(appearance)
        elif 'networkAppearance' not in codes:
            observations[message['id']] = scope
    # A capture can show multiple network contexts without identifying the
    # peer's configured default for a message that omits Network Appearance.
    return {identity for identity, scope in observations.items() if len(networks[scope]) > 1}


def _radio_relay_bindings(bindings, relay_epochs):
    copies = defaultdict(lambda: {'RRC': [], 'NGAP': []})
    for message, keys, _ in bindings:
        if not (relay := message.pop('_nasRelay', None)):
            continue
        direction, digest, field_id, domain = relay
        try:
            timestamp = float(message['timestamp'])
        except (ValueError, TypeError):
            continue
        if not isfinite(timestamp):
            continue
        protocol = message['protocol']
        ran_side = 'target' if (protocol, direction) in (('RRC', 'uplink'), ('NGAP', 'downlink')) else 'source'
        copies[domain, direction, digest][protocol].append((timestamp, keys[ran_side], message, field_id))

    peers = defaultdict(set)
    contexts = defaultdict(dict)
    ambiguous = []
    for (_, direction, _), bucket in copies.items():
        radio_copies, core_copies = bucket['RRC'], bucket['NGAP']
        if not radio_copies or not core_copies:
            continue
        if len(radio_copies) != 1 or len(core_copies) != 1:
            ambiguous.append((direction, radio_copies, core_copies))
            continue
        (radio_time, radio_key, radio, _), = radio_copies
        (core_time, core_key, core, field_id), = core_copies
        uplink = direction == 'uplink'
        delay = core_time - radio_time if uplink else radio_time - core_time
        if not 0 <= delay <= 1 or radio['order'][0] == core['order'][0]:
            continue
        if (radio['order'][0] < core['order'][0]) != uplink:
            continue
        peers[radio_key].add(core_key)
        ngap = core['ngap']
        if 'ranUeId' in ngap and 'amfUeId' in ngap:
            context = (radio_key, core_key, ngap['ranUeId'], ngap['amfUeId'], relay_epochs.get(core['id'], 0))
            contexts[context].setdefault(direction, {
                'messageId': core['id'], 'fieldId': field_id, 'frame': core['order'][0],
                'peerFrame': radio['order'][0],
            })

    result, conflicts = {}, set()
    for (radio_key, core_key, _, _, _), witnesses in contexts.items():
        if witnesses.keys() != RLS_ROLES.keys():
            continue
        if len(peers[radio_key]) > 1:
            conflicts.add(radio_key)
            continue
        result.setdefault(radio_key, (core_key, {
            'basis': 'Bidirectional RRC and NGAP NAS relay',
            **witnesses['uplink'], 'downlink': witnesses['downlink'],
        }))

    # Repeated NAS cannot prove a relay. A plausible copy on another association
    # still defeats a prior unique binding for this radio endpoint.
    for direction, radio_copies, core_copies in ambiguous:
        core_copies.sort(key=lambda copy: copy[0])
        timestamps = [copy[0] for copy in core_copies]
        uplink = direction == 'uplink'
        for radio_time, radio_key, radio, _ in radio_copies:
            if radio_key not in result:
                continue
            core_key, _ = result[radio_key]
            first_time, last_time = (radio_time, radio_time + 1) if uplink else (radio_time - 1, radio_time)
            first = bisect_left(timestamps, first_time)
            last = bisect_right(timestamps, last_time)
            radio_frame = radio['order'][0]
            for index in range(first, last):
                _, candidate, core, _ = core_copies[index]
                core_frame = core['order'][0]
                if candidate != core_key and radio_frame != core_frame and (radio_frame < core_frame) == uplink:
                    conflicts.add(radio_key)
                    result.pop(radio_key)
                    break
    return result, conflicts


def _ran_setup_evidence(messages):
    setup, claims, roles = {}, defaultdict(dict), {}
    for message in messages:
        observation = message.pop('_ranSetup', None)
        if observation is None:
            continue
        field_id, identity = observation
        basis = 'X2AP X2 Setup' if message['protocol'] == 'X2AP' else 'XnAP Xn Setup'
        evidence = {'basis': basis, 'messageId': message['id'],
                    'frame': message['frames'][0], 'fieldId': field_id}
        endpoints = [_selectors(message, side, None) for side in ('source', 'target')]
        keys = tuple(_endpoint_key(message, side, selectors)
                     for side, selectors in zip(('source', 'target'), endpoints))
        scoped = all(selectors and selectors['connection'] for selectors in endpoints)
        if scoped:
            for key in keys:
                roles.setdefault(key, evidence)
        witness = None
        if identity:
            value, role, label, field_id = identity
            witness = {**evidence, 'fieldId': field_id, 'value': value, 'kind': label, 'role': role}
            if scoped:
                claims[keys[0]].setdefault(value, witness)
        setup[message['id']] = evidence, scoped, witness
    return setup, claims, roles


def resolve_participants(messages, access_witnesses, node_config, *, pfcp_witnesses=None):
    relay_epochs = {}
    n3_bindings = ngap_n3_bindings(messages, relay_epochs=relay_epochs)
    ambiguous_m3ua_networks = _ambiguous_m3ua_network_observations(messages)
    _link_xn_handover_releases(messages)
    ran_setup, ran_claims, ran_roles = _ran_setup_evidence(messages)
    by_id = {message['id']: message for message in messages}
    rls_sockets = {message['id']: message.pop('_rlsSockets') for message in messages if '_rlsSockets' in message}
    diameter_peers = defaultdict(dict)
    for purpose in DIAMETER_IDENTITY_EVIDENCE:
        for key, identities in _diameter_peer_evidence(messages, purpose).items():
            for identity, witness in identities.items():
                diameter_peers[key].setdefault(identity, witness)
    declarations = defaultdict(list)
    for rule in (node_config or {}).get('declarations', ()):
        declarations[rule['address']].append(rule)
    hosts = node_config if node_config and node_config['kind'] == 'hosts' else None
    radio_context_ids = defaultdict(set)
    for message in messages:
        radio = message.get('nrRadio')
        if radio and radio.get('scope') and radio.get('ueId') is not None:
            radio_context_ids[radio['scope']].add(radio['ueId'])
    votes = defaultdict(dict)
    diameter_exchange_roles = {}
    for purpose in DIAMETER_ROLE_EVIDENCE:
        for key, roles in _diameter_peer_evidence(
                messages, purpose, diameter_peers, exchange_roles=diameter_exchange_roles).items():
            for role, witness in roles.items():
                votes[key].setdefault(role, witness)
    gtp_advertised = defaultdict(list)
    gtp_allocations = {}
    gtp_witnesses = {}
    gtp_local_senders = {}
    for message in messages:
        if not (gtp := message.pop('_gtpv2ControlRole', None)):
            continue
        role, field_id, _, kind, teid = gtp
        if role == 'PGW' or kind in ('36', '166', '167'):
            gtp_local_senders[message['id']] = gtp
            continue
        source = _selectors(message, 'source', None)
        if not source:
            continue
        roles = (role, None, 'GTPv2-C control F-TEID')
        tunnel = (_endpoint_key(message, 'source', source), teid)
        gtp_advertised[tunnel].append(message['order'])
        gtp_allocations[message['id']] = tunnel
        gtp_witnesses[message['id']] = roles, field_id
    _scope_gtpv2_sessions(messages, gtp_advertised, gtp_allocations, gtp_witnesses, gtp_local_senders)
    for message in messages:
        ngap = message.get('ngap')
        has_association = ((ngap and ngap.get('association')) or message.get('_s1Association')
                           or message.get('_splitRanAssociation'))
        roles = access_witnesses.get(message['id']) if has_association else None
        roles = roles or (pfcp_witnesses or {}).get(message['id'])
        gtp_field = None
        if gtp := gtp_witnesses.get(message['id']):
            roles, gtp_field = gtp
        rls_direction = message.get('rlsRadio', {}).get('direction')
        if rls_direction in RLS_ROLES:
            roles = (*RLS_ROLES[rls_direction], 'UERANSIM RLS channel and UDP endpoints')
        if roles is None:
            continue
        for side, role in zip(('source', 'target'), roles[:2]):
            if role is None:
                continue
            selectors = _selectors(message, side, ngap)
            if selectors:
                votes[_endpoint_key(message, side, selectors)].setdefault(role, {
                    'basis': roles[2], 'messageId': message['id'],
                    'frame': message['packetLocations'][0]['frame'],
                    **({'peerFrame': roles[3]} if len(roles) > 3 else {}),
                    **({'fieldId': gtp_field} if gtp_field else {}),
                })

    cache = {}
    observed_sockets = {}
    access_socket_lanes = defaultdict(set)
    control_socket_paths = {}
    bindings = []
    instance_roles = defaultdict(set)
    logical_bindings = {}
    for message in messages:
        carrier = message.get('ngap') if message['protocol'] == 'NGAP' else None
        carrier_id = message['decoderOccurrence'].get('carrierId')
        if logical := message.pop('_logicalRoles', None):
            roles, field_id, *role_scope = logical
            reason = message.pop('_logicalRoleReason', 'Transport endpoints unavailable')
            keys = {}
            for side, role in zip(('source', 'target'), roles[:2]):
                key = ('split-ran-logical-observation', message['id'], side)
                lane = (*role_scope[0], role) if role_scope else key
                keys[side] = key
                cache[key] = (lane, role, {'status': 'observed', 'role': role,
                    'reason': reason, 'evidence': {
                        'basis': roles[2], 'messageId': message['id'], 'fieldId': field_id,
                        'frame': message['packetLocations'][0]['frame'],
                    }})
            logical_bindings[message['id']] = keys
            bindings.append((message, keys, None))
            continue
        if message.pop('_nasBoundToCarrier', False) and carrier_id in logical_bindings:
            bindings.append((message, logical_bindings[carrier_id], None))
            continue
        if observed := message.pop('analysisParticipants', None):
            namespace, sides = observed
            location = message['packetLocations'][0]
            scope = (location.get('sectionNumber', ''), location['interfaceId'], namespace)
            keys = {}
            for side, endpoint in zip(('source', 'target'), sides):
                key = ('analysis-observation', message['id'], side)
                keys[side] = key
                if endpoint is None:
                    cache[key] = (key, None, {'status': 'unresolved', 'reason': 'No observed address'})
                    continue
                identity, label, witness, field_id = endpoint
                lane = (*scope, identity)
                proof = {'status': 'observed', 'evidence': {
                    'basis': witness, 'messageId': message['id'], 'frame': location['frame'], 'fieldId': field_id,
                }}
                if hosts and namespace == 'Bluetooth':
                    peer = identity not in ('host', 'controller')
                    rules = declarations.get(identity) if peer else None
                    rules = rules or declarations.get('bluetooth:' + ('remote' if peer else identity), ())
                    if len(rules) == 1:
                        alias, = rules
                        label = alias['label']
                        proof['declaration'] = {'filename': hosts['filename'], 'sha256': hosts['sha256'],
                                                'id': alias['id']}
                if hosts and witness in ('ip.src', 'ip.dst', 'ipv6.src', 'ipv6.dst', 'eth.src', 'eth.dst'):
                    is_ethernet = witness.startswith('eth.')
                    port = None if is_ethernet else message['src_port' if side == 'source' else 'dst_port']
                    alias = _observed_host_alias(declarations.get(identity, ()), port)
                    if alias:
                        multicast = _group_mac(identity) if is_ethernet else ip_address(identity).is_multicast
                        broadcast = is_ethernet and identity == 'ff:ff:ff:ff:ff:ff'
                        prefix = 'Broadcast ' if broadcast else 'Multicast ' if multicast else ''
                        label = prefix + alias['label']
                        if 'port' in alias:
                            lane = (*lane, message['transport'], port)
                        proof['declaration'] = {'filename': hosts['filename'], 'sha256': hosts['sha256'],
                                                'id': alias['id']}
                cache[key] = (lane, label, proof)
            bindings.append((message, keys, None))
            continue
        radio = message.get('nrRadio')
        radio_carrier = message
        if message['protocol'] == 'NAS-5GS' and carrier_id in by_id:
            radio_carrier = by_id[carrier_id]
            carrier = radio_carrier.get('ngap')
            radio = radio_carrier.get('nrRadio')
        keys = {}
        if radio:
            for side, key, binding in _radio_participants(message, radio, radio_context_ids):
                keys[side] = key
                cache[key] = binding
            bindings.append((message, keys, None))
            continue
        s1_carrier = by_id.get(carrier_id) if message['protocol'] == 'NAS-EPS' else None
        if s1_carrier and not s1_carrier.get('_s1Association'):
            s1_carrier = None
        rls = radio_carrier.get('rlsRadio')
        radio_witness = None
        if rls and 'direction' in rls:
            message['direction'] = rls['direction']
            radio_witness = {'basis': 'UERANSIM RLS ' + rls['direction'] + ' channel and UDP endpoints',
                             'messageId': radio_carrier['id'], 'frame': radio_carrier['packetLocations'][0]['frame']}
        endpoint_message = radio_carrier if rls or carrier is not None else s1_carrier or message
        for side in ('source', 'target'):
            if rls and 'unresolved' in rls:
                key = ('rls-observation', message['id'], side)
                keys[side] = key
                cache[key] = (key, None, {'status': 'unresolved', 'reason': rls['unresolved']})
                continue
            point_codes = message.get('_ss7PointCodes', {})
            partial_point_codes = point_codes and len(point_codes['fields']) == 1
            unresolved_network = point_codes and (point_codes['domain'][1] is None
                                                  or point_codes.get('networkAppearance', '') is None
                                                  or message['id'] in ambiguous_m3ua_networks)
            if partial_point_codes or unresolved_network:
                key = ('unresolved SS7 observation', message['id'], side)
                keys[side] = key
                if side not in point_codes:
                    cache[key] = (key, None, {'status': 'unresolved', 'reason': 'No verified SS7 point code'})
                    continue
                basis, field_id = point_codes['fields'][side]
                cache[key] = (key, f'Point code {point_codes[side]}', {
                    'status': 'observed',
                    'evidence': {'basis': basis, 'fieldId': field_id, 'messageId': message['id'],
                                 'frame': message['packetLocations'][0]['frame']},
                })
                if unresolved_network:
                    cache[key][2]['reason'] = ('Unresolved M3UA network' if point_codes['domain'][0] == 'm3ua'
                                               else 'Unresolved SS7 network')
                continue
            selectors = _selectors(endpoint_message, side, carrier)
            key = _endpoint_key(message, side, selectors)
            keys[side] = key
            if key not in cache:
                observed_lane = (_ss7_observed_lane(selectors) if node_config is None or hosts else None) or key
                socket_field = message.get('_peerSocketFields', {}).get(side) if selectors else None
                sctp_control = message.get('_sctpControlAssociation')
                if sctp_control and socket_field and (node_config is None or hosts):
                    # A multihomed peer can change destination during this
                    # association. Keep each observed local socket distinct.
                    observed_lane = ('sctp-control', sctp_control['scope'], selectors['address'],
                                     selectors['port'], selectors['peerPort'], selectors.get('sctpPathVlans', ()))
                socket_basis = ('TCP socket in observed Diameter packet' if message['protocol'] == 'DIAMETER'
                                and message['transport'] == 'TCP'
                                else 'SCTP socket in observed association' if selectors and selectors['connection']
                                else 'SCTP socket in observed packet')
                socket_evidence = {'basis': socket_basis, 'messageId': message['id'],
                                   'frame': message['packetLocations'][0]['frame'], 'fieldId': socket_field} if socket_field else None
                if socket_evidence:
                    address = selectors['address']
                    host = f'[{address}]' if ':' in address else address
                    observed_sockets[key] = (key, f'{host}:{selectors["port"]}',
                                             {'status': 'observed', 'evidence': socket_evidence})
                wire = votes.get(key, {})
                roles = _specific_roles(wire)
                role = next(iter(roles)) if len(roles) == 1 else None
                evidence = wire.get(role)
                matching_rules = [rule for rule in declarations.get(selectors['address'], ()) if all(
                    selectors.get(field) == value for field, value in rule.items() if field in SCOPE_KEYS)
                ] if selectors else []
                if node_config and node_config['kind'] == 'hosts':
                    matching_rules = [rule for rule in matching_rules if 'port' in rule] or matching_rules
                matches = {(rule['id'], rule['label'], rule['role']) for rule in matching_rules}
                declared = next(iter(matches)) if len(matches) == 1 else None
                declared_role = declared[2] if declared else None
                combined_roles = _specific_roles(roles | ({declared_role} if declared_role else set()))
                diameter_claims = diameter_peers.get(key, {})
                diameter_identity = next(iter(diameter_claims.items())) if len(diameter_claims) == 1 else None
                conflict = len(matches) > 1 or len(combined_roles) > 1 or len(diameter_claims) > 1
                if conflict and diameter_identity:
                    (host, _realm), witness = diameter_identity
                    lane, label, _ = observed_sockets.get(key, (key, host, None))
                    proof = {'status': 'observed', 'evidence': witness, 'reason': 'Conflicting node evidence'}
                    if role:
                        proof.update(role=role, roleEvidence=evidence)
                    cache[key] = (lane, label, proof)
                elif conflict:
                    lane, label, proof = observed_sockets.get(key, (key, None, {'status': 'unresolved'}))
                    if message['protocol'] == 'PFCP' and evidence:
                        # A disputed instance does not invalidate the observed PFCP function.
                        label = role
                        proof = {'status': 'observed', 'role': role, 'evidence': evidence}
                    cache[key] = (lane, label, {**proof, 'reason': 'Conflicting node evidence'})
                elif declared:
                    identity, name, _ = declared
                    # A hosts name is an endpoint alias. Only topology IDs can join sockets.
                    scoped = any({'transport', 'port'} <= rule.keys() or 'connection' in rule
                                 or 'pointCode' in rule for rule in matching_rules)
                    lane = ('node', identity) if node_config['kind'] == 'topology' and scoped else observed_lane
                    if (node_config['kind'] == 'hosts' and 'port' in matching_rules[0]
                            and 'pointCode' not in selectors and not socket_evidence):
                        # The declaration names this local socket. Other addresses,
                        # ports, transports and capture interfaces stay distinct.
                        lane = ('hosts-port', identity, selectors['sectionNumber'], selectors['interfaceId'],
                                selectors['transport'], selectors['protocol'])
                    resolved_role = next(iter(combined_roles), None)
                    if lane != key and resolved_role:
                        instance_roles[lane].add(resolved_role)
                    observed = evidence and role == resolved_role or socket_evidence and resolved_role is None
                    cache[key] = (lane, name, {'status': 'observed' if observed else 'declared',
                        'role': resolved_role, 'evidence': evidence or socket_evidence,
                        'declaration': {'filename': node_config['filename'], 'sha256': node_config['sha256'],
                                        'id': identity}})
                elif diameter_identity:
                    (host, _realm), witness = diameter_identity
                    cache[key] = (key, host, {'status': 'observed', 'evidence': witness,
                                              **({'role': role, 'roleEvidence': evidence} if role else {})})
                elif evidence:
                    cache[key] = (key, role, {'status': 'observed', 'role': role, 'evidence': evidence})
                elif socket_evidence:
                    _, label, proof = observed_sockets[key]
                    cache[key] = (observed_lane, label, proof)
                else:
                    point_code = selectors.get('pointCode') if selectors else None
                    label = f'Point code {point_code}' if point_code is not None else None
                    cache[key] = (observed_lane, label, {'status': 'unresolved', 'reason': 'No scoped node evidence'})
            if (node_config is None and key in observed_sockets and selectors['connection']
                    and '_sctpPathVlans' in message):
                path = tuple(value for name, value in selectors.items() if name != 'protocol')
                if message['protocol'] in ('X2AP', 'XNAP'):
                    access_socket_lanes[path].add(cache[key][0])
                elif message['protocol'] == 'SCTP':
                    control_socket_paths[message['id'], side] = path
        bindings.append((message, keys, radio_witness))

    conflicts = {lane for lane, roles in instance_roles.items() if len(_specific_roles(roles)) > 1}
    for message, keys, _ in bindings:
        source, target = keys['source'], keys['target']
        lane = cache[source][0]
        if lane == cache[target][0]:
            codes = message.get('_ss7PointCodes', {})
            distinct_point_codes = 'source' in codes and 'target' in codes and codes['source'] != codes['target']
            if distinct_point_codes or (source in observed_sockets and target in observed_sockets):
                conflicts.add(lane)
    radio_relays = {}
    radio_core_evidence = {}
    relay_candidates, relay_conflicts = _radio_relay_bindings(bindings, relay_epochs)
    for radio, (core, evidence) in relay_candidates.items():
        radio_lane, _, radio_proof = cache[radio]
        core_lane, _, core_proof = cache[core]
        if (radio_lane not in conflicts and core_lane not in conflicts
                and not radio_proof.get('reason') and not core_proof.get('reason')
                and radio_proof.get('role') == 'gNB' and core_proof.get('role') in ('gNB', 'NG-RAN')
                and (not radio_proof.get('declaration') or radio_lane == core_lane)):
            radio_relays[radio] = (core, evidence)
            radio_core_evidence.setdefault(core, evidence)
    radio_core_lanes = {cache[core][0] for core, _ in radio_relays.values()}
    amf_claims = defaultdict(dict)
    for message, keys, _ in bindings:
        if not (claim := message.pop('_ngapAmfIdentity', None)):
            continue
        identity, field_id, domain = claim
        key = keys['source']
        selector = _selectors(message, 'source', message['ngap'])
        if not selector or not selector['connection']:
            continue
        scope = (domain, selector['address'], selector['port'])
        amf_claims[scope].setdefault((key, identity, selector['connection']), {
            'basis': 'NG Setup Response served GUAMI', 'messageId': message['id'],
            'frame': message['order'][0], 'fieldId': field_id,
        })
    amf_bindings = {}
    for scope, claims in amf_claims.items():
        identities = {identity for _, identity, _ in claims}
        if len(claims) < 2 or len(identities) != 1:
            continue
        observed = []
        for (key, _, connection), evidence in claims.items():
            lane, _, proof = cache[key]
            if (proof.get('role') == 'AMF' and not proof.get('reason')
                    and not proof.get('declaration') and lane not in conflicts):
                observed.append((key, connection, evidence))
        per_connection = {}
        for _, connection, evidence in observed:
            per_connection.setdefault(connection, evidence)
        if len(per_connection) < 2:
            continue
        identity, = identities
        group = ('confirmed NGAP AMF', scope, identity)
        first, second = list(per_connection.items())[:2]
        for key, connection, evidence in observed:
            peer = second if connection == first[0] else first
            amf_bindings[key] = (group, {**evidence, 'peerFrame': peer[1]['frame']})
    ngap_keys = {message['id']: keys for message, keys, _ in bindings if message['protocol'] == 'NGAP'} if n3_bindings else {}
    endpoint_labels, used_labels = {}, set()
    unknown = 0
    for message, keys, radio_witness in bindings:
        projected = {}
        procedure_roles = message.pop('_ranPeerProcedureRoles', {})
        point_codes = message.pop('_ss7PointCodes', {})
        carrier_sockets = message.pop('_ss7CarrierSockets', {})
        message_sockets = message.pop('_pfcpIdentitySockets', {})
        message_sockets.update(message.pop('_http2Sockets', {}))
        message_sockets.update(message.pop('_diameterObservedSockets', {}))
        message_sockets.update(message.pop('_n3Sockets', {}))
        message_sockets.update(message.pop('_ngapSockets', {}))
        ran_sockets = message.pop('_ranPeerSockets', {})
        message_sockets.update(ran_sockets)
        message_sockets.update(rls_sockets.get(message['id']) or rls_sockets.get(
            message.get('decoderOccurrence', {}).get('carrierId'), {}))
        pfcp_node_ids = message.pop('_pfcpNodeIds', {})
        message.pop('_pfcpIdentityAccepted', None)
        message.pop('_pfcpInvalidNodeId', None)
        message.pop('_pfcpIdentitySession', None)
        for side, key in keys.items():
            lane, label, proof = cache[key]
            candidates = access_socket_lanes.get(control_socket_paths.get((message['id'], side)), ())
            if len(candidates) == 1:
                lane, = candidates
            if lane in conflicts:
                lane, label, proof = observed_sockets.get(key, (key, None, {'status': 'unresolved'}))
                proof = {**proof, 'reason': 'Conflicting node evidence'}
                roles = _specific_roles(votes.get(key, {}))
                if len(diameter_peers.get(key, {})) == 1 and len(roles) == 1:
                    role, = roles
                    proof.update(role=role, roleEvidence=votes[key][role])
            if n3 := n3_bindings.get(message['id']):
                ran_side, response, request, field_id = n3
                ran_lane, ran_label, ran_proof = cache[ngap_keys[response['id']]['source']]
                request_lane = cache[ngap_keys[request['id']]['target']][0]
                ran_role = ran_proof.get('role')
                if (ran_role in ('NG-RAN', 'gNB', 'ng-eNB') and ran_lane == request_lane
                        and ran_lane not in conflicts):
                    if side == ran_side:
                        evidence = {'basis': 'NGAP PDU Session Resource Setup tunnel',
                                    'messageId': response['id'], 'fieldId': field_id,
                                    'frame': response['frames'][0], 'peerFrame': request['frames'][0]}
                        other = 'target' if side == 'source' else 'source'
                        if (proof.get('reason') == 'Conflicting node evidence'
                                or (proof.get('declaration') and lane != ran_lane)
                                or cache[keys[other]][0] == ran_lane):
                            lane, label = key, message_sockets[side]['label']
                            proof = {'status': 'observed', 'role': ran_role, 'evidence': evidence,
                                     'reason': 'Conflicting node evidence'}
                        else:
                            lane, label = ran_lane, ran_label
                            proof = {**ran_proof, 'status': 'observed', 'evidence': evidence}
                        message['direction'] = 'uplink' if side == 'source' else 'downlink'
                    elif lane == ran_lane:
                        lane, label = key, message_sockets[side]['label']
                        proof = {'status': 'unresolved', 'reason': 'Conflicting node evidence'}
            identity_claims = diameter_peers.get(key, {})
            if len(identity_claims) == 1:
                ((host, realm), identity_evidence), = identity_claims.items()
                proof = {**proof, 'status': 'observed', 'evidence': identity_evidence,
                         'observedIdentity': {'host': host, 'realm': realm}}
                if wire_role_evidence := votes.get(key, {}).get(proof.get('role')):
                    proof['roleEvidence'] = wire_role_evidence
            if radio_witness and proof['status'] == 'observed':
                proof = {**proof, 'evidence': radio_witness}
            if radio_witness and key in relay_conflicts:
                proof = {**proof, 'reason': 'Conflicting node evidence'}
            if radio_witness and key in radio_relays:
                core, relay_evidence = radio_relays[key]
                core_lane, core_label, _ = cache[core]
                other = 'target' if side == 'source' else 'source'
                if cache[keys[other]][0] != core_lane:
                    lane, label = core_lane, core_label
                    proof = {**proof, 'roleEvidence': proof['evidence'], 'evidence': relay_evidence}
            if lane in radio_core_lanes and label == 'NG-RAN':
                label = 'gNB'
            if (message['protocol'] == 'NGAP' and key in radio_core_evidence
                    and proof.get('role') == 'NG-RAN' and not proof.get('reason')):
                proof = {**proof, 'role': 'gNB', 'roleEvidence': radio_core_evidence[key]}
            if key in amf_bindings:
                lane, witness = amf_bindings[key]
                proof = {**proof, 'roleEvidence': proof['evidence'], 'evidence': witness}
            if side in message_sockets:
                proof = {**proof, 'observedSocket': message_sockets[side]}
                if side in pfcp_node_ids:
                    proof['observedNodeId'] = pfcp_node_ids[side]
            if side in ran_sockets:
                setup = ran_setup.get(message['id'])
                prior_role = ran_roles.get(key)
                frame = message['frames'][0]
                if setup or (prior_role and prior_role['frame'] < frame):
                    role_evidence, scoped, sender = setup or (prior_role, True, None)
                    peer_ids = ran_claims.get(key, {})
                    other = 'target' if side == 'source' else 'source'
                    other_ids = ran_claims.get(keys[other], {})
                    # Conflicting declarations invalidate its association-wide ID.
                    # Subsequent observations only inherit an already witnessed claim.
                    conflict = scoped and (len(peer_ids) > 1 or peer_ids.keys() & other_ids.keys())
                    identity = sender if side == 'source' else None
                    if scoped and not conflict:
                        identity = next(iter(peer_ids.values()), None)
                    observed_roles = {peer['role']: peer for peer in peer_ids.values()
                                      if setup or peer['frame'] < frame}
                    if not scoped and identity:
                        observed_roles[identity['role']] = identity
                    generic = 'eNB' if message['protocol'] == 'X2AP' else 'NG-RAN'
                    role = generic
                    if generic == 'NG-RAN' and len(observed_roles) == 1:
                        (role, witness), = observed_roles.items()
                        role_evidence = {field: witness[field] for field in ('basis', 'frame', 'fieldId', 'messageId')}
                    if conflict or proof.get('role') not in (None, role, generic):
                        lane, label = key, ran_sockets[side]['label']
                        proof = {**observed_sockets[key][2], 'observedSocket': ran_sockets[side],
                                 'reason': 'Conflicting node evidence'}
                    if identity and not conflict and (setup or identity['frame'] < frame):
                        proof['observedNodeId'] = {field: value for field, value in identity.items() if field != 'role'}
                    proof = {**proof, 'status': 'observed', 'role': role, 'roleEvidence': role_evidence}
            matched_role = diameter_exchange_roles.get((message['id'], key))
            if matched_role and side in message_sockets and proof.get('observedIdentity'):
                role, witness = matched_role
                if role == proof.get('role'):
                    proof = {**proof, 'roleEvidence': witness}
                elif not proof.get('role') and len(_specific_roles(votes.get(key, {}))) > 1:
                    proof = {**proof, 'procedureRole': {'name': role, 'fieldId': witness['fieldId']},
                             'roleEvidence': witness}
            if key in observed_sockets and side in procedure_roles:
                proof = {**proof, 'procedureRole': procedure_roles[side]}
            if (message['protocol'] in ('SCTP', 'M2PA', 'M2UA', 'M3UA') and proof['status'] == 'observed'
                    and (field_id := message.get('_peerSocketFields', {}).get(side))):
                proof = {**proof, 'evidence': {**proof['evidence'], 'fieldId': field_id,
                    'messageId': message['id'], 'frame': message['packetLocations'][0]['frame']}}
            if side in point_codes and proof['status'] == 'unresolved':
                label = f'Point code {point_codes[side]}'
                basis, field_id = point_codes['fields'][side]
                conflicting = proof.get('reason') == 'Conflicting node evidence'
                proof = {'status': 'observed', 'evidence': {
                    'basis': basis, 'fieldId': field_id, 'messageId': message['id'],
                    'frame': message['packetLocations'][0]['frame'],
                }}
                if conflicting:
                    proof['reason'] = 'Conflicting node evidence'
            if side in carrier_sockets:
                proof = {**proof, 'observedSocket': {**carrier_sockets[side], 'carrier': True}}
            if lane not in endpoint_labels:
                if label is None:
                    unknown += 1
                    label = f'Unknown {unknown}'
                base, suffix = label, 2
                while label in used_labels:
                    label = f'{base} ({suffix})'
                    suffix += 1
                used_labels.add(label)
                endpoint_labels[lane] = (str(len(endpoint_labels) + 1), label)
            node_id, label = endpoint_labels[lane]
            message[side] = label
            projected[side] = {'id': node_id, 'label': label, **proof}
        message.pop('_s1Association', None)
        message.pop('_splitRanAssociation', None)
        message.pop('_ss7Association', None)
        message.pop('_sctpControlAssociation', None)
        message.pop('_diameterAssociation', None)
        message.pop('_sctpPathVlans', None)
        message.pop('_udpTcpPathVlans', None)
        message.pop('_gtpv2UnboundSides', None)
        message.pop('_ss7Vlans', None)
        message.pop('_peerSocketFields', None)
        message['nodeParticipants'] = projected
        roles = [projected[side].get('role') for side in ('source', 'target')]
        if message['protocol'] in ('NGAP', 'NAS-5GS'):
            if roles[0] in ('gNB', 'ng-eNB', 'NG-RAN') and roles[1] == 'AMF':
                message['direction'] = 'uplink'
            elif roles[1] in ('gNB', 'ng-eNB', 'NG-RAN') and roles[0] == 'AMF':
                message['direction'] = 'downlink'
        elif message['protocol'] in ('S1AP', 'NAS-EPS'):
            if roles == ['eNB', 'MME']:
                message['direction'] = 'uplink'
            elif roles == ['MME', 'eNB']:
                message['direction'] = 'downlink'
    return {identity: label for identity, label in endpoint_labels.values()}

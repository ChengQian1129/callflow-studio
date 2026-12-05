"""Resolve MAP participants using reviewed observations bound to the uploaded original."""

import hashlib
import json
from pathlib import Path
import re

from lab_capture import fields


REVIEWS = Path(__file__).resolve().parents[1] / 'lab-data' / 'map-participant-reviews'
HASH = re.compile(r'[0-9a-f]{64}')
COMPONENT = 'gsm_map.old.Component'


def load_map_role_review(pcap_sha256):
    if not isinstance(pcap_sha256, str) or not HASH.fullmatch(pcap_sha256):
        return {}
    try:
        raw = (REVIEWS / (pcap_sha256 + '.json')).read_bytes()
        review = json.loads(raw)
        if review['version'] != 1 or review['pcapSha256'] != pcap_sha256:
            return {}
        observations = review['observations']
        by_frame = {row['frame']: row for row in observations}
        if (not by_frame or len(by_frame) != len(observations)
                or any(type(frame) is not int or frame <= 0 for frame in by_frame)):
            return {}
        return by_frame
    except (OSError, ValueError, TypeError, KeyError):
        return {}


def _unique_value(element, name, key='show'):
    matches = fields(element, name)
    return matches[0].get(key, '') if len(matches) == 1 else ''


def map_observation_identity(packet, proto, message):
    if (message['transport'] != 'SCTP' or len(message['frames']) != 1
            or list(item for item in packet.iter('proto') if item.get('name') == 'gsm_map') != [proto]):
        return None
    frame, = message['frames']
    raw = _unique_value(proto, COMPONENT, 'value')
    try:
        digest = hashlib.sha256(bytes.fromhex(raw)).hexdigest() if raw else None
    except ValueError:
        return None
    source = [message['src'], message['src_port'], _unique_value(packet, 'm3ua.protocol_data_opc')]
    target = [message['dst'], message['dst_port'], _unique_value(packet, 'm3ua.protocol_data_dpc')]
    origin = _unique_value(packet, 'tcap.otid', 'value')
    destination = _unique_value(packet, 'tcap.dtid', 'value')
    invoke = _unique_value(proto, 'gsm_old.invokeID')
    if not (digest and all(source) and all(target) and bool(origin) != bool(destination) and invoke):
        return None
    return {'frame': frame, 'source': source, 'target': target, 'tid': origin or destination,
            'direction': 'request' if origin else 'response', 'invoke': invoke, 'componentSha256': digest}


def reviewed_map_roles(packet, proto, message, review):
    identity = map_observation_identity(packet, proto, message)
    if identity is None:
        return None
    expected = review.get(identity['frame'])
    if not isinstance(expected, dict) or any(expected.get(key) != value for key, value in identity.items()):
        return None
    roles = expected.get('roles')
    if roles not in (['SC', 'SMSF'], ['SMSF', 'SC']):
        return None
    return (*roles, 'Reviewed MAP transaction and same-run SCTP endpoint ownership')

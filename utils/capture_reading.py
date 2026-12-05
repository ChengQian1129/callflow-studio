"""Typed reader metadata shared by candidate and immutable Case serialization."""
from __future__ import annotations
import copy
import hashlib
import math
import re

READING_METADATA_KEYS = frozenset({
    'timestamp', 'timelinePosition', 'evidenceKind', 'http', 'decoderOccurrence',
    'relayEvidence', 'decodedNas', 'nasSemantic', 'radioNas', 'embeddedNas', 'accessContext',
    'nativeRadio', 'scpRelay', 'delegatedDiscovery', 'discoveryProjection',
    'ranUeId', 'amfUeId', 'psi',
})

def _number(v):
    return type(v) in (int, float) and math.isfinite(v)

def _integer(v):
    return type(v) is int and v >= 0

def _text(v):
    return isinstance(v, str)

def _hash(v):
    return isinstance(v, str) and re.fullmatch(r'[a-f0-9]{64}', v) is not None

def _shape(v, validators, required=()):
    return (isinstance(v, dict) and not set(v) - set(validators)
            and set(required) <= set(v)
            and all(validators[k](value) for k, value in v.items()))

def _strings(v):
    return isinstance(v, list) and all(_text(x) for x in v)

def _frames(v):
    return isinstance(v, list) and all(type(x) is int and x > 0 for x in v)

def _identity(v):
    return _text(v) or _number(v)

def _positive_integer(v):
    return type(v) is int and v > 0

def _nas_semantic(v, capture):
    derivation = {
        'kind': lambda x: x in ('audited_nea0', 'audited_authenticated_nas'),
        'frame': _positive_integer, 'count': _integer,
        'direction': lambda x: type(x) is int and x in (0, 1), 'algorithm': _text,
        'ngapFrame': _positive_integer, 'rrcFrame': _positive_integer,
        'readingReviewSha256': _hash,
        **{k: _hash for k in ('wireSha256', 'plainSha256', 'reportSha256',
                             'executionSha256', 'decodedPdmlSha256', 'pcapSha256')},
        'macVerification': lambda x: x == 'retained_audit',
        'reportRef': _text, 'auditScope': _text,
    }
    required = tuple(k for k in derivation if k not in ('ngapFrame', 'rrcFrame', 'readingReviewSha256'))
    if not _shape(v, {'protocol': lambda x: x == 'NAS-5GS', 'messageName': _text,
                     'decodeStatus': lambda x: x == 'decoded',
                     'derivation': lambda x: _shape(x, derivation, required)},
                  ('protocol', 'messageName', 'decodeStatus', 'derivation')):
        return False
    proof = v['derivation']
    return (proof['frame'] in capture.get('frames', [])
            and proof['pcapSha256'] == capture.get('pcapSha256')
            and (proof['kind'] != 'audited_authenticated_nas'
                 or all(k in proof for k in ('ngapFrame', 'rrcFrame', 'readingReviewSha256'))))

def reading_metadata(capture, public_ids):
    result = {k: copy.deepcopy(capture[k]) for k in READING_METADATA_KEYS if k in capture}
    radio = result.get('radioNas')
    if isinstance(radio, dict) and 'ngapStepId' in radio:
        radio['ngapStepId'] = public_ids.get(radio['ngapStepId'], radio['ngapStepId'])
    return result

def valid_reading_metadata(capture):
    for key in ('timestamp', 'timelinePosition'):
        if key in capture and not _number(capture[key]):
            return False
    if 'evidenceKind' in capture and capture['evidenceKind'] not in (
            'pcap_frame', 'user_plane_pcap', 'native_rrc_endpoint_records'):
        return False
    for key in ('ranUeId', 'amfUeId', 'psi'):
        if key in capture and capture[key] is not None and not _identity(capture[key]):
            return False
    schemas = {
        'http': ({'kind': lambda x: x in ('request', 'response', 'unknown'),
                  'method': _text, 'status': lambda x: x is None or _text(x), 'path': _text}, ('kind',)),
        'decoderOccurrence': ({'id': _text, 'byteOffset': _integer, 'byteLength': _integer, 'carrierId': _text}, ('id',)),
        'relayEvidence': ({k: _text for k in ('requestId', 'responseId', 'bodySha256',
                           'senderTimestamp', 'userAgent', 'targetApiRoot')}, ()),
        'decodedNas': ({'protocol': _text, 'messageName': _text,
                        'decodeStatus': lambda x: x in ('decoded', 'undecoded')}, ('protocol', 'messageName', 'decodeStatus')),
        'radioNas': ({'messageName': _text, 'pduSha256': _hash,
                      'decodeStatus': lambda x: x in ('decoded_rrc', 'matched_ngap', 'undecoded'),
                      'ngapStepId': _text, 'correlationBasis': lambda x: x == 'unique_same_capture_pdu_hash'},
                     ('messageName', 'pduSha256', 'decodeStatus')),
        'embeddedNas': ({'messageId': _text, 'messageName': _text, 'source': _text, 'target': _text,
                         'pduSha256': _hash, 'correlationBasis': lambda x: x == 'unique_same_capture_pdu_hash'},
                        ('messageId', 'messageName', 'source', 'target', 'pduSha256')),
        'discoveryProjection': ({'source': _text, 'target': _text}, ('source', 'target')),
        'delegatedDiscovery': ({'requester': _text, 'targetNf': _text, 'service': _text, 'selectedEndpoint': _text,
                               **{k: _frames for k in ('consumerFrames', 'queryFrames', 'responseFrames', 'forwardedFrames')}},
                              ('requester', 'targetNf', 'service', 'selectedEndpoint')),
    }
    for key, (schema, required) in schemas.items():
        if key in capture and capture[key] is not None and not _shape(capture[key], schema, required):
            return False
    if 'nasSemantic' in capture and not _nas_semantic(capture['nasSemantic'], capture):
        return False
    if 'accessContext' in capture:
        context = capture['accessContext']
        if not isinstance(context, dict):
            return False
        if context.get('domain') == 'native_lte_rrc':
            if not _shape(context, {'ue': _text, 'domain': lambda x: x == 'native_lte_rrc',
                    'ran': _text, 'rnti': lambda x: type(x) is int and 0 < x <= 65535, 'actorEpoch': _text},
                    ('ue', 'domain', 'ran', 'rnti', 'actorEpoch')):
                return False
        elif context.get('domain') == 'qualified_runtime_pcap':
            if not _shape(context, {'ue': _text, 'domain': lambda x: x == 'qualified_runtime_pcap',
                    'ranUeId': _text, 'amfUeId': _text, 'identityFrame': _positive_integer,
                    'runtimeActorId': lambda x: _text(x) and bool(x),
                    'correlationBasis': lambda x: x == 'qualified_process_socket_and_same_context_byte_equal_radio_ngap_anchor'},
                    ('ue', 'domain', 'ranUeId', 'identityFrame', 'runtimeActorId', 'correlationBasis')):
                return False
        elif not _shape(context, {'ue': _text, 'domain': lambda x: x == 'pcap',
                'ranUeId': _text, 'identityFrame': lambda x: type(x) is int and x > 0},
                ('ue', 'ranUeId', 'identityFrame')):
            return False
    if 'scpRelay' in capture:
        hop = {'source': _text, 'target': _text, 'messageIds': _strings, 'frames': _frames,
               'relativeTime': lambda x: x is None or _number(x),
               **{k: _text for k in ('transport', 'srcIp', 'dstIp', 'srcPort', 'dstPort')}}
        if not _shape(capture['scpRelay'], {'hops': lambda x: isinstance(x, list) and len(x) >= 2
                and all(_shape(v, hop, hop) for v in x)}, ('hops',)):
            return False
    native = capture.get('nativeRadio')
    if native is not None:
        log = lambda x: _shape(x, {'path': _text, 'sha256': _hash}, ('path', 'sha256'))
        if not _shape(native, {'ueLog': log, 'ranLog': log,
                'ueLine': lambda x: type(x) is int and x > 0, 'ranLine': lambda x: type(x) is int and x > 0,
                'transmittedAt': _number, 'receivedAt': _number,
                'pduHex': lambda x: isinstance(x, str) and re.fullmatch(r'(?:[a-f0-9]{2})+', x) is not None,
                'pduSha256': _hash},
                ('ueLog', 'ranLog', 'ueLine', 'ranLine', 'transmittedAt', 'receivedAt', 'pduHex', 'pduSha256')):
            return False
        if (capture.get('evidenceKind') != 'native_rrc_endpoint_records' or capture.get('frames') != []
                or capture.get('pcapSha256') not in ('', None)
                or capture.get('accessContext', {}).get('domain') != 'native_lte_rrc'
                or capture.get('timestamp') not in (native['transmittedAt'], native['receivedAt'])
                or native['transmittedAt'] > native['receivedAt']
                or hashlib.sha256(bytes.fromhex(native['pduHex'])).hexdigest() != native['pduSha256']):
            return False
    elif capture.get('evidenceKind') == 'native_rrc_endpoint_records':
        return False
    return True

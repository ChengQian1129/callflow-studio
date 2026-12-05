"""Project the reviewed radio paging evidence into an upload description."""

from utils.capture_preview import field_nodes
from utils.capture_registration_review import decoded_field_name
from utils.visio_description_rules import paging_radio_setups


_WITNESS_FIELDS = {
    'Paging': 'nr-rrc.ng_5G_S_TMSI',
    'RRCSetupRequest': 'nr-rrc.establishmentCause',
    'RRCSetup': 'nr-rrc.rrc_TransactionIdentifier',
    'RRCSetupComplete': 'nr-rrc.ng_5G_S_TMSI',
}
PRODUCER = 'rrc-paging-setup/1'
TITLE = 'UE responds to paging'
TEXT = 'After radio paging, the UE starts RRC connection establishment.'


def describe_radio_paging(reading, rows):
    if not any(row.get('protocol') == 'RRC' and row.get('messageName') == 'Paging'
               and row.get('rlsRadio', {}).get('direction') == 'downlink' for row in rows.values()):
        return [], {}
    projected = []
    for identity, row in rows.items():
        direction = row.get('rlsRadio', {}).get('direction')
        participants = row.get('nodeParticipants', {})
        source, target = (participants.get(side, {}) for side in ('source', 'target'))
        if (row.get('protocol') != 'RRC' or row.get('messageName') not in _WITNESS_FIELDS
                or not direction or source.get('status') != 'observed' or target.get('status') != 'observed'):
            projected.append({'id': identity, 'protocol': '', 'capture': {}})
            continue
        projected.append({'id': identity, 'protocol': 'RRC', 'messageName': row['messageName'],
                          'source': source['role'], 'target': target['role'], 'capture': {
                              'captureId': reading.asset_id, 'transport': row['transport'],
                              'srcIp': row['src'], 'dstIp': row['dst'], 'srcPort': row['src_port'], 'dstPort': row['dst_port'],
                              'readingFieldIds': row['readingFieldIds'], 'rlsDirection': direction,
                              'fields': reading._field_roots(identity, row),
                          }})
    # An isolated setup request can have another trigger. Only report missing
    # exchange evidence against a Paging that was actually selected.
    issues = {step['id']: ('insufficient_coverage', 'The selected radio observations do not bind this paging and access setup exchange.')
              for step in projected if step['capture'] and step['messageName'] == 'Paging'}
    candidates = []
    for exchange in paging_radio_setups(projected):
        evidence = [step['id'] for step in exchange]
        candidate, issue = _candidate(reading, rows, exchange, evidence)
        if issue:
            issues[evidence[0]] = issue
        else:
            del issues[evidence[0]]
            candidates.append(candidate)
    return candidates, issues


def _candidate(reading, rows, exchange, evidence):
    witnesses = [_witness(rows[step['id']], step['capture']['fields']) for step in exchange]
    if any(witness is None for witness in witnesses):
        return None, ('unresolved', 'The radio exchange has no unique field or packet coordinates.')
    after, before = (rows[identity] for identity in evidence[:2])
    interface = {(item.get('sectionNumber'), item.get('interfaceId'))
                 for witness in witnesses for item in witness['packetLocations']}
    frames = [witness['fieldFrame'] for witness in witnesses]
    if (len(interface) != 1 or frames != sorted(set(frames))
            or after['target'] != before['source']):
        return None, ('conflicting_evidence', 'The radio observations disagree on capture interface, frame order or UE participant.')
    if reading.case and any(len(reading.case_messages[identity]) != 1 for identity in evidence):
        return None, ('ambiguous', 'A radio observation has more than one saved Case step.')
    return {
        'id': f'rrc-paging-setup-{after["id"]}-{before["id"]}', 'producer': PRODUCER,
        'status': 'supported_match', 'title': TITLE, 'text': TEXT, 'targetMessageId': after['id'],
        'nodePlacement': {'participantId': after['target'], 'beforeMessageId': before['id']},
        'evidenceMessageIds': evidence, 'witnesses': witnesses,
    }, None


def _witness(row, roots):
    if len(row['frames']) != 1:
        return None
    frame, = row['frames']
    locations = [location for location in row['packetLocations'] if location['frame'] == frame]
    scoped = [node for _, node in field_nodes(roots) if node['id'] in row['readingFieldIds']
              and decoded_field_name(node) == 'nr-rrc']
    if len(locations) != 1 or len(scoped) != 1:
        return None
    paths = {}
    matches = []
    for parent, node in field_nodes(scoped):
        identity = node['id']
        if identity in paths:
            return None
        paths[identity] = [*paths.get(parent, ()), identity]
        if decoded_field_name(node) == _WITNESS_FIELDS[row['messageName']]:
            matches.append(paths[identity])
    if len(matches) != 1:
        return None
    return {'messageId': row['id'], 'decoderOccurrence': row['decoderOccurrence'], 'frames': [frame],
            'fieldFrame': frame, 'packetLocations': locations, 'fieldPath': matches[0]}

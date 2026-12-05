"""Resolve reviewed Visio field and source-comparison rules on native capture rows."""

from collections import Counter
from pathlib import Path
import json
import re
from urllib.parse import parse_qs, urlsplit


RULE_PATH = Path(__file__).resolve().parents[1] / 'lab-data/visio-source-cases/initial-nr-registration.migration.json'
CONTEXT_RULE_SECTIONS = ('entrance_rules', 'authorization_rules', 'authentication_rules', 'core_authentication_rules',
                         'delivery_context_rules', 'subscription_lookup_rules', 'serving_subscription_rules',
                         'sms_setup_action_rules', 'sms_source_comparison_rules', 'sms_recovery_action_rules',
                         'nas_source_comparison_rules', 'discovery_context_rules', 'registration_context_rules')
REGISTRATION_CONTEXT_EVENTS = {
    'authentication-data-unavailable', 'equipment-check', 'old-amf-deregistration',
    'am-data-reply', 'amf-local-context-store', 'colocated-udm-selection',
    'location-cancellation', 'tads-use', 'eps-fallback-indication', 'voice-capability-match', 'registration-ending',
}
SUBSCRIPTION_LOOKUP_TYPES = {
    'access-mobility-subscription': ('am-data', r'/[^/]+/provisioned-data/am-data', '200', 'nssai', 0),
    'smf-selection-subscription': ('smf-select-data', r'/[^/]+/provisioned-data/smf-selection-subscription-data',
                                   '200', 'subscribedSnssaiInfos', 3),
    'sms-subscription': ('sms-data', r'/[^/]+/provisioned-data/sms-data', '200', 'smsSubscribed', 0),
    'empty-smf-session-context': ('ue-context-in-smf-data', r'/context-data/smf-registrations', '404', 'cause', None),
}
SERVING_SUBSCRIPTION_TARGETS = {
    'serving-amf-registered': ('node', 'AMF'),
    'old-serving-amf-read': ('source-comparison', None),
    'conditional-serving-amf-write': ('source-comparison', None),
    'subscribed-nssai-request': ('source-comparison', None),
    'subscribed-nssai-repository-reply': ('source-comparison', None),
    'subscribed-nssai-filtered-reply': ('source-comparison', None),
    'subscribed-nssai-in-repository-reply': ('source-comparison', None),
}
SMS_SETUP_ACTION_TARGETS = {
    'smsf-context-empty': ('node', 'AMF'),
    'smsf-activation-request': ('node', 'AMF'),
    'smsf-serving-registration': ('node', 'SMSF'),
    'smsf-serving-storage': ('node', 'UDR'),
    'smsf-storage-source-comparison': ('source-comparison', None),
    'smsf-management-request': ('node', 'UDM'),
    'smsf-management-reply': ('node', 'UDR'),
}


def load_registration_rules(binding):
    rules = json.loads(RULE_PATH.read_bytes())
    if (rules['schema_version'] != 1 or rules['case_id'] != binding['canonical_case_id']
            or rules['page_id'] != binding['page']['page_id']
            or rules['source_sha256'] != binding['source_sha256']):
        raise ValueError('Visio migration rules do not match the reviewed drawing')
    candidates = {item['id']: item['disposition'] for item in binding['candidate_text_shapes']}
    entrance = rules['entrance_rules']
    authorization = rules['authorization_rules']
    authentication = rules['authentication_rules']
    shapes = [rule['shape'] for section in ('rules', *CONTEXT_RULE_SECTIONS) for rule in rules[section]]
    if len(shapes) != len(set(shapes)) or any(
        candidates.get(f"vsdx:{rules['page_id']}:{shape}") not in {'shared_page_context', 'reviewed_flow_description_scope'}
        for shape in shapes
    ):
        raise ValueError('Visio migration rule requires a unique shared source note')
    entrance_events = {
        'nr-location-on-first-n2-message': ('node', 'gNB'),
        'initial-ue-local-registration-state': ('source-comparison', None),
        'ran-amf-selection-policy': ('source-comparison', None),
    }
    if any(rule['phase'] != 'registration-entrance' or not rule['evidence']
           or entrance_events.get(rule['event']) != (rule['target'], rule.get('participant')) for rule in entrance):
        raise ValueError('Unsupported Visio registration entrance rule')
    if any(rule['phase'] != 'initial-nr-registration' or rule['target'] != 'node' or rule['participant'] != 'UDM'
           or rule['event'] not in {'rat-authorization-subscription-read', 'rat-authorization-decision-interval'}
           or not rule['evidence'] for rule in authorization):
        raise ValueError('Unsupported Visio authorization rule')
    authentication_owners = {'amf-sends-nas-challenge': 'AMF', 'ue-returns-nas-response': 'UE'}
    if any(rule['phase'] != 'registration-nas-authentication' or rule['target'] != 'node'
           or authentication_owners.get(rule['event']) != rule['participant'] or not rule['evidence']
           for rule in authentication):
        raise ValueError('Unsupported Visio NAS authentication rule')
    core_owners = {'suci-to-supi': 'UDM', 'authentication-subscription-reply': 'UDR', 'sequence-update-reply': 'UDR',
                   'udm-authentication-vector': 'UDM', 'ausf-challenge-preparation': 'AUSF',
                   'amf-submits-authentication-response': 'AMF', 'ausf-returns-authentication-result': 'AUSF',
                   'amf-starts-nas-security': 'AMF'}
    if any(rule['phase'] != 'registration-core-authentication' or rule['target'] != 'node'
           or core_owners.get(rule['event']) != rule['participant'] or not rule['evidence']
           for rule in rules['core_authentication_rules']):
        raise ValueError('Unsupported Visio core authentication rule')
    for rule in rules['rules']:
        if (rule['phase'] != ('initial-smsf-setup' if rule['target'] == 'node' else 'initial-nr-registration') or not rule['evidence']
                or (rule['event'], rule['target']) not in {
                    ('serving-amf-registration-request', 'field'), ('registration-result', 'source-comparison'),
                    ('amf-change-subscription', 'range'),
                    ('existing-smsf-recovery', 'prerequisite-assessment'), ('allowed-nssai-delivery', 'message'),
                    ('smsf-setup-discovery', 'node'),
                    ('new-smsf-activation', 'activation-range'),
                }):
            raise ValueError('Unsupported Visio registration rule')
        if rule['target'] == 'range':
            if not rule['resources'] or len(set(rule['resources'])) != len(rule['resources']):
                raise ValueError('Visio subscription range requires distinct resources')
        elif rule['target'] in {'field', 'source-comparison'} and not rule['field']:
            raise ValueError('Visio field or result comparison requires a field')
        elif rule['target'] == 'message' and (not rule['field'] or candidates.get(
            f"vsdx:{rules['page_id']}:{rule['sourceReference']}"
        ) != 'source_structure_or_branch_label'):
            raise ValueError('Visio delivery rule requires a field and a reviewed source reference')
        elif rule['target'] == 'node' and (
            candidates.get(f"vsdx:{rules['page_id']}:{rule['sourceReference']}") != 'source_discovery_reference_not_recorded'
            or rule['discoveryStage'] not in {'before-activation', 'before-smsf-registration', 'before-sms-management-read'}
            or not all(rule[key] for key in ('requester', 'targetNf', 'service'))
        ):
            raise ValueError('Visio Discovery requires reviewed actor, service and phase evidence')
    deliveries = {r['shape'] for r in rules['rules'] if r['event'] == 'allowed-nssai-delivery' and r['target'] == 'message'}
    for rule in rules['delivery_context_rules']:
        if (rule['event'] != 'allowed-nssai-two-hop-delivery' or rule['phase'] != 'initial-nr-registration'
                or rule['target'] != 'source-comparison' or rule['evidenceRule'] not in deliveries or not rule['evidence']):
            raise ValueError('Visio delivery comparison requires the reviewed radio delivery evidence')
    for rule in rules['subscription_lookup_rules']:
        lookup = SUBSCRIPTION_LOOKUP_TYPES.get(rule['event'])
        if (lookup is None or rule['phase'] != 'initial-nr-registration' or not rule['evidence']
                or (rule['target'], rule.get('participant')) != (
                    ('source-comparison', None) if lookup[-1] is None else ('node', 'AMF'))):
            raise ValueError('Visio subscription lookup requires the reviewed resource and placement')
    for rule in rules['serving_subscription_rules']:
        if (rule['phase'] != 'initial-nr-registration' or not rule['evidence']
                or SERVING_SUBSCRIPTION_TARGETS.get(rule['event']) != (rule['target'], rule.get('participant'))):
            raise ValueError('Visio serving subscription comparison requires a reviewed event')
    for rule in rules['sms_setup_action_rules']:
        if (rule['phase'] != 'initial-smsf-setup' or not rule['evidence']
                or SMS_SETUP_ACTION_TARGETS.get(rule['event']) != (rule['target'], rule.get('participant'))):
            raise ValueError('Visio SMSF setup action requires a reviewed event and owner')
    for rule in rules['sms_source_comparison_rules']:
        if (rule['phase'] != 'initial-nr-registration' or rule['target'] != 'source-comparison' or not rule['evidence']
                or rule['event'] not in {'first-smsf-subscription-source', 'sms-history-marker'}
                or rule['event'] == 'sms-history-marker' and not rule.get('sourceLocation')):
            raise ValueError('Visio SMS comparison requires a reviewed condition or source location')
    for rule in rules['sms_recovery_action_rules']:
        if (rule['phase'] != 'smsf-recovery-after-registration' or rule['target'] != 'source-comparison'
                or rule['event'] not in {'amf-local-reachability-flag', 'udm-local-reachability-flags'}
                or not rule['evidence']):
            raise ValueError('Visio SMS recovery action requires a reviewed reachability comparison')
    for rule in rules['nas_source_comparison_rules']:
        if (rule['phase'] != 'initial-nr-registration' or rule['target'] != 'source-comparison' or not rule['evidence']
                or rule['event'] not in {'first-suci', 'initial-or-repeated-requested-nssai', 'slice-selection-policy',
                                         'configured-nssai-alternative', 'rejected-nssai-alternative'}):
            raise ValueError('Visio NAS source comparison requires a reviewed field or condition')
    for rule in rules['discovery_context_rules']:
        if (rule['target'] != 'source-comparison' or not rule['evidence']
                or rule.get('stage') not in {'authentication', 'registration', 'full'}
                or candidates.get(f"vsdx:{rules['page_id']}:{rule['sourceReference']}") != 'source_discovery_reference_not_recorded'
                or not all(rule.get(key) for key in ('requester', 'targetNf', 'service', 'purpose'))):
            raise ValueError('Visio Discovery comparison requires the source reference, phase and query roles')
    for rule in rules['registration_context_rules']:
        if rule['target'] != 'source-comparison' or rule['event'] not in REGISTRATION_CONTEXT_EVENTS or not rule['evidence']:
            raise ValueError('Visio registration context requires a reviewed outcome or action')
    return rules


def registration_delivery_comparisons(rules, decisions):
    """Two-hop source context uses the already resolved Accept or Reject for this UE."""
    by_shape = {item['shape']: item for item in decisions}
    for rule in rules['delivery_context_rules']:
        observed = by_shape[rule['evidenceRule']]
        result = {key: observed[key] for key in ('phaseWitnessIds', 'status', 'reason')}
        result.update(shape=rule['shape'], phase=rule['phase'], evidenceRule=rule['evidenceRule'])
        if observed.get('resultStepId'):
            result['resultStepId'] = observed['resultStepId']
        if observed['status'] == 'bound':
            result.update(status='source-comparison', reason='Allowed NSSAI on both legs of the same Registration Accept',
                          evidenceStepIds=[observed['resultStepId'], *observed['targetStepIds']])
        yield result


def sms_source_comparisons(rules, decisions, rows):
    permission, setup, subscription = (decisions[shape] for shape in ('3123', '1736', '1675'))
    positions = {row['id']: index for index, row in enumerate(rows)}
    lookup_end = subscription.get('evidenceStepIds', [])[-1:] if subscription['status'] == 'bound' else []
    setup_evidence = setup.get('evidenceStepIds', [])
    setup_boundary = setup_evidence[1:2] if setup['status'] == 'bound' else setup_evidence[-2:-1]
    before_setup = (bool(lookup_end and setup_boundary)
                    and positions[lookup_end[0]] < positions[setup_boundary[0]])
    for rule in rules:
        activation_source = rule['event'] == 'first-smsf-subscription-source'
        witness = {key: permission[key] for key in ('phaseWitnessIds', 'smsAllowed', 'resultStepId') if key in permission}
        status = permission['status']
        reason = permission['reason']
        if status == 'source-comparison':
            reason = ('The observed AMF subscription lookup and NAS permission are independent of the source SMSF-registration action'
                      if activation_source else 'Historical Visio phase marker with the independently observed NAS permission')
            witness['observedStepIds'] = list(dict.fromkeys([
                *permission.get('evidenceStepIds', []), *setup.get('evidenceStepIds', []),
                *(subscription.get('lookupStepIds', []) if activation_source else []),
            ]))
            witness['smsfSetupStatus'] = setup['status']
            if activation_source:
                witness['missingEvidence'] = ['the source SMS subscription action inside first SMSF serving registration']
                if subscription['status'] == 'bound':
                    witness['observedAmfSubscription'] = subscription['smsSubscribed']
                    witness['amfLookupBeforeSetupAction'] = before_setup
                elif subscription.get('candidateIds'):
                    witness['candidateIds'] = subscription['candidateIds']
                    witness['amfSubscriptionStatus'] = subscription['status']
        yield {'shape': rule['shape'], 'phase': rule['phase'], 'status': status, 'reason': reason,
               **({'sourceLocation': rule['sourceLocation']} if 'sourceLocation' in rule else {}), **witness}


def expected_registration_notes(rules, outcome):
    return [dict(rule, state=('not-reached' if rule['target'] not in {'field', 'node'} and outcome == 'reject'
                              else 'requires-evidence')) for rule in rules['rules']]


def expected_registration_context_notes(rules, outcome):
    return [dict(rule, state='not-reached' if key == 'subscription_lookup_rules' and outcome == 'reject'
                 else 'requires-evidence') for key in CONTEXT_RULE_SECTIONS
            for rule in rules[key]]


def core_authentication_decisions(rules, start, vector, subscription, sequence, confirmation, nas_auth, nas_security,
                                  ngap_context):
    response = nas_auth[-1]
    command, complete = nas_security[0], nas_security[-1]
    request, result = confirmation
    response_values = [node['value'].replace(':', '').lower()
                       for parent in walk_fields(response['capture']['fields'])
                       if parent['label'] == 'Authentication response parameter'
                       for node in parent.get('children', []) if node['label'].startswith('RES: ')]
    submitted = [str(node.get('value', '')).lower() for _, node in json_fields(request, 'resStar')]
    confirmation_linked = (len(response_values) == 1 and response_values == submitted
                           and start[1]['stepNumber'] < nas_auth[0]['stepNumber']
                           and response['stepNumber'] < request['stepNumber'] < result['stepNumber'])
    security_linked = (confirmation_linked and result['stepNumber'] < command['stepNumber']
                       and ngap_context(response) == ngap_context(command) == ngap_context(complete))
    intervals = {
        'suci-to-supi': (vector[0], None, vector),
        'authentication-subscription-reply': (*subscription, subscription),
        'sequence-update-reply': (*sequence, sequence),
        'udm-authentication-vector': (sequence[1], vector[1], (sequence[1], vector[1])),
        'ausf-challenge-preparation': (vector[1], start[1], (vector[1], start[1])),
        'amf-submits-authentication-response': (response, request, (response, request)) if confirmation_linked else None,
        'ausf-returns-authentication-result': (request, result, confirmation) if confirmation_linked else None,
        'amf-starts-nas-security': (result, command, (result, command, complete)) if security_linked else None,
    }
    for rule in rules['core_authentication_rules']:
        interval = intervals[rule['event']]
        witnesses = [row['id'] for row in start]
        if not interval:
            yield {'shape': rule['shape'], 'phase': rule['phase'], 'phaseWitnessIds': witnesses,
                   'status': 'needs-evidence', 'reason': 'No matching RES* and ordered same-context NAS security evidence'}
            continue
        after, before, evidence = interval
        placement = {'kind': 'node', 'participantId': rule['participant'], 'afterStepId': after['id']}
        if before:
            placement['beforeStepId'] = before['id']
        yield {'shape': rule['shape'], 'phase': rule['phase'], 'phaseWitnessIds': witnesses,
               'status': 'bound', 'reason': 'Correlated core authentication exchanges',
               'placement': placement, 'evidenceStepIds': [row['id'] for row in evidence]}


def json_fields(row, label):
    return [(root, child) for root in json_payload_roots(row)
            for child in root.get('children', []) if child['label'] == label]


def json_payload_roots(row):
    capture = row['capture']
    return [root for root in capture['fields'] if root['label'] == 'JSON payload'
            and root['id'] in capture['readingFieldIds']]


def decoded_json_payload(row):
    # The native reader stores a full reassembled tree with frame-specific IDs.
    # Keep labels, array positions and values when comparing two transactions.
    def value(node):
        if node['type'] == 'container':
            children = sorted(node.get('children', []), key=lambda child: (child['label'], child.get('arrayIndex', -1)))
            return tuple((child['label'], child.get('arrayIndex'), value(child)) for child in children)
        return node.get('value')

    roots = json_payload_roots(row)
    if len(roots) == 1 and roots[0]['type'] == 'container':
        children = roots[0].get('children', [])
        values = {child['label']: value(child) for child in children if 'arrayIndex' not in child}
        if len(values) == len(children):
            return values
    return None


def empty_json_body(row):
    capture = row['capture']
    roots = json_payload_roots(row)
    if len(roots) != 1 or roots[0]['type'] != 'container' or roots[0].get('children'):
        return False
    original_payloads = [node.get('value') for node in walk_fields(capture['fields'])
                         if re.fullmatch(r'sbi-f\d+(?:\.\d+)+', node['id']) and node['label'].startswith('Data: ')]
    if len(original_payloads) != 1 or not isinstance(original_payloads[0], str):
        return False
    try:
        return json.loads(bytes.fromhex(original_payloads[0].replace(':', ''))) == {}
    except (ValueError, UnicodeError):
        return False


def walk_fields(nodes):
    for node in nodes:
        yield node
        yield from walk_fields(node.get('children', []))


def matching_radio_legs(rows, n2, name, source, target):
    capture = n2['capture']
    digest = capture.get('nasPduSha256')
    if not digest:
        return []
    return [row for row in rows if not row.get('background') and row['protocol'] == 'RRC'
            and (row['messageName'], row['source'], row['target']) == (name, source, target)
            and row['capture']['captureId'] == capture['captureId']
            and (radio := row['capture'].get('radioNas', {})).get('ngapStepId') == n2['id']
            and radio.get('decodeStatus') == 'matched_ngap' and radio.get('pduSha256') == digest
            and radio.get('correlationBasis') == 'unique_same_capture_pdu_hash']


def registration_entrance_decisions(rules, rows):
    visible = [row for row in rows if not row.get('background')]
    entries = [row for row in visible if (row['protocol'], row['messageName'], row['source'], row['target'])
               == ('NGAP', 'InitialUEMessage', 'gNB', 'AMF')
               and (nas := row['capture'].get('decodedNas', {})).get('decodeStatus') == 'decoded'
               and nas.get('messageName', '').casefold() == 'registration request']
    for rule in rules['entrance_rules']:
        decision = {'shape': rule['shape'], 'phase': rule['phase'], 'phaseWitnessIds': [row['id'] for row in entries]}
        if len(entries) != 1:
            yield dict(decision, status='ambiguous' if entries else 'needs-evidence', reason='No unique initial registration occurrence')
            continue
        initial, = entries
        if rule['target'] == 'source-comparison':
            missing = ('UE-local state before the request' if rule['event'] == 'initial-ue-local-registration-state'
                       else 'RAN configuration or selection decision before sending the N2 request')
            yield dict(decision, status='source-comparison', reason='Observed initial request; source prestate remains unproven',
                       missingEvidence=[missing])
            continue
        radio = [row for row in matching_radio_legs(visible, initial, 'RRCSetupComplete', 'UE', rule['participant'])
                 if row['capture']['frames'][-1] < initial['capture']['frames'][0]]
        location = [node for node in walk_fields(initial['capture']['fields'])
                    if node['label'] == 'UserLocationInformation: userLocationInformationNR (1)']
        if len(radio) != 1 or len(location) != 1:
            yield dict(decision, status='ambiguous' if max(len(radio), len(location)) > 1 else 'needs-evidence',
                       reason='No unique linked RRC setup and decoded NR location')
            continue
        yield dict(decision, status='bound', reason='NR location on the correlated gNB-to-AMF message',
                   placement={'kind': 'node', 'participantId': rule['participant'],
                              'afterStepId': radio[0]['id'], 'beforeStepId': initial['id']},
                   evidenceStepIds=[initial['id']])


def registration_authentication_decisions(rules, anchors):
    request, delivery, radio_response, _ = anchors
    challenge_fields = ('Authentication Parameter RAND - 5G authentication challenge',
                        'Authentication Parameter AUTN (UMTS and EPS authentication challenge) - 5G authentication challenge')
    challenge = all(
        all(labels.count(field) == 1 for field in challenge_fields)
        for labels in ([node['label'] for node in walk_fields(row['capture']['fields'])] for row in (request, delivery))
    )
    response = any(node['label'] == 'Authentication response parameter'
                   for node in walk_fields(radio_response['capture']['fields']))
    witnesses = [row['id'] for row in anchors]
    for rule in rules['authentication_rules']:
        decision = {'shape': rule['shape'], 'phase': rule['phase'], 'phaseWitnessIds': witnesses}
        placement = {'kind': 'node', 'participantId': rule['participant']}
        if rule['event'] == 'amf-sends-nas-challenge':
            proven = challenge
            placement['beforeStepId'] = request['id']
            evidence = [request['id'], delivery['id']]
        else:
            proven = challenge and response
            placement.update(afterStepId=delivery['id'], beforeStepId=radio_response['id'])
            evidence = [delivery['id'], radio_response['id']]
        if proven:
            yield dict(decision, status='bound', reason='Correlated NAS and radio occurrences',
                       placement=placement, evidenceStepIds=evidence)
        else:
            yield dict(decision, status='needs-evidence', reason='The linked messages lack a decoded authentication parameter')


def http2_stream(row):
    fields = [node for node in row['capture']['fields'] if node['id'].startswith('sbi-f')]
    tcp, http = set(), set()
    for node in walk_fields(fields):
        label, value = node['label'], node.get('value')
        if label.startswith('Stream index: '):
            tcp.add(value)
        if ' = Stream Identifier: ' in label and value not in ('0', 0):
            http.add(value)
    if len(tcp) == len(http) == 1 and all(str(value).isdigit() for value in tcp | http):
        return next(iter(tcp)), next(iter(http))
    return None


def sbi_request(row, source, target, method, uri):
    http = row['capture'].get('http', {})
    return ((row['protocol'], row['source'], row['target'], http.get('kind'), http.get('method')) ==
            ('HTTP/SBI', source, target, 'request', method) and uri.fullmatch(urlsplit(http['path']).path))


def sbi_responses(rows, start, status):
    stream = http2_stream(start)
    if stream is None:
        return []
    return [row for row in rows if row['stepNumber'] > start['stepNumber']
            and (row['source'], row['target']) == (start['target'], start['source'])
            and row['capture'].get('http') == dict(start['capture']['http'], kind='response', status=status)
            and http2_stream(row) == stream]


def subscription_lookup(rule, rows, supi, outcome):
    resource, repository, inner_status, field, anchor = SUBSCRIPTION_LOOKUP_TYPES[rule['event']]
    subscriber = re.escape(supi)
    outer_uri = re.compile(r'/nudm-sdm/v\d+/' + subscriber + '/' + resource)
    inner_uri = re.compile(r'/nudr-dr/v\d+/subscription-data/' + subscriber + repository)
    outer = [row for row in rows if sbi_request(row, 'AMF', 'UDM', 'GET', outer_uri)]
    if not outer:
        if outcome == 'registration reject':
            return 'not-reached', 'Registration Reject without this AMF lookup', {}
        return 'needs-evidence', 'No matching AMF lookup in the registration phase', {}
    candidate_ids = [row['id'] for row in outer]
    if len(outer) != 1:
        return 'ambiguous', 'Multiple same-subscriber AMF lookup requests in this phase', {'candidateIds': candidate_ids}
    request, = outer
    replies = sbi_responses(rows, request, '200')
    if len(replies) != 1:
        return ('ambiguous' if replies else 'needs-evidence'), 'AMF lookup lacks a unique paired HTTP 200', {
            'candidateIds': candidate_ids,
        }
    reply, = replies
    between = [row for row in rows if request['stepNumber'] < row['stepNumber'] < reply['stepNumber']]
    inner = [row for row in between if sbi_request(row, 'UDM', 'UDR', 'GET', inner_uri)]
    if len(inner) != 1:
        return ('ambiguous' if inner else 'needs-evidence'), 'Nested same-subscriber UDR lookup is not unique', {
            'candidateIds': candidate_ids,
        }
    inner_request, = inner
    stored = sbi_responses(between, inner_request, inner_status)
    if len(stored) != 1:
        return ('ambiguous' if stored else 'needs-evidence'), 'UDR lookup lacks its unique paired reply', {
            'candidateIds': [request['id'], inner_request['id']],
        }
    inner_reply, = stored
    repository_field = json_fields(inner_reply, field)
    links = {'lookupStepIds': [row['id'] for row in (request, inner_request, inner_reply, reply)]}
    if anchor is None:
        if (not empty_json_body(reply) or len(repository_field) != 1
                or repository_field[0][1].get('value') != 'DATA_NOT_FOUND'):
            return 'needs-evidence', 'Empty AMF-visible SMF context and UDR DATA_NOT_FOUND are not both witnessed', {
                'candidateIds': links['lookupStepIds'],
            }
        return 'source-comparison', 'UDM receives UDR 404 while AMF receives HTTP 200 with empty SMF context', {
            **links, 'evidenceStepIds': [reply['id'], inner_reply['id']],
        }
    if len(repository_field) != 1 or len(json_fields(reply, field)) != 1:
        return 'needs-evidence', f'The two subscription replies do not both establish {field}', {
            'candidateIds': links['lookupStepIds'],
        }
    values = {}
    if rule['event'] == 'sms-subscription':
        subscribed = repository_field[0][1].get('value')
        if subscribed not in {'true', 'false'} or json_fields(reply, field)[0][1].get('value') != subscribed:
            return 'conflict', 'UDR and AMF-visible SMS subscription values do not agree', {
                'candidateIds': links['lookupStepIds'],
            }
        values['smsSubscribed'] = subscribed == 'true'
    return 'bound', 'Same-subscriber AMF lookup with a correlated nested UDR transaction', {
        **links, **values, 'evidenceStepIds': [request['id'], reply['id']],
        'placement': {'kind': 'node', 'participantId': rule['participant'], 'beforeStepId': links['lookupStepIds'][anchor]},
        **({'missingEvidence': ['AMF-local state before fetching subscription data']}
           if rule['event'] == 'access-mobility-subscription' else {}),
    }


def serving_registration_reply(rows, request):
    replies = [row for status in ('200', '201', '403') for row in sbi_responses(rows, request, status)]
    if len(replies) == 1:
        return replies[0], 'bound'
    return None, 'ambiguous' if replies else 'needs-evidence'


def serving_subscription_comparison(rule, rows, supi, requests, outcome):
    event = rule['event']
    if event.startswith('subscribed-nssai-'):
        uri = re.compile(r'/nudm-sdm/v\d+/' + re.escape(supi) + r'/nssai')
        lookups = [row['id'] for row in rows if sbi_request(row, 'AMF', 'UDM', 'GET', uri)]
        if lookups:
            return ('ambiguous' if len(lookups) > 1 else 'needs-evidence'), (
                'Separate subscribed NSSAI lookup requires review of this request and its own nested reply'
            ), {'candidateIds': lookups}
        if outcome == 'registration reject':
            return 'not-reached', 'Registration Reject without a separate subscribed NSSAI lookup', {}
        if outcome is None:
            return 'needs-evidence', 'Registration phase ending unavailable', {}
        return 'source-comparison', 'No separate subscribed NSSAI request in the observed registration', {}

    if len(requests) != 1:
        return ('ambiguous' if requests else 'needs-evidence'), 'Serving AMF registration request is not unique', {
            'candidateIds': [row['id'] for row in requests],
        }
    request, = requests
    reply, status = serving_registration_reply(rows, request)
    if reply is None:
        return status, 'Serving-registration reply is not uniquely witnessed', {'candidateIds': [request['id']]}
    outer = [request['id'], reply['id']]
    response_status = reply['capture']['http']['status']
    if event == 'serving-amf-registered':
        if response_status == '403':
            return 'not-applicable', 'Serving AMF registration request was refused', {'observedStepIds': outer}
        return 'bound', 'Serving AMF registration received a paired successful reply', {
            'placement': {'kind': 'node', 'participantId': rule['participant'], 'beforeStepId': request['id']},
            'evidenceStepIds': outer,
        }

    middle = [row for row in rows if request['stepNumber'] < row['stepNumber'] < reply['stepNumber']]
    uri = re.compile(r'/nudr-dr/v\d+/subscription-data/' + re.escape(supi) + r'/context-data/amf-3gpp-access')
    stored = [row for row in middle if sbi_request(row, 'UDM', 'UDR', 'GET', uri)]
    if event == 'old-serving-amf-read':
        return 'source-comparison', ('The local comparison of old and incoming registration data is not established'
                                     if stored else 'No read of the stored serving AMF registration in this transaction'), {
            'observedStepIds': [*outer, *(row['id'] for row in stored)],
            'missingEvidence': ['UDM compares the stored and incoming serving AMF registration'],
        }

    writes = [row for row in middle if sbi_request(row, 'UDM', 'UDR', 'PUT', uri)]
    if len(writes) > 1:
        return 'ambiguous', 'More than one nested serving registration write', {'candidateIds': [row['id'] for row in writes]}
    if not writes:
        return 'source-comparison', 'No serving registration write in this UECM transaction', {
            'observedStepIds': outer, 'registrationStatus': response_status,
        }
    write, = writes
    expected_write_status = {'201': '201', '200': '204'}.get(response_status)
    write_replies = sbi_responses(middle, write, expected_write_status) if expected_write_status else []
    if len(write_replies) != 1:
        return ('ambiguous' if write_replies else 'needs-evidence'), 'Nested UDR write lacks the reviewed reply', {
            'candidateIds': [write['id']],
        }
    written, = write_replies
    return 'source-comparison', 'The nested UDR write is witnessed. The local condition for writing is unverified.', {
        'observedStepIds': [request['id'], write['id'], written['id'], reply['id']],
        'registrationStatus': response_status, 'repositoryWriteStatus': written['capture']['http']['status'],
        'missingEvidence': ['UDM determines that the stored and incoming registration details differ'],
    }


def registration_authorization_decisions(rules, rows, callback):
    bindings = {}
    status = callback['status']
    failure = 'The authenticated serving registration was not uniquely bound'
    if status == 'bound':
        bindings, status, failure = authorization_nodes(rows, callback['targetStepIds'][0])
    for rule in rules['authorization_rules']:
        annotation = bindings.get(rule['event'])
        yield {'shape': rule['shape'], 'phase': rule['phase'], 'phaseWitnessIds': callback['phaseWitnessIds'],
               'status': 'bound' if annotation else status,
               'reason': 'Same-subscriber authorization exchange identifies the node interval' if annotation else failure,
               **(annotation or {})}


def authorization_nodes(rows, registration_id):
    registration, = [row for row in rows if row['id'] == registration_id]
    subscriber = urlsplit(registration['capture']['http']['path']).path.split('/')[3]
    reply, status = serving_registration_reply(rows, registration)
    if reply is None:
        return {}, status, 'The serving-registration reply was not uniquely bound'
    nested = [row for row in rows if not row.get('background')
              and registration['stepNumber'] < row['stepNumber'] < reply['stepNumber']]
    prefix = r'/nudr-dr/v\d+/subscription-data/' + re.escape(subscriber)
    resource = re.compile(prefix + r'/[^/]+/provisioned-data/am-data')
    requests = [row for row in nested if sbi_request(row, 'UDM', 'UDR', 'GET', resource)]
    pairs = [(request, response) for request in requests for response in sbi_responses(nested, request, '200')]
    if len(requests) != 1 or len(pairs) != 1:
        status = 'ambiguous' if len(requests) > 1 or len(pairs) > 1 else 'needs-evidence'
        return {}, status, 'The nested access-and-mobility subscription read was not uniquely bound'
    (query, subscription), = pairs

    def node(after, before):
        return {'placement': {'kind': 'node', 'participantId': 'UDM',
                              'afterStepId': after['id'], 'beforeStepId': before['id']}}

    bindings = {'rat-authorization-subscription-read': {
        **node(registration, query), 'evidenceStepIds': [query['id'], subscription['id']],
    }}
    write_resource = re.compile(prefix + r'/context-data/amf-3gpp-access')
    writes = [row for row in nested if sbi_request(row, 'UDM', 'UDR', 'PUT', write_resource)]
    if len(writes) > 1 or writes and writes[0]['stepNumber'] <= subscription['stepNumber']:
        return bindings, 'ambiguous' if len(writes) > 1 else 'conflict', 'The write bounding authorization is ambiguous or out of order'
    bindings['rat-authorization-decision-interval'] = node(subscription, writes[0] if writes else reply)
    return bindings, 'bound', ''


def discovery_request(row, requester, target, service, supi=None, instance=None):
    if not sbi_request(row, requester, 'NRF', 'GET', re.compile(r'/nnrf-disc/v\d+/nf-instances')):
        return False
    query = parse_qs(urlsplit(row['capture']['http']['path']).query, keep_blank_values=True)
    return (query.get('requester-nf-type') == [requester] and query.get('target-nf-type') == [target]
            and query.get('service-names') == [service] and query.get('supi') == ([supi] if supi else None)
            and query.get('target-nf-instance-id') == ([instance] if instance else None))


def registration_discovery_context(rules, rows, initial, security, limit, phase):
    windows = {'authentication': rows[initial + 1:security], 'registration': rows[security + 1:limit],
               'full': rows[initial + 1:limit]}
    uri = re.compile(r'/nnrf-disc/v\d+/nf-instances')
    for rule in rules:
        candidates = []
        for row in windows[rule['stage']]:
            if not sbi_request(row, rule['requester'], 'NRF', 'GET', uri):
                continue
            query = parse_qs(urlsplit(row['capture']['http']['path']).query, keep_blank_values=True)
            if rule['targetNf'] not in query.get('target-nf-type', []):
                continue
            services = query.get('service-names')
            if not services or rule['service'] in ','.join(services).split(','):
                candidates.append(row['id'])
        details = {'shape': rule['shape'], 'phase': rule['phase'], 'phaseWitnessIds': phase,
                   'sourceReference': rule['sourceReference']}
        if candidates:
            yield dict(details, status='needs-evidence', reason='Discovery query requires review of requester, service and reply',
                       candidateIds=candidates)
        else:
            yield dict(details, status='source-comparison', reason='No matching Discovery query in the observed source stage',
                       missingEvidence=['NF availability before the source discovery condition'])


def smsf_context_requests(rows, supi):
    subscriber = re.escape(supi)
    lookup = re.compile(rf'/nudm-sdm/v\d+/{subscriber}/ue-context-in-smsf-data')
    activation = re.compile(rf'/nsmsf-sms/v\d+/ue-contexts/{subscriber}')
    return ([row for row in rows if sbi_request(row, 'AMF', 'UDM', 'GET', lookup)],
            [row for row in rows if sbi_request(row, 'AMF', 'SMSF', 'PUT', activation)])


def smsf_setup_actions(rules, prior, active, supi, outcome, phase):
    rejected = outcome == 'registration reject'
    lookups, activations = smsf_context_requests(active, supi)
    creations = [(request, reply) for request in activations for reply in sbi_responses(active, request, '201')]
    setup_rows = active
    if not lookups and not creations and not rejected:
        status, _, witness = smsf_activation_range(prior, active, supi, rejected)
        if status == 'source-comparison':
            setup_rows = prior
            lookup_reply_id, create_id, created_id = witness['evidenceStepIds'][:3]
            lookups, activations = smsf_context_requests(prior, supi)
            creations = [(request, reply) for request in activations if request['id'] == create_id
                         for reply in sbi_responses(prior, request, '201') if reply['id'] == created_id]
            lookups = [request for request in lookups if any(
                reply['id'] == lookup_reply_id for reply in sbi_responses(prior, request, '200')
            )]

    def node(owner, evidence, *, before, after=None):
        placement = {'kind': 'node', 'participantId': owner, 'beforeStepId': before['id']}
        if after:
            placement['afterStepId'] = after['id']
        return {'placement': placement, 'evidenceStepIds': [row['id'] for row in evidence]}

    def pair(rows, source, target, method, path, status):
        matches = [row for row in rows if sbi_request(row, source, target, method, re.compile(path))]
        if len(matches) == 1:
            replies = sbi_responses(rows, matches[0], status)
            if len(replies) == 1:
                return matches[0], replies[0]
        return ()

    def between(left, right):
        return [row for row in setup_rows if left['stepNumber'] < row['stepNumber'] < right['stepNumber']]

    subscriber = re.escape(supi)
    repository = rf'/nudr-dr/v\d+/subscription-data/{subscriber}'
    bindings = {}
    ambiguous = len(lookups) > 1 or len(creations) > 1
    if not ambiguous and len(lookups) == 1:
        lookup, = lookups
        replies = sbi_responses(setup_rows, lookup, '200')
        if len(replies) == 1 and empty_json_body(replies[0]):
            empty, = replies
            lookup_rows = between(lookup, empty)
            misses = [pair(lookup_rows, 'UDM', 'UDR', 'GET', repository + '/context-data/' + resource, '404')
                      for resource in ('smsf-3gpp-access', 'smsf-non-3gpp-access')]
            if all(misses) and all([leaf.get('value') for _, leaf in json_fields(miss, 'cause')] == ['DATA_NOT_FOUND']
                                   for _, miss in misses):
                denial_replies = sorted((miss for _, miss in misses), key=lambda row: row['stepNumber'])
                bindings['smsf-context-empty'] = node('AMF', [lookup, *denial_replies, empty], before=lookup)
                if len(creations) == 1:
                    create, created = creations[0]
                    discovery = [row for row in between(empty, create)
                                 if discovery_request(row, 'AMF', 'SMSF', 'nsmsf-sms')]
                    if len(discovery) == 1 and len(sbi_responses(between(empty, create), discovery[0], '200')) == 1:
                        bindings['smsf-activation-request'] = node('AMF', creations[0], before=discovery[0], after=empty)

    if 'smsf-activation-request' in bindings:
        setup = between(create, created)
        registration = pair(setup, 'SMSF', 'UDM', 'PUT', rf'/nudm-uecm/v\d+/{subscriber}/registrations/smsf-3gpp-access', '201')
        if registration:
            start, finish = registration
            bindings['smsf-serving-registration'] = node('SMSF', registration, before=start)
            storage = pair(between(start, finish), 'UDM', 'UDR', 'PUT', repository + '/context-data/smsf-3gpp-access', '201')
            if storage:
                intended, stored, confirmed, reported = map(decoded_json_payload, (start, *storage, finish))
                if (isinstance(intended, dict) and isinstance(stored, dict) and stored == confirmed == reported
                        and all(intended.get(key) and intended[key] == stored.get(key)
                                for key in ('smsfInstanceId', 'plmnId', 'smsfMAPAddress'))):
                    bindings['smsf-serving-storage'] = node('UDR', storage, before=storage[1])
                    bindings['smsf-storage-source-comparison'] = {'evidenceStepIds': [row['id'] for row in storage]}
            management = pair(between(finish, created), 'SMSF', 'UDM', 'GET', rf'/nudm-sdm/v\d+/{subscriber}/sms-mng-data', '200')
            if management:
                outer, reply = management
                inner = pair(between(outer, reply), 'UDM', 'UDR', 'GET', repository + r'/\d{5,6}/provisioned-data/sms-mng-data', '200')
                labels = ('moSmsSubscribed', 'mtSmsSubscribed', 'moSmsBarringAll', 'mtSmsBarringAll',
                          'moSmsBarringRoaming', 'mtSmsBarringRoaming')
                if inner:
                    query, data = inner
                    payload = decoded_json_payload(data)
                    if payload and payload == decoded_json_payload(reply) and all(
                        payload.get(label) in ('true', 'false') for label in labels
                    ):
                        bindings['smsf-management-request'] = node('UDM', (outer, query), before=query)
                        bindings['smsf-management-reply'] = node('UDR', (data, reply), after=query, before=data)
                        bindings['smsf-management-reply']['lookupStepIds'] = [row['id'] for row in (outer, query, data, reply)]

    for rule in rules:
        event = rule['event']
        binding = bindings.get(event)
        if binding:
            status = 'bound' if rule['target'] == 'node' else 'source-comparison'
            reason = 'Correlated empty lookup and first SMSF setup transactions' if event != 'smsf-context-empty' else (
                'Paired empty AMF context reply and two nested UDR DATA_NOT_FOUND replies'
            )
        elif not lookups and not activations and rejected:
            status, reason = 'not-reached', 'Registration rejected before an SMSF setup was observed'
        else:
            status = 'ambiguous' if ambiguous else 'needs-evidence'
            reason = 'The first SMSF setup action and its enclosing transaction could not both be established'
        yield {'shape': rule['shape'], 'phase': rule['phase'], 'phaseWitnessIds': phase, 'status': status, 'reason': reason,
               **({'setupOccurrence': 'current-registration' if setup_rows is active else 'earlier-setup'} if binding else {}),
               **(binding or {})}


def matches_sms_activation_variant(window, supi, activation, activation_reply):
    """Verify every member of the reviewed first-activation exchange."""
    subscriber = re.escape(supi)
    amf = [leaf.get('value') for _, leaf in json_fields(activation, 'amfId')]
    if len(amf) != 1 or not amf[0]:
        return False

    def operation(source, target, method, path, status, children=()):
        uri = re.compile(path)
        return (lambda row: bool(sbi_request(row, source, target, method, uri))), status, children

    def discover(requester, target, service, identity=None, instance=None):
        return (lambda row: discovery_request(row, requester, target, service, identity, instance)), '200', ()

    identity = operation('UDM', 'UDR', 'GET', rf'/nudr-dr/v\d+/subscription-data/{subscriber}/identity-data', '200')
    management = operation('UDM', 'UDR', 'GET',
                           rf'/nudr-dr/v\d+/subscription-data/{subscriber}/\d{{5,6}}/provisioned-data/sms-mng-data', '200')
    storage = operation('UDM', 'UDR', 'PUT', rf'/nudr-dr/v\d+/subscription-data/{subscriber}/context-data/smsf-3gpp-access', '201')
    def repository_subscription(row):
        return (sbi_request(row, 'UDM', 'UDR', 'POST', re.compile(r'/nudr-dr/v\d+/subscription-data/subs-to-notify'))
                and [leaf.get('value') for _, leaf in json_fields(row, 'ueId')] == [supi])
    nested = (
        discover('SMSF', 'UDM', 'nudm-uecm', supi),
        operation('SMSF', 'UDM', 'PUT', rf'/nudm-uecm/v\d+/{subscriber}/registrations/smsf-3gpp-access',
                  '201', (identity, management, storage)),
        discover('SMSF', 'UDM', 'nudm-sdm', supi),
        operation('SMSF', 'UDM', 'GET', rf'/nudm-sdm/v\d+/{subscriber}/sms-mng-data', '200', (identity, management)),
        discover('SMSF', 'AMF', 'namf-comm', instance=amf[0]),
        discover('SMSF', 'AMF', 'namf-mt', instance=amf[0]),
        discover('SMSF', 'UDM', 'nudm-sdm', supi),
        operation('SMSF', 'UDM', 'POST', rf'/nudm-sdm/v\d+/{subscriber}/sdm-subscriptions', '201',
                  ((repository_subscription, '201', ()),)),
    )
    transactions = (discover('AMF', 'SMSF', 'nsmsf-sms'), (lambda row: row is activation, '201', nested))
    members = iter(window)
    streams = set()

    def consume(exchanges):
        for predicate, status, children in exchanges:
            request = next(members, None)
            if request is None or not predicate(request):
                return False
            stream = http2_stream(request)
            if stream is None or stream in streams:
                return False
            streams.add(stream)
            if not consume(children):
                return False
            reply = next(members, None)
            if reply is None or not sbi_responses([reply], request, status):
                return False
        return True

    return bool(window) and window[-1] is activation_reply and consume(transactions) and next(members, None) is None


def smsf_activation_range(prior, active, supi, rejected):
    def transactions(rows, requests, status):
        return [(row, reply) for row in requests for reply in sbi_responses(rows, row, status)]

    def lookup_and_creation(rows):
        lookups, activations = smsf_context_requests(rows, supi)
        return transactions(rows, lookups, '200'), transactions(rows, activations, '201')

    if rejected:
        return 'not-reached', 'registration rejected before the reviewed activation stage', {}
    lookups, creations = lookup_and_creation(active)
    if len(lookups) > 1 or len(creations) > 1:
        return 'ambiguous', 'multiple context lookups or creations in the current registration', {}
    if not creations:
        prior_lookups, prior_creations = lookup_and_creation(prior)
        _, updates = smsf_context_requests(active, supi)
        retained = transactions(active, updates, '204')
        if len(prior_lookups) == len(prior_creations) == len(retained) == 1 and not lookups:
            _, empty_reply = prior_lookups[0]
            create, created = prior_creations[0]
            update, updated = retained[0]
            if empty_json_body(empty_reply) and prior.index(empty_reply) < prior.index(create) and (
                http2_stream(create) != http2_stream(update)
                and create['capture']['http']['path'] == update['capture']['http']['path']
                and all(create['capture'].get(key) and create['capture'][key] == update['capture'].get(key)
                        for key in ('dstIp', 'dstPort'))
            ):
                return 'source-comparison', 'earlier creation and current retained-context update', {
                    'evidenceStepIds': [row['id'] for row in (empty_reply, create, created, update, updated)],
                }
    if not lookups or not creations:
        return 'needs-evidence', 'current empty lookup or first SMSF creation is missing', {}
    _, lookup_reply = lookups[0]
    create, created = creations[0]
    lookup_index, creation_index = active.index(lookup_reply), active.index(create)
    if lookup_index >= creation_index or not empty_json_body(lookup_reply):
        return 'needs-evidence', 'creation does not follow an observed empty SMSF lookup', {}
    window = active[lookup_index + 1:active.index(created) + 1]
    if not matches_sms_activation_variant(window, supi, create, created) or (
        [row['stepNumber'] for row in window] != list(range(window[0]['stepNumber'], window[0]['stepNumber'] + len(window)))
    ):
        return 'needs-evidence', 'first activation members do not match the reviewed complete exchange', {}
    return 'bound', 'current empty lookup followed by the exact first-activation range', {
        'targetStepIds': [row['id'] for row in window],
        'evidenceStepIds': [row['id'] for row in (lookup_reply, create, created)],
    }


def smsf_setup_discovery(rule, rows, supi, rejected):
    def requests(window, source, target, method, path):
        uri = re.compile(path)
        return [row for row in window if sbi_request(row, source, target, method, uri)]

    subscriber = re.escape(supi)
    activations = requests(rows, 'AMF', 'SMSF', 'PUT', rf'/nsmsf-sms/v\d+/ue-contexts/{subscriber}')
    setups = [(request, reply) for request in activations for reply in sbi_responses(rows, request, '201')]
    if len(setups) != 1:
        if not setups and not activations and rejected:
            return 'not-reached', 'registration rejected before any observed SMSF setup', {}
        return ('ambiguous' if setups else 'needs-evidence'), 'first SMSF creation was not uniquely witnessed', {}
    start, end = setups[0]
    setup = rows[rows.index(start) + 1:rows.index(end)]
    stage = rule['discoveryStage']
    if stage == 'before-activation':
        earlier = rows[:rows.index(start)]
        lookups = requests(earlier, 'AMF', 'UDM', 'GET', rf'/nudm-sdm/v\d+/{subscriber}/ue-context-in-smsf-data')
        boundaries = [reply for lookup in lookups for reply in sbi_responses(earlier, lookup, '200')]
        if len(boundaries) != 1:
            return ('ambiguous' if boundaries else 'needs-evidence'), 'preceding SMSF lookup was not uniquely witnessed', {}
        left, = boundaries
        right = start
    else:
        registrations = requests(setup, 'SMSF', 'UDM', 'PUT', rf'/nudm-uecm/v\d+/{subscriber}/registrations/smsf-3gpp-access')
        if len(registrations) != 1:
            return ('ambiguous' if registrations else 'needs-evidence'), 'SMSF registration in UDM was not uniquely witnessed', {}
        registration, = registrations
        left, right = start, registration
        if stage == 'before-sms-management-read':
            replies = sbi_responses(setup, registration, '201')
            reads = requests(setup, 'SMSF', 'UDM', 'GET', rf'/nudm-sdm/v\d+/{subscriber}/sms-mng-data')
            if len(replies) != 1 or len(reads) != 1:
                return ('ambiguous' if max(len(replies), len(reads)) > 1 else 'needs-evidence'), 'UDM registration reply or management read is not unique', {}
            left, = replies
            right, = reads
    window = rows[rows.index(left) + 1:rows.index(right)]
    requester = rule['requester']
    queries = []
    for row in requests(window, requester, 'NRF', 'GET', r'/nnrf-disc/v\d+/nf-instances'):
        query = parse_qs(urlsplit(row['capture']['http']['path']).query, keep_blank_values=True)
        if (query.get('requester-nf-type') == [requester] and query.get('target-nf-type') == [rule['targetNf']]
                and query.get('service-names') == [rule['service']]
                and (requester == 'AMF' and 'supi' not in query or query.get('supi') == [supi])):
            queries.append(row)
    details = {'setupStepIds': [start['id'], end['id']], 'boundaryStepIds': [left['id'], right['id']]}
    if len(queries) != 1:
        return ('ambiguous' if queries else 'needs-evidence'), 'Discovery query was not uniquely witnessed in the setup stage', details
    query, = queries
    matches = sbi_responses(window, query, '200')
    if len(matches) != 1:
        return ('ambiguous' if matches else 'needs-evidence'), 'Discovery response was not uniquely correlated', details
    reply, = matches
    return 'bound', 'Discovery request and response match the bounded SMSF setup stage', {
        **details, 'targetStepIds': [query['id'], reply['id']],
    }


def subscription_range(rule, rows, supi, rejected):
    """Resolve the reviewed consolidated AMF subscription variant."""
    outer_uri = re.compile(r'/nudm-sdm/v\d+/' + re.escape(supi) + r'/sdm-subscriptions')
    inner_uri = re.compile(r'/nudr-dr/v\d+/subscription-data/subs-to-notify')

    def resources(row):
        fields = json_fields(row, 'monitoredResourceUris')
        if len(fields) != 1:
            return ()
        return tuple(child.get('value') for child in fields[0][1].get('children', ()))

    outer = [row for row in rows if sbi_request(row, 'AMF', 'UDM', 'POST', outer_uri)]
    if not outer:
        if rejected:
            return 'not-reached', 'registration ended before a subscription was observed', {}
        return 'needs-evidence', 'no matching AMF subscription was observed', {}
    if len(outer) != 1:
        return 'ambiguous', 'multiple serving subscriber subscription requests', {'candidateIds': [row['id'] for row in outer]}
    start = outer[0]
    candidates = {'candidateIds': [start['id']]}
    monitored = resources(start)
    paths = [urlsplit(uri).path for uri in monitored if isinstance(uri, str)]
    prefix = urlsplit(start['capture']['http']['path']).path.rsplit('/', 1)[0]
    if len(paths) != len(rule['resources']) or set(paths) != {f'{prefix}/{resource}' for resource in rule['resources']}:
        return 'needs-evidence', 'subscription request does not establish the four reviewed resources', candidates
    replies = sbi_responses(rows, start, '201')
    if len(replies) != 1:
        return ('ambiguous' if replies else 'needs-evidence'), 'AMF subscription response is not uniquely witnessed', candidates
    finish = replies[0]
    window = rows[rows.index(start):rows.index(finish) + 1]
    inner = [row for row in window if sbi_request(row, 'UDM', 'UDR', 'POST', inner_uri) and resources(row) == monitored]
    if len(inner) != 1:
        return ('ambiguous' if inner else 'needs-evidence'), 'repository subscription is not uniquely witnessed', candidates
    stored = sbi_responses(window, inner[0], '201')
    if len(stored) != 1:
        return ('ambiguous' if stored else 'needs-evidence'), 'repository subscription response is not uniquely witnessed', candidates
    members = [start, inner[0], stored[0], finish]
    if (window != members or resources(finish) != monitored or resources(stored[0]) != monitored
            or [row['stepNumber'] for row in members] != list(range(start['stepNumber'], start['stepNumber'] + 4))):
        return 'needs-evidence', 'nested exchange is not an exact continuous four-message range', candidates
    return 'bound', 'two correlated nested HTTP/2 transactions with the four monitored resources', {
        'targetStepIds': [row['id'] for row in members],
    }


def recovery_prerequisites(prior, active, supi, rejected):
    subscriber = re.escape(supi)
    resources = (
        ('earlierSmsfLookup', prior, 'AMF', 'UDM', 'GET', rf'/nudm-sdm/v\d+/{subscriber}/ue-context-in-smsf-data', '200'),
        ('currentSmsfLookup', active, 'AMF', 'UDM', 'GET', rf'/nudm-sdm/v\d+/{subscriber}/ue-context-in-smsf-data', '200'),
        ('priorDeliveryFailure', prior, 'SMSF', 'AMF', 'PUT', rf'/namf-mt/v\d+/ue-contexts/{subscriber}/ue-reachind', '504'),
        ('priorReachabilitySubscription', prior, 'UDM', 'AMF', 'POST', r'/namf-evts/v\d+/subscriptions', '201'),
        ('currentSmsfUpdate', active, 'AMF', 'SMSF', 'PUT', rf'/nsmsf-sms/v\d+/ue-contexts/{subscriber}', '204'),
    )
    observations = {}
    for fact, rows, sender, receiver, method, uri, status in resources:
        matches = []
        route = re.compile(uri)
        for row in rows:
            if not sbi_request(row, sender, receiver, method, route):
                continue
            for reply in sbi_responses(rows, row, status):
                if fact == 'priorDeliveryFailure' and [node.get('value') for _, node in json_fields(reply, 'cause')] != ['UE_NOT_RESPONDING']:
                    continue
                if fact == 'priorReachabilitySubscription':
                    fields = json_fields(reply, 'subscription')
                    if len(fields) != 1:
                        continue
                    body = list(walk_fields(fields[0][1].get('children', [])))
                    if ([node.get('value') for node in body if node['label'] == 'supi'] != [supi]
                            or 'REACHABILITY_REPORT' not in {node.get('value') for node in body if node['label'] == 'type'}):
                        continue
                state = 'observed'
                if 'Lookup' in fact:
                    capture = reply['capture']
                    roots = [node for node in capture['fields'] if node['label'] == 'JSON payload'
                             and node['id'] in capture['readingFieldIds']]
                    if len(roots) != 1:
                        continue
                    state = 'empty' if not roots[0].get('children') else 'body-present'
                matches.append({'state': state, 'stepIds': [row['id'], reply['id']]})
        if len(matches) == 1:
            observations[fact] = matches[0]
        elif matches:
            return 'ambiguous', f'multiple {fact} transactions', {'observations': observations, 'candidates': matches}
    details = {'observations': observations}
    if rejected and 'currentSmsfLookup' not in observations and 'currentSmsfUpdate' not in observations:
        return 'not-reached', 'registration rejected before an SMSF recovery exchange was observed', details
    if observations.get('currentSmsfLookup', {}).get('state') == 'empty':
        return 'not-applicable', 'current-phase lookup returned an empty SMSF context', details
    details['missingEvidence'] = ['AMF-local URRP-AMF flag at entry', 'exact recovery range members']
    for fact, evidence in (
        ('priorDeliveryFailure', 'failed MT-SMS delivery for the same SUPI'),
        ('priorReachabilitySubscription', 'prior UDM EventExposure subscription'),
    ):
        if fact not in observations:
            details['missingEvidence'].append(evidence)
    if observations.get('currentSmsfLookup', {}).get('state') != 'body-present':
        details['missingEvidence'].insert(0, 'nonempty SMSF context lookup in this phase')
    else:
        details['missingEvidence'].insert(0, 'typed SMSF context in the current lookup response')
    return 'needs-evidence', 'recovery range prerequisites remain unverified', details


def recovery_action_comparisons(rules, rows, supi, outcome, prerequisites, upper_boundary):
    by_id = {row['id']: row for row in rows}
    observations = prerequisites.get('observations', {})
    missing = {'amf-local-reachability-flag': ['AMF clears its local URRP-AMF flag'],
               'udm-local-reachability-flags': ['UDM clears its local flags, including MNRF']}
    bindings = {}

    def field_values(fields, label):
        return [leaf.get('value') for leaf in walk_fields(fields) if leaf['label'] == label]

    def body_values(row, label):
        return field_values(json_payload_roots(row), label)

    def pair(rows, source, target, method, resource, status):
        found = [row for row in rows if sbi_request(row, source, target, method, resource)]
        if len(found) == 1:
            replies = sbi_responses(rows, found[0], status)
            if len(replies) == 1:
                return found[0], replies[0]
        return ()

    def notify_exchange():
        if not (observations.keys() >= {'priorReachabilitySubscription', 'currentSmsfUpdate'} and upper_boundary is not None):
            return [], []
        registered = by_id[observations['priorReachabilitySubscription']['stepIds'][1]]
        updated = by_id[observations['currentSmsfUpdate']['stepIds'][1]]
        callback = body_values(registered, 'eventNotifyUri')
        correlation = body_values(registered, 'notifyCorrelationId')
        if len(callback) != 1 or not callback[0] or len(correlation) != 1 or not correlation[0]:
            return [], []
        current = [row for row in rows if updated['stepNumber'] < row['stepNumber'] < upper_boundary]
        notify = pair(current, 'AMF', 'UDM', 'POST', re.compile(re.escape(urlsplit(callback[0]).path)), '204')
        if (notify and body_values(notify[0], 'notifyCorrelationId') == correlation
                and body_values(notify[0], 'supi') == [supi]
                and body_values(notify[0], 'type') == ['REACHABILITY_REPORT']
                and body_values(notify[0], 'reachability') == ['REACHABLE']):
            return [registered, updated, *notify], current
        return [], []

    def alert_exchange(registered, notify, current):
        gpsi = body_values(notify[0], 'gpsi')
        if len(gpsi) != 1 or not isinstance(gpsi[0], str) or not re.fullmatch(r'msisdn-\d+', gpsi[0]):
            return []
        resource = re.compile(r'/nudm-ee/v\d+/' + re.escape(gpsi[0]) + '/ee-subscriptions')
        subscribed = [row for row in rows if row['stepNumber'] < registered['stepNumber']
                      and sbi_request(row, 'HSS', 'UDM', 'POST', resource)]
        if len(subscribed) != 1 or len(sbi_responses(rows, subscribed[0], '201')) != 1:
            return []
        hss_subscription, = subscribed
        callback = body_values(hss_subscription, 'callbackReference')
        time = body_values(notify[0], 'timeStamp')
        if len(callback) != 1 or not callback[0] or len(time) != 1 or not time[0]:
            return []
        after_notify = [row for row in current if row['stepNumber'] > notify[0]['stepNumber']]
        bridge = pair(after_notify, 'UDM', 'HSS', 'POST', re.compile(re.escape(urlsplit(callback[0]).path)), '204')
        if not bridge or body_values(bridge[0], 'timeStamp') != time:
            return []
        inside = [row for row in current if bridge[0]['stepNumber'] < row['stepNumber'] < bridge[1]['stepNumber']]
        uri = re.compile(r'/nudr-dr/v\d+/subscription-data/' + re.escape(supi) + '/context-data/amf-3gpp-access')
        patch = pair(inside, 'UDM', 'UDR', 'PATCH', uri, '204')
        alerts = [row for row in inside if (row['source'], row['target'], row['protocol'], row['messageName'])
                  == ('HSS', 'SC', 'MAP', 'AlertSC')]
        if not patch or len(alerts) != 1 or patch[1]['stepNumber'] >= alerts[0]['stepNumber']:
            return []
        roots = json_payload_roots(patch[0])
        entries = roots[0].get('children', []) if len(roots) == 1 else []
        operations = [(field_values([entry], 'op'), field_values([entry], 'path'), field_values([entry], 'value'))
                      for entry in entries]
        if operations != [(['add'], ['/urrpIndicator'], ['false']), (['remove'], ['/amfEeSubscriptionId'], [])]:
            return []
        return [hss_subscription, *notify, bridge[0], *patch, alerts[0], bridge[1]]

    notify, current = notify_exchange()
    if notify:
        bindings['amf-local-reachability-flag'] = notify
        bindings['udm-local-reachability-flags'] = alert_exchange(notify[0], notify[2:], current)

    for rule in rules:
        event = rule['event']
        evidence = bindings.get(event)
        decision = {'shape': rule['shape'], 'phase': rule['phase'], 'phaseWitnessIds': prerequisites['phaseWitnessIds']}
        if evidence:
            decision.update(status='source-comparison', reason='Correlated recovery exchanges leave the local flag action unobserved',
                            observedStepIds=[row['id'] for row in evidence], missingEvidence=missing[event])
        elif prerequisites['status'] == 'not-applicable' or outcome == 'registration reject':
            decision.update(status=prerequisites['status'] if outcome != 'registration reject' else 'not-reached',
                            reason=prerequisites['reason'])
        else:
            decision.update(status='needs-evidence', reason='The same-subscriber recovery exchange was not established',
                            missingEvidence=missing[event])
        yield decision


def sms_result_fields(nodes, label, parents=()):
    for node in nodes:
        path = (*parents, node)
        if (len(path) >= 2 and path[-2]['label'] == '5GS registration result'
                and re.fullmatch(r'\.* [01]\.\.\. = ' + re.escape(label) + r': (?:Not )?Allowed', node['label'])):
            yield path
        yield from sms_result_fields(node.get('children', []), label, path)


def nas_field_paths(row, message, label):
    """Find a field in one decoded NAS message occurrence, including an embedded request."""
    capture = row['capture']
    roots = [root for root in capture['fields'] if root['id'] in capture['readingFieldIds']]
    scopes = []

    def visit(nodes, parents=()):
        for node in nodes:
            path = (*parents, node)
            children = node.get('children', [])
            if (node['label'] == 'Plain NAS 5GS Message' and any(child['label'].casefold().startswith(
                    'message type: ' + message + ' (') for child in children)):
                scopes.append(path)
            visit(children, path)

    def fields(nodes, parents):
        for node in nodes:
            if node['label'] == 'Plain NAS 5GS Message':
                continue
            path = (*parents, node)
            if label(node):
                yield path
            yield from fields(node.get('children', []), path)

    visit(roots)
    if len(scopes) != 1:
        return None
    scope, = scopes
    return list(fields(scope[-1].get('children', []), scope))


def nas_source_comparisons(rules, initial, security, result, phase, identity_requests):
    request_name = 'registration request'

    def exact(label):
        return lambda node: node['label'] == label

    initial_nssai = nas_field_paths(initial, request_name, exact('NSSAI - Requested NSSAI'))
    repeated_nssai = nas_field_paths(security, request_name, exact('NSSAI - Requested NSSAI'))
    scheme = nas_field_paths(initial, request_name, lambda node: ' = Protection scheme Id: ' in node['label'])
    first, repeated = initial['id'], security['id']
    for rule in rules:
        witness = {'shape': rule['shape'], 'phase': rule['phase'], 'phaseWitnessIds': phase}
        event = rule['event']
        if event == 'first-suci':
            if rule.get('checkIdentityRequest') and identity_requests:
                yield dict(witness, status='needs-evidence', reason='An Identity Request needs its own source-condition review',
                           candidateIds=identity_requests)
            elif scheme and len(scheme) == 1 and str(scheme[0][-1].get('value')) in {'0', '1', '2'}:
                yield dict(witness, status='source-comparison', reason='SUCI scheme decoded in the first Registration Request',
                           observedStepIds=[first], observedFieldPath=[node['id'] for node in scheme[0]],
                           observedScheme=str(scheme[0][-1]['value']),
                           **({'missingEvidence': rule['localEvidence']} if 'localEvidence' in rule else {}))
            else:
                yield dict(witness, status='needs-evidence', reason='First Registration Request has no unique SUCI scheme')
        elif event in {'initial-or-repeated-requested-nssai', 'slice-selection-policy'}:
            if (initial_nssai is None or repeated_nssai is None
                    or max(len(initial_nssai), len(repeated_nssai)) > 1):
                yield dict(witness, status='needs-evidence', reason='The two Registration Request NAS scopes are not uniquely decoded')
                continue
            if repeated_nssai and not any(node['label'] == 'NAS message container' for node in repeated_nssai[0][:-1]):
                yield dict(witness, status='needs-evidence', reason='Repeated request is outside the Security Mode Complete NAS container')
                continue
            details = {'observedStepIds': [first, repeated], 'initialRequestedNssai': bool(initial_nssai),
                       'repeatedRequestedNssai': bool(repeated_nssai)}
            if event == 'slice-selection-policy':
                details['missingEvidence'] = ['AMF-local subscription and tracking-area selection decision']
            yield dict(witness, status='source-comparison', reason='First and protected Registration Request are distinct NAS occurrences',
                       **details)
        elif result is None:
            yield dict(witness, status='needs-evidence', reason='The registration result is unavailable')
        elif result[2] == 'registration reject':
            yield dict(witness, status='not-reached', reason='Registration Reject precedes the Accept field',
                       observedStepIds=[result[1]['id']])
        else:
            row = result[1]
            allowed = nas_field_paths(row, 'registration accept', exact('NSSAI - Allowed NSSAI'))
            field = ('NSSAI - Configured NSSAI' if event == 'configured-nssai-alternative' else 'Rejected NSSAI')
            alternatives = nas_field_paths(row, 'registration accept', lambda node: node['label'] in {field, 'NSSAI - ' + field})
            if allowed is None or alternatives is None or len(allowed) > 1 or len(alternatives) > 1:
                yield dict(witness, status='needs-evidence', reason='The Accept field occurrences could not be established')
            else:
                yield dict(witness, status='source-comparison', reason='Slice fields in the correlated NAS Registration Accept',
                           observedStepIds=[row['id']], allowedNssai=bool(allowed), sourceAlternativeField=bool(alternatives))


def registration_context_comparisons(rules, rows, decisions, ending_id, ngap_context):
    """Compare source-only branches and the ending against this recording's owner evidence."""
    rows = [row for row in rows if not row.get('background')]
    by_id = {row['id']: row for row in rows}
    callback = decisions['2006']
    phase = callback['phaseWitnessIds']
    security_id = phase[-1] if len(phase) == 3 else None
    selected_ending = by_id.get(ending_id)
    after_security = rows[rows.index(by_id[security_id]) + 1:] if security_id in by_id else []
    context = ngap_context(by_id[security_id]) if security_id in by_id else None

    def n2(row, name, source, target):
        return (row['protocol'], row['messageName'], row['source'], row['target']) == ('NGAP', name, source, target)

    def nas_name(row):
        decoded = row['capture'].get('decodedNas', {})
        return decoded.get('messageName', '').casefold() if decoded.get('decodeStatus') == 'decoded' else ''

    def owned(row):
        try:
            return context is not None and ngap_context(row) == context
        except ValueError:
            return False

    def first_context_results():
        return [row for row in after_security if row['protocol'] == 'NGAP'
                and (row['source'], row['target']) == ('AMF', 'gNB')
                and nas_name(row) in {'registration accept', 'registration reject'} and owned(row)]

    def actual_ending():
        results = first_context_results()
        if len(results) != 1 or selected_ending is None or not owned(selected_ending):
            return None, []
        result, = results
        tail = after_security[after_security.index(result) + 1:]
        complete = [row for row in tail if n2(row, 'UplinkNASTransport', 'gNB', 'AMF')
                    and nas_name(row) == 'registration complete' and owned(row)]
        deregistration = [row for row in tail if n2(row, 'UplinkNASTransport', 'gNB', 'AMF')
                          and nas_name(row) == 'deregistration request (ue originating)' and owned(row)]
        if selected_ending in complete and len(complete) == 1:
            return 'registration-complete', [selected_ending['id']]
        if not n2(selected_ending, 'UEContextReleaseComplete', 'gNB', 'AMF'):
            return None, []
        if nas_name(result) == 'registration reject':
            return 'rejected-and-released', [result['id'], ending_id]
        if len(complete) != 1 or len(deregistration) != 1:
            return None, []
        completed, = complete
        deregistered, = deregistration
        if not completed['stepNumber'] < deregistered['stepNumber'] < selected_ending['stepNumber']:
            return None, []
        recovery = decisions['1754']
        if recovery['status'] == 'source-comparison':
            successes = [row for row in rows if (row['protocol'], row['source'], row['target'], row['messageName'])
                         == ('MAP', 'SMSF', 'SC', 'MT-ForwardSM succeeded')
                         and completed['stepNumber'] < row['stepNumber'] < deregistered['stepNumber']]
            if len(successes) != 1:
                return None, []
            return 'sms-delivered-then-released', [deregistered['id'], ending_id]
        return 'registered-then-deregistered', [completed['id'], deregistered['id'], ending_id]

    def result(status, reason, **details):
        return {'status': status, 'reason': reason, **details}

    def with_candidates(candidates, reason, absence):
        return (result('needs-evidence', reason, candidateIds=[row['id'] for row in candidates]) if candidates
                else result('source-comparison', absence))

    def path_for(row):
        return urlsplit(row['capture'].get('http', {}).get('path', '')).path

    comparisons = {}
    if callback['status'] != 'bound' or context is None:
        for rule in rules:
            yield {'shape': rule['shape'], 'phase': rule['phase'], 'phaseWitnessIds': phase,
                   **result('needs-evidence', 'The authenticated registration phase is unavailable')}
        return
    results = first_context_results()
    outcome_ids = [row['id'] for row in results]
    comparisons['authentication-data-unavailable'] = result(
        'source-comparison', 'Successful AKA and NAS security completion rule out this authentication failure',
        observedStepIds=list(dict.fromkeys([*phase, *outcome_ids])),
    )
    equipment = [row for row in after_security if {'5G-EIR', '5G_EIR', 'EIR'} & {row['source'], row['target']}
                 or path_for(row).startswith('/n5g-eir-eic/')]
    comparisons['equipment-check'] = with_candidates(equipment, 'Equipment identity exchange requires its own outcome review',
                                                     'No matching 5G-EIR exchange in the registration recording')
    comparisons['old-amf-deregistration'] = result(
        'source-comparison', 'Serving registration does not establish the old-AMF comparison or its deregistration',
        observedStepIds=decisions['3003'].get('observedStepIds', []),
        missingEvidence=['old and incoming AMF ID and callback URI, and deregistration to the old AMF'],
    )
    authorization = decisions['1439']
    if authorization['status'] == 'bound':
        reply = by_id[authorization['evidenceStepIds'][-1]]
        observed = [field for field in ('subscribedUeAmbr', 'subscribedPeriodicRegTimer', 'ueUsageType') if json_fields(reply, field)]
        comparisons['am-data-reply'] = result('source-comparison', 'Observed fields in the authorization UDR reply',
                                             observedStepIds=[reply['id']], observedFields=observed)
    am_data = decisions['1399']
    comparisons['amf-local-context-store'] = result(
        'source-comparison', 'The recording does not expose the AMF local context write',
        observedStepIds=am_data.get('evidenceStepIds', [])[-1:], missingEvidence=['AMF local UE context write'],
    )
    auth_vector = decisions['1237']
    if auth_vector['status'] == 'bound':
        comparisons['colocated-udm-selection'] = result(
            'source-comparison', 'AUSF-to-UDM authentication is observed; NF colocation and selection remain unverified',
            observedStepIds=auth_vector['evidenceStepIds'], missingEvidence=['colocation and selection policy'],
        )
    cancellation = [row for row in rows if re.search(r'cancel[ -]?location', row['messageName'], re.IGNORECASE)]
    comparisons['location-cancellation'] = with_candidates(cancellation, 'Location cancellation requires its own source review',
                                                           'No source Cancel Location exchange among the recorded roles')
    tads = [row for row in rows if re.search(r't-?ads', row['messageName'], re.IGNORECASE)
            or 't-ads' in path_for(row).lower()]
    comparisons['tads-use'] = with_candidates(tads, 'T-ADS exchange requires its own source review',
                                               'No T-ADS decision in this registration recording')
    setup = [row for row in after_security if n2(row, 'InitialContextSetupRequest', 'AMF', 'gNB') and owned(row)]
    redirects = [row for row in setup if any('redirectionforvoiceepsfallback' in re.sub(r'[^a-z]', '', leaf['label'].lower())
                                            for leaf in walk_fields(row['capture']['fields']))]
    if results and nas_name(results[0]) == 'registration reject' and not setup:
        comparisons['eps-fallback-indication'] = result('not-reached', 'Registration Reject precedes Initial Context Setup')
    elif len(setup) == 1:
        comparisons['eps-fallback-indication'] = with_candidates(redirects, 'EPS fallback indication requires scope review',
                                                                   'No redirection indication in the matching Initial Context Setup')
        comparisons['eps-fallback-indication']['observedStepIds'] = [setup[0]['id']]
    capability = [row for row in after_security if row['protocol'] == 'NGAP' and owned(row)
                  and re.search(r'Capability.*Match', row['messageName'], re.IGNORECASE)]
    comparisons['voice-capability-match'] = with_candidates(capability, 'Capability match needs its own query and reply review',
                                                              'No UE capability match exchange in the observed context')
    outcome, links = actual_ending()
    if outcome:
        comparisons['registration-ending'] = result('source-comparison', 'Observed end of this capture and NGAP context',
                                                      outcome=outcome, evidenceStepIds=links)
    for rule in rules:
        yield {'shape': rule['shape'], 'phase': rule['phase'], 'phaseWitnessIds': phase,
               **comparisons.get(rule['event'], result('needs-evidence', 'The corresponding source action is unresolved'))}


def ngap_id_values(fields, label):
    return [field['value'] for field in fields if field['label'].startswith(label + ': ')] + [
        value for field in fields for value in ngap_id_values(field.get('children', []), label)]


def ngap_context(row):
    capture = row['capture']
    amf_id, = ngap_id_values(capture['fields'], 'AMF-UE-NGAP-ID')
    ran_id, = ngap_id_values(capture['fields'], 'RAN-UE-NGAP-ID')
    return capture['captureId'], amf_id, ran_id


def initial_ran_id(row):
    identity, = ngap_id_values(row['capture']['fields'], 'RAN-UE-NGAP-ID')
    return identity


def registration_decisions(rules, rows, *, only_events=()):
    """Read the already verified single-UE direct registration projection.

    Phase witnesses and target selectors use distinct events. Multiple possible
    registration phases are reported until a stronger correlation is available.
    """
    capture_id = rows[0]['capture']['captureId']
    if len({row['id'] for row in rows}) != len(rows) or any(
        row['capture']['captureId'] != capture_id for row in rows
    ):
        raise ValueError('Invalid Visio recording identities')
    rows = [row for row in rows if not row.get('background')]

    def nas(row, source, target):
        if (row['protocol'], row['source'], row['target']) != ('NGAP', source, target):
            return ''
        decoded = row['capture'].get('decodedNas', {})
        return decoded.get('messageName', '').casefold() if decoded.get('decodeStatus') == 'decoded' else ''

    initial = [i for i, row in enumerate(rows) if nas(row, 'gNB', 'AMF') == 'registration request']
    security = [i for i, row in enumerate(rows) if nas(row, 'gNB', 'AMF') == 'security mode complete']
    phase = [rows[index]['id'] for index in initial + security]

    def decision(rule, status, reason, **details):
        result = {'shape': rule['shape'], 'phase': rule['phase'], 'phaseWitnessIds': phase,
                  'status': status, 'reason': reason, **details}
        if 'sourceReference' in rule:
            result['sourceReference'] = rule['sourceReference']
        return result

    phase_rules = [*rules['rules'], *rules['subscription_lookup_rules'], *rules['serving_subscription_rules']]
    if only_events:
        phase_rules = [rule for rule in phase_rules if rule['event'] in only_events]

    def all_with(status, reason):
        if only_events:
            return [decision(rule, status, reason) for rule in phase_rules]
        return [decision(rule, status, reason) for rule in (
            *phase_rules, *rules['sms_setup_action_rules'], *rules['sms_recovery_action_rules'],
            *rules['nas_source_comparison_rules'], *rules['discovery_context_rules'],
        )]

    if len(initial) > 1 or len(security) > 1:
        return all_with('ambiguous', 'multiple registration phase witnesses')
    if not initial or not security or initial[0] >= security[0]:
        return all_with('needs-evidence', 'registration phase witnesses missing or unordered')
    try:
        context = ngap_context(rows[security[0]])
        if initial_ran_id(rows[initial[0]]) != context[2]:
            return all_with('conflict', 'initial request and Security Mode Complete have different RAN UE identities')
        results = [(i, row, name) for i, row in enumerate(rows) if i > security[0]
                   and (name := nas(row, 'AMF', 'gNB')) in {'registration accept', 'registration reject'}
                   and ngap_context(row) == context]
    except ValueError:
        return all_with('needs-evidence', 'NGAP UE context is missing or ambiguous')
    if len(results) > 1:
        status = 'conflict' if len({name for _, _, name in results}) > 1 else 'ambiguous'
        return all_with(status, 'multiple registration results for the same NGAP context')

    confirmation = [row for row in rows[initial[0] + 1:security[0]]
                    if (row['protocol'], row['source'], row['target']) == ('HTTP/SBI', 'AUSF', 'AMF')
                    and (http := row['capture']['http'])['kind'] == 'response' and http['status'] == '200'
                    and http['method'] == 'PUT' and re.fullmatch(
                        r'/nausf-auth/v\d+/ue-authentications/[^/]+/5g-aka-confirmation', urlsplit(http['path']).path)]
    if len(confirmation) > 1:
        return all_with('ambiguous', 'multiple AKA confirmation witnesses')
    if not confirmation:
        return all_with('needs-evidence', 'successful AKA confirmation is missing')
    identity = json_fields(confirmation[0], 'supi')
    result_values = json_fields(confirmation[0], 'authResult')
    if (len(identity) != 1 or len(result_values) != 1 or result_values[0][1].get('value') != 'AUTHENTICATION_SUCCESS'
            or not re.fullmatch(r'imsi-\d+', identity[0][1].get('value', ''))):
        return all_with('needs-evidence', 'successful AKA confirmation lacks a unique SUPI')
    phase.insert(1, confirmation[0]['id'])
    resource = re.compile(r'/nudm-uecm/v\d+/' + re.escape(identity[0][1]['value']) + r'/registrations/amf-3gpp-access')
    limit = results[0][0] if results else len(rows)
    requests = [row for row in rows[security[0] + 1:limit]
                if (row['protocol'], row['source'], row['target']) == ('HTTP/SBI', 'AMF', 'UDM')
                and (http := row['capture']['http'])['kind'] == 'request' and http['method'] == 'PUT'
                and resource.fullmatch(urlsplit(http['path']).path)]
    decisions = []
    for rule in phase_rules:
        if rule['event'] in SERVING_SUBSCRIPTION_TARGETS:
            status, reason, details = serving_subscription_comparison(
                rule, rows[security[0] + 1:limit], identity[0][1]['value'], requests,
                results[0][2] if results else None,
            )
            decisions.append(decision(rule, status, reason, **details))
            continue
        if rule['event'] in SUBSCRIPTION_LOOKUP_TYPES:
            if not results:
                decisions.append(decision(rule, 'needs-evidence', 'Registration phase ending unavailable'))
                continue
            status, reason, details = subscription_lookup(rule, rows[security[0] + 1:limit], identity[0][1]['value'],
                                                          results[0][2])
            decisions.append(decision(rule, status, reason, **details))
            continue
        if rule['event'] == 'new-smsf-activation':
            rejected = bool(results and results[0][2] == 'registration reject')
            status, reason, details = smsf_activation_range(rows[:initial[0]], rows[security[0] + 1:limit],
                                                             identity[0][1]['value'], rejected)
            decisions.append(decision(rule, status, reason, **details))
            continue
        if rule['event'] == 'smsf-setup-discovery':
            rejected = bool(results and results[0][2] == 'registration reject')
            status, reason, details = smsf_setup_discovery(rule, rows[:limit], identity[0][1]['value'], rejected)
            decisions.append(decision(rule, status, reason, **details))
            continue
        if rule['event'] == 'existing-smsf-recovery':
            rejected = bool(results and results[0][2] == 'registration reject')
            status, reason, details = recovery_prerequisites(rows[:initial[0]], rows[security[0] + 1:limit],
                                                             identity[0][1]['value'], rejected)
            if only_events and results:
                details['resultStepId'] = results[0][1]['id']
            decisions.append(decision(rule, status, reason, **details))
            continue
        if rule['event'] == 'amf-change-subscription':
            rejected = bool(results and results[0][2] == 'registration reject')
            status, reason, details = subscription_range(rule, rows[security[0] + 1:limit], identity[0][1]['value'], rejected)
            decisions.append(decision(rule, status, reason, **details))
            continue
        if rule['target'] == 'field':
            fields = [(row['id'], [root['id'], field['id']]) for row in requests
                      for root, field in json_fields(row, rule['field'])]
            if len(requests) > 1 or len(fields) > 1:
                decisions.append(decision(rule, 'ambiguous', 'multiple UECM requests or field candidates',
                                          candidateIds=[row['id'] for row in requests]))
            elif not fields:
                decisions.append(decision(rule, 'needs-evidence', 'UECM request or exact body field unavailable'))
            else:
                target, path = fields[0]
                decisions.append(decision(rule, 'bound', 'one serving registration field', targetStepIds=[target], fieldPath=path))
            continue

        if not results:
            decisions.append(decision(rule, 'needs-evidence', 'registration result unavailable'))
            continue
        result_index, row, outcome = results[0]
        if outcome == 'registration reject':
            decisions.append(decision(rule, 'not-reached', 'Registration Reject precedes any Accept field', resultStepId=row['id']))
            continue
        if rule['event'] == 'allowed-nssai-delivery':
            legs = matching_radio_legs(rows[result_index + 1:], row, 'DLInformationTransfer', 'gNB', 'UE')
            if len(legs) != 1:
                decisions.append(decision(rule, 'ambiguous' if legs else 'needs-evidence',
                                          'Accept has no unique same-run radio delivery', resultStepId=row['id']))
                continue
            delivery, = legs
            fields = [node for node in walk_fields(delivery['capture']['fields']) if node['label'] == rule['field']]
            if len(fields) != 1:
                decisions.append(decision(rule, 'ambiguous' if fields else 'needs-evidence',
                                          'Radio delivery has no unique decoded Allowed NSSAI', resultStepId=row['id']))
                continue
            decisions.append(decision(rule, 'bound', 'Allowed NSSAI on the correlated radio delivery',
                                      resultStepId=row['id'], targetStepIds=[delivery['id']]))
            continue
        capture = row['capture']
        paths = list(sms_result_fields([root for root in capture['fields'] if root['id'] in capture['readingFieldIds']], rule['field']))
        if len(paths) != 1 or paths[0][-1].get('value') not in {'True', 'False'}:
            decisions.append(decision(rule, 'ambiguous' if len(paths) > 1 else 'needs-evidence',
                                      'Accept does not resolve to one decoded permission field', resultStepId=row['id']))
            continue
        decisions.append(decision(rule, 'source-comparison', 'observed permission with independent source context',
                                  evidenceStepIds=[row['id']], fieldPath=[node['id'] for node in paths[0]],
                                  smsAllowed=paths[0][-1]['value'] == 'True'))
    if only_events:
        return decisions
    decisions.extend(smsf_setup_actions(
        rules['sms_setup_action_rules'], rows[:initial[0]], rows[security[0] + 1:limit], identity[0][1]['value'],
        results[0][2] if results else None, phase,
    ))
    outcome = results[0][2] if results else None
    upper_boundary = None
    if outcome == 'registration accept':
        try:
            upper_boundary = next((row['stepNumber'] for row in rows[limit + 1:]
                                   if nas(row, 'gNB', 'AMF') == 'deregistration request (ue originating)'
                                   and ngap_context(row) == context), None)
        except ValueError:
            upper_boundary = None
    recovery, = [item for item in decisions if item['shape'] == '1751']
    decisions.extend(recovery_action_comparisons(
        rules['sms_recovery_action_rules'], rows, identity[0][1]['value'], outcome, recovery, upper_boundary,
    ))
    identity_requests = [row['id'] for row in rows[initial[0] + 1:security[0]]
                         if nas(row, 'AMF', 'gNB') == 'identity request']
    decisions.extend(nas_source_comparisons(rules['nas_source_comparison_rules'], rows[initial[0]], rows[security[0]],
                                           results[0] if results else None, phase, identity_requests))
    decisions.extend(registration_discovery_context(rules['discovery_context_rules'], rows, initial[0], security[0], limit, phase))
    return decisions


def decision_counts(decisions):
    return dict(sorted(Counter(item['status'] for item in decisions).items()))


def paging_radio_setups(rows):
    """Find each complete radio paging exchange using capture-local evidence."""
    expected = (
        ('Paging', 'gNB', 'UE'),
        ('RRCSetupRequest', 'UE', 'gNB'),
        ('RRCSetup', 'gNB', 'UE'),
        ('RRCSetupComplete', 'UE', 'gNB'),
    )

    def field(row, name):
        capture = row['capture']
        roots = [node for node in walk_fields(capture['fields']) if node['id'] in capture['readingFieldIds']
                 and node.get('description', '').startswith('Decoded field: nr-rrc;')]
        if len(roots) != 1:
            return None
        values = [node.get('value') for node in walk_fields(roots)
                  if node.get('description', '').startswith(f'Decoded field: nr-rrc.{name};')]
        return values[0] if len(values) == 1 else None

    def endpoints(capture):
        return tuple(capture.get(key) for key in ('srcIp', 'srcPort', 'dstIp', 'dstPort'))

    def radio_channel(capture):
        return [node.get('value') for node in walk_fields(capture['fields'])
                if node.get('description', '').startswith('Decoded field: ueransim_rls.channel;')]

    for index in range(len(rows) - len(expected) + 1):
        window = rows[index:index + len(expected)]
        if any(row.get('background') or row['protocol'] != 'RRC'
               or (row['messageName'], row['source'], row['target']) != signal
               for row, signal in zip(window, expected, strict=True)):
            continue
        paging, request, setup, complete = window
        captures = [row['capture'] for row in window]
        capture_id = captures[0]['captureId']
        downlink = endpoints(captures[0])
        uplink = downlink[2:] + downlink[:2]
        radio = [capture.get('rlsDirection') for capture in captures]
        radio_verified = (radio == ['downlink', 'uplink', 'downlink', 'uplink'] if any(radio)
                          else [radio_channel(capture) for capture in captures] == [['4'], ['5'], ['2'], ['7']])
        if (not all(downlink) or downlink == uplink
                or any(capture['captureId'] != capture_id or capture['transport'] != 'UDP' for capture in captures)
                or [endpoints(capture) for capture in captures] != [downlink, uplink, downlink, uplink]
                or not radio_verified):
            continue
        identity = field(paging, 'ng_5G_S_TMSI')
        part = field(request, 'ng_5G_S_TMSI_Part1')
        transaction = field(setup, 'rrc_TransactionIdentifier')
        if (not isinstance(identity, str) or not re.fullmatch(r'(?:[0-9a-fA-F]{2}:){5}[0-9a-fA-F]{2}', identity)
                or not isinstance(part, str) or not re.fullmatch(r'(?:[0-9a-fA-F]{2}:){4}[0-9a-fA-F]{2}', part)
                or identity != field(complete, 'ng_5G_S_TMSI') or field(request, 'establishmentCause') != '2'
                or transaction not in ('0', '1', '2', '3') or transaction != field(complete, 'rrc_TransactionIdentifier')):
            continue
        # The reviewed UERANSIM encoder puts the AMF Pointer and TMSI in
        # Part1. The decoder displays the 39-bit field left-aligned.
        part_value = int(part.replace(':', ''), 16)
        if part_value != (int(identity.replace(':', ''), 16) & ((1 << 38) - 1)) << 1:
            continue
        yield window


def paging_radio_setup(rows):
    """Find the unique radio exchange required by one reviewed Visio note."""
    matches = list(paging_radio_setups(rows))
    if len(matches) != 1:
        return {'status': 'ambiguous' if matches else 'needs-evidence',
                'reason': 'more than one correlated radio paging exchange' if matches
                else 'no complete radio paging and RRC establishment exchange with matching UE identity'}
    paging, request, _, _ = matches[0]
    return {'status': 'bound', 'reason': 'one same-capture radio paging and RRC establishment exchange for the same UE',
            'placement': {'kind': 'node', 'participantId': 'UE',
                          'afterStepId': paging['id'], 'beforeStepId': request['id']},
            'evidenceStepIds': [row['id'] for row in matches[0]]}


def pfcp_downlink_report_range(rows):
    def decoded(row):
        capture = row['capture']
        roots = [field for field in walk_fields(capture['fields']) if field['id'] in capture['readingFieldIds']
                 and field['label'] == 'Packet Forwarding Control Protocol']
        return list(walk_fields(roots))

    def sequence(fields):
        values = [field['value'] for field in fields if re.fullmatch(r'Sequence Number: \d+', field['label'])]
        return values[0] if len(values) == 1 else None

    def endpoint(row, side):
        capture = row['capture']
        return capture.get(side + 'Ip'), capture.get(side + 'Port')

    reports = []
    responses = []
    for row in rows:
        if row.get('background') or row['protocol'] != 'PFCP':
            continue
        fields = decoded(row)
        signal = row['messageName'], row['source'], row['target']
        if signal == ('PFCP Session Report Request', 'UPF', 'SMF') and any(
            'DLDR (Downlink Data Report): True' in field['label'] and field.get('value') == 'True' for field in fields
        ):
            reports.append((row, sequence(fields)))
        elif signal == ('PFCP Session Report Response', 'SMF', 'UPF'):
            accepted = [field.get('value') for field in fields if field['label'].startswith('Cause: ')] == ['1']
            responses.append((row, sequence(fields), accepted))
    if len(reports) != 1:
        return {'status': 'ambiguous' if reports else 'needs-evidence', 'reason': 'downlink data report is not unique'}
    request, number = reports[0]
    replies = [(row, accepted) for row, seq, accepted in responses
               if number is not None and seq == number and row['stepNumber'] > request['stepNumber']
               and request['capture']['captureId'] == row['capture']['captureId']
               and all(endpoint(request, 'src') + endpoint(request, 'dst'))
               and endpoint(request, 'src') == endpoint(row, 'dst') and endpoint(request, 'dst') == endpoint(row, 'src')]
    if len(replies) != 1:
        return {'status': 'ambiguous' if replies else 'needs-evidence', 'reason': 'report reply is not uniquely paired'}
    reply, accepted = replies[0]
    if not accepted:
        return {'status': 'not-applicable', 'reason': 'the report reply does not confirm acceptance'}
    index = rows.index(request)
    if rows[index + 1:index + 2] != [reply] or reply['stepNumber'] != request['stepNumber'] + 1:
        return {'status': 'needs-evidence', 'reason': 'the report exchange does not occupy a continuous range'}
    return {'status': 'bound', 'reason': 'one accepted same-run PFCP report exchange',
            'targetStepIds': [request['id'], reply['id']]}

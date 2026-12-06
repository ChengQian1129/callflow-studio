"""Read-only IMS dialog and result projection over capture occurrences."""
from collections import defaultdict


def dialog(message):
    evidence = message['_sipSession']
    local_tag, remote_tag = evidence['from'][0], evidence['to'][0]
    if not remote_tag:
        return None
    scope, _, _, _, call_id, *_ = evidence['key']
    # Dialog identity is Call-ID plus both tags. To/From URIs and Contact
    # may be rewritten or differ across observed proxy hops.
    return scope, call_id, tuple(sorted((local_tag, remote_tag)))


def caller_edge_key(message):
    # Each observed proxy response hop removes one topmost Via before forwarding.
    vias = message.get('_sipSession', {}).get('vias', ())
    return len(vias) if vias else float('inf'), message['order']


def witness(message):
    location = message['packetLocations'][0]
    return {'messageId': message['id'], 'frame': location['frame'],
            'sender': message['nodeParticipants']['source']['label'],
            'recipient': message['nodeParticipants']['target']['label'],
            'status': message['sip'].get('status')}


def final_responses(members):
    return [message for message in members if int(message['sip'].get('status', '0')) >= 200]


def cancel_key(message):
    evidence = message['_sipSession']
    return (*evidence['key'][:-2], evidence['key'][-1], evidence['to'], evidence['uri'],
            message['sourceKey'], message['targetKey'])


def retry_key(message):
    evidence = message['_sipSession']
    scope, _, _, _, call_id, *_ = evidence['key']
    return (scope, call_id, evidence['from'], evidence['to'], evidence['uri'],
            message['sourceKey'], message['targetKey'])


def ack_key(message):
    evidence = message['_sipSession']
    return (*evidence['key'][:-2], evidence['key'][-1], message['sourceKey'], message['targetKey'])


def invite_answer_hop(message, *, response=False):
    data = message['_sipSession']
    scope, _, _, _, call_id, cseq, *_ = data['key']
    source = (message['src'], message['src_port'])
    target = (message['dst'], message['dst_port'])
    if message['transport'] != 'UDP' or not data['to'][0] or not all((*source, *target)) or source == target:
        return None
    endpoints = (target, source) if response else (source, target)
    return (scope, call_id, int(cseq), data['from'][0], data['to'][0], endpoints)


def build_sip_sessions(messages, declared_origins=()):
    sip_messages = [item for item in messages if '_sipSession' in item]
    by_transaction = defaultdict(list)
    for message in sip_messages:
        if transaction := message['sip'].get('transactionId'):
            by_transaction[transaction].append(message)
    origins_by_frame = {origin['responseFrame']: origin for origin in declared_origins}
    responses_per_frame = defaultdict(int)
    for message in sip_messages:
        if message['sip'].get('status') and message['sip']['method'] == 'INVITE':
            responses_per_frame[message['packetLocations'][0]['frame']] += 1
    origins_by_frame = {frame: origin for frame, origin in origins_by_frame.items() if responses_per_frame[frame] == 1}
    invites = [message for message in sip_messages if message['sip']['method'] == 'INVITE'
               and not message['_sipSession']['to'][0] and 'status' not in message['sip']
               and message['id'] == message['sip'].get('transactionId')]
    requests_by_via = defaultdict(list)
    for message in invites:
        data = message['_sipSession']
        key = data['key']
        if vias := data.get('vias'):
            # Correlate only an exact Via suffix. Multiple matching parents
            # remain ambiguous and do not collapse distinct proxy branches.
            requests_by_via[(key[0], key[4], key[5], data['from'], data['to'], vias)].append(message)

    roots, retry_candidates = {}, defaultdict(list)
    attempts, members = defaultdict(list), defaultdict(dict)
    for invite in invites:
        identity = invite['id']
        data = invite['_sipSession']
        key = data['key']
        vias = data.get('vias', ())
        forwarder = invite.get('sipParticipants', {}).get('forwarder')
        parent_id = forwarder['received']['messageId'] if forwarder else None
        if parent_id is None:
            for offset in range(1, len(vias)):
                parent = requests_by_via.get((key[0], key[4], key[5], data['from'], data['to'], vias[offset:]), ())
                if parent:
                    if len(parent) == 1:
                        parent_id = parent[0]['id']
                    break
        if parent_id in roots:
            root = roots[parent_id]
        else:
            retry = retry_key(invite)
            previous = retry_candidates[retry]
            root = identity
            if previous and data['credentials']:
                prior = previous[-1]
                finals = final_responses(by_transaction[prior['id']])
                if (int(invite['sip']['cseq']) == int(prior['sip']['cseq']) + 1 and finals
                        and all(item['sip']['status'] in ('401', '407') and item['order'] < invite['order']
                                for item in finals)):
                    root = roots[prior['id']]
            previous.append(invite)
            attempts[root].append(invite)
        roots[identity] = root
        members[root].update((item['id'], item) for item in by_transaction[identity])

    dialog_roots, cancel_roots, invite_ack = defaultdict(dict), defaultdict(list), defaultdict(list)
    for invite in invites:
        root = roots[invite['id']]
        cancel_roots[cancel_key(invite)].append(invite)
        invite_ack[ack_key(invite)].append(invite)
        for response in by_transaction[invite['id']]:
            if (key := dialog(response)) and response['sip'].get('status', '0')[:1] in ('1', '2'):
                dialog_roots[key].setdefault(root, response['order'])

    cancellations = defaultdict(set)
    for message in sip_messages:
        sip = message['sip']
        if sip['method'] == 'ACK':
            invite_matches = invite_ack.get(ack_key(message), ())
            if len(invite_matches) == 1:
                [request] = invite_matches
                ack_tag = message['_sipSession']['to'][0]
                if any(response['_sipSession']['to'][0] == ack_tag and response['order'] < message['order']
                       and int(response['sip']['status']) >= 300
                       for response in final_responses(by_transaction[request['id']])):
                    members[roots[request['id']]][message['id']] = message
                    continue
        if sip['method'] == 'CANCEL' and 'status' not in sip:
            matching = cancel_roots.get(cancel_key(message), [])
            if len(matching) != 1 or matching[0]['order'] >= message['order']:
                continue
            invite = matching[0]
            root = roots[invite['id']]
            cancellations[invite['id']].add(tuple(message['order']))
            message.setdefault('sipParticipants', {})['cancelledRequest'] = {
                'messageId': invite['id'], 'frame': invite['packetLocations'][0]['frame'],
            }
            members[root].update((item['id'], item) for item in by_transaction.get(sip.get('transactionId'), [message]))
        elif sip['method'] not in ('REGISTER', 'OPTIONS', 'CANCEL') and (key := dialog(message)):
            matches = dialog_roots.get(key, {})
            if len(matches) == 1:
                root, after = next(iter(matches.items()))
                if after < message['order']:
                    members[root][message['id']] = message

    # Keep a mid-capture dialog or an unmatched INVITE visible as partial.
    claimed = {identity for group in members.values() for identity in group}
    partial = defaultdict(list)
    for item in sip_messages:
        if item['id'] in claimed or item['sip']['method'] in ('REGISTER', 'OPTIONS', 'CANCEL'):
            continue
        if key := dialog(item):
            partial[key].append(item)
        elif item['sip']['method'] == 'INVITE':
            partial[item['_sipSession']['key']].append(item)
    for group in partial.values():
        if any(item['sip']['method'] in ('INVITE', 'BYE') for item in group):
            members[group[0]['id']].update((item['id'], item) for item in group)

    sessions = [summarize(root, sorted(group.values(), key=lambda item: item['order']),
                          attempts[root], by_transaction, cancellations, origins_by_frame) for root, group in members.items()]
    for message in sip_messages:
        message.pop('_sipSession')
    return sorted(sessions, key=lambda session: session['firstFrame'])


def _response_on_request_hop(response, request):
    if (response['transport'] != request['transport']
            or response['_sipSession']['vias'] != request['_sipSession']['vias']):
        return False
    for side, opposite in (('source', 'target'), ('target', 'source')):
        if response[side + 'Key'] == request[opposite + 'Key']:
            continue
        observed = response['nodeParticipants'][side]
        requested = request['nodeParticipants'][opposite]
        # A scoped topology can bind multiple sockets to one proxy instance.
        if observed['id'] != requested['id'] or not observed.get('declaration'):
            return False
    return True


def error_origin(response, request, declaration):
    source = response['nodeParticipants']['source']
    if (request['_sipSession']['to'][0] or not dialog(response)
            or not _response_on_request_hop(response, request)):
        return None
    base = {'protocol': 'SIP', 'code': response['sip']['status'], 'function': source.get('role'),
            'fieldId': response['_sipSession']['statusFieldId']}
    if declaration:
        if (request['packetLocations'][0]['frame'] == declaration['requestFrame']
                and source.get('declaration', {}).get('id') == declaration['nodeId'] and base['function']):
            return {**base, 'side': declaration['side'], 'basis': 'same-run-evidence'}
        return None
    if base['function'] == 'UE':
        return {**base, 'side': 'called', 'basis': 'endpoint-transaction'}
    return None


def summarize(root, group, attempts, by_transaction, cancellations, origins_by_frame):
    start = group[0]
    evidence = start['_sipSession']
    _, _, _, _, call_id, *_ = evidence['key']
    # The result at the beginning of the observed transaction chain is the
    # caller-facing result. Results on fork legs remain independently readable.
    finals = [item for invite in attempts for item in final_responses(by_transaction[invite['id']])]
    group_finals = final_responses(group)
    answers = [item for item in finals if item['sip']['status'].startswith('2') and dialog(item)]
    answer_dialogs = {dialog(item) for item in answers}
    releases = defaultdict(list)
    acknowledgements = defaultdict(list)
    for item in group:
        sip = item['sip']
        if sip['method'] == 'ACK' and 'status' not in sip:
            if hop := invite_answer_hop(item):
                acknowledgements[hop].append(item)
        if (sip['method'] == 'BYE' and sip.get('status', '').startswith('2')
                and sip.get('transactionId') and dialog(item) in answer_dialogs):
            releases[dialog(item)].append(item)
    results = {}
    if answers:
        results['connected'] = witness(answers[0])
        hop = invite_answer_hop(answers[0], response=True)
        # Link the first subsequent ACK observed on the response's reverse hop.
        # The same ACK may follow retransmissions of a single INVITE response.
        ack = next((item for item in acknowledgements.get(hop, ()) if item['order'] > answers[0]['order']), None)
        # A final failure on this hop can also produce an ACK with these identifiers.
        if ack and not any(
                response['sip']['method'] == 'INVITE' and response['order'] < ack['order']
                and not response['sip']['status'].startswith('2')
                and invite_answer_hop(response, response=True) == hop for response in group_finals):
            ack_evidence = witness(ack)
            results['connected']['acknowledgement'] = {key: ack_evidence[key] for key in ('messageId', 'frame', 'sender', 'recipient')}
        if all(key in releases for key in answer_dialogs):
            if all(len(invite['_sipSession'].get('vias', ())) == 1 for invite in attempts):
                releases_at_edge = [items[-1] for items in releases.values()]
                results['released'] = witness(max(releases_at_edge, key=lambda item: item['order']))
    elif attempts:
        last_transaction = attempts[-1]['id']
        last_finals = final_responses(by_transaction[last_transaction])
        codes = {item['sip']['status'] for item in last_finals}
        result = last_finals[0] if len(codes) == 1 else None
        code = result['sip']['status'] if result else '0'
        if code == '487' and any(order < tuple(last['order'])
                                  for last in last_finals for order in cancellations[last_transaction]):
            results['cancelled'] = witness(next(last for last in last_finals
                if any(order < tuple(last['order']) for order in cancellations[last_transaction])))
        elif code in ('401', '407'):
            results['challenged'] = witness(result)
        elif int(code) >= 300 and code != '487':
            results['rejected'] = witness(result)

    branches = {}
    group_by_id = {item['id']: item for item in group}
    for item in group_finals:
        sip = item['sip']
        if sip['method'] != 'INVITE' or not sip.get('transactionId'):
            continue
        key = (item['_sipSession']['to'][0], sip['cseq'], sip['status'])
        branch_result = witness(item)
        transaction = sip['transactionId']
        if sip['status'] == '487' and any(order < tuple(item['order']) for order in cancellations[transaction]):
            branch_result['outcome'] = 'cancelled'
        branch = branches.setdefault(key, branch_result)
        if (branch_result.get('outcome') and not branch.get('outcome')) or (
                branch_result.get('outcome') == branch.get('outcome')
                and caller_edge_key(item) < caller_edge_key(group_by_id[branch['messageId']])):
            branches[key] = branch_result
        if int(sip['status']) >= 300 and sip['status'] not in ('401', '407', '487'):
            request = by_transaction[sip['transactionId']][0]
            if diagnostic := error_origin(item, request, origins_by_frame.get(branch_result['frame'])):
                item['sipDiagnostic'] = diagnostic
    origins = defaultdict(set)
    for item in group:
        if 'sipDiagnostic' in item:
            origins[(dialog(item), item['sip']['cseq'], item['sip']['status'])].add(item['id'])
    # Forwarding can be claimed only along the established request path and
    # consecutive responses with the same dialog and status.
    responses = defaultdict(list)
    parents = {item['id']: item['sipParticipants']['forwarder']['received']['messageId'] for item in group
               if item['sip'].get('transactionId') == item['id']
               and item.get('sipParticipants', {}).get('forwarder')}
    for item in group:
        sip = item['sip']
        if sip['method'] == 'INVITE' and sip.get('transactionId') and sip.get('status'):
            responses[(sip['transactionId'], dialog(item), sip['status'])].append(item)
    for item in group:
        diagnostic = item.get('sipDiagnostic')
        if not diagnostic or len(origins[(dialog(item), item['sip']['cseq'], diagnostic['code'])]) != 1:
            continue
        current = item
        while parent := parents.get(current['sip']['transactionId']):
            candidates = responses.get((parent, dialog(item), diagnostic['code']), ())
            request = group_by_id[parent]
            # RFC 3261 section 16.7 removes exactly the proxy's top Via.
            remaining_vias = current['_sipSession']['vias'][1:]
            if remaining_vias != request['_sipSession']['vias']:
                break
            relayed = next((response for response in candidates
                            if current['order'] < response['order']
                            and _response_on_request_hop(response, request)), None)
            if relayed is None or relayed.get('sipDiagnostic'):
                break
            relayed['sipDiagnostic'] = {**diagnostic, 'fieldId': relayed['_sipSession']['statusFieldId'],
                                        'origin': witness(item)}
            current = relayed
    for result in [*results.values(), *branches.values()]:
        observed = group_by_id[result['messageId']]
        if diagnostic := observed.get('sipDiagnostic'):
            result['errorOrigin'] = {**diagnostic.get('origin', witness(observed)),
                                     **{key: diagnostic[key] for key in ('function', 'side', 'basis')}}
    start_location = start['packetLocations'][0]
    return {'id': root, 'caller': evidence['from'][1], 'callee': evidence['to'][1], 'callId': call_id,
            'firstFrame': start_location['frame'], 'lastFrame': group[-1]['packetLocations'][0]['frame'],
            'section': start_location.get('sectionNumber', ''), 'interfaceId': start_location.get('interfaceId', ''),
            'startTime': start['timestamp'], 'endTime': group[-1]['timestamp'], 'results': results,
            'outcome': next(reversed(results), 'partial'), 'messageCount': len(group),
            'branches': list(branches.values()), 'messageIds': [item['id'] for item in group]}

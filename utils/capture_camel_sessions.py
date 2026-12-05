"""Correlate passive CAMEL observations by endpoint-owned TCAP transaction IDs."""


class CamelSessions:
    def __init__(self):
        self.aliases = {}
        self.dialogs = []

    def record(self, packet, observations, location, node_ids):
        def single(name):
            nodes = packet.all.get(name, ())
            return nodes[0] if len(nodes) == 1 else None

        def value(name):
            node = single(name)
            return node.get('show') if node is not None else None

        source, target = value('mtp3.opc'), value('mtp3.dpc')
        network = value('mtp3.network_indicator')
        if not (source and target and source != target and network and single('tcap') is not None):
            return
        begin, continuation, end, abort = (
            single(f'tcap.{kind}_element') for kind in ('begin', 'continue', 'end', 'abort')
        )
        if sum(node is not None for node in (begin, continuation, end, abort)) != 1:
            return
        scope = (location.get('sectionNumber'), location['interfaceId'], network)
        origin, destination = value('tcap.otid'), value('tcap.dtid')
        origin_key = (*scope, source, target, origin) if origin else None
        destination_key = (*scope, target, source, destination) if destination else None
        existing = self.aliases.get(origin_key)
        if begin is not None:
            if not origin_key or destination_key or existing or not observations:
                return
            dialog = {'id': f'camel{len(self.dialogs) + 1}', 'keys': {origin_key}, 'tid': origin,
                      'events': [], 'failure': None, 'terminal': None}
            self.dialogs.append(dialog)
            self.aliases[origin_key] = dialog
        else:
            dialog = self.aliases.get(destination_key)
            if dialog is None or (existing is not None and existing is not dialog):
                return
            if continuation is not None and origin_key:
                dialog['keys'].add(origin_key)
                self.aliases[origin_key] = dialog
        dialog['events'].extend(observations)
        route_failure_fields = {node_ids[node] for node in packet.all.get('camel.eventTypeBCSM', ())
                                if node.get('show') == '4'}
        report_fields = {node_ids[node] for node in packet.all.get('camel.local', ())
                         if node.get('show') == '24'}
        for message, match in observations:
            if match['fieldId'] in report_fields:
                for parameter in match['parameters']:
                    if parameter['fieldIds'][0] in route_failure_fields:
                        dialog['failure'] = message, parameter['fieldIds'][0], 'Route selection failed'
        if end is not None or abort is not None:
            if abort is not None and observations:
                dialog['failure'] = observations[-1][0], node_ids[abort], 'TCAP Abort'
            if observations:
                dialog['terminal'] = (observations[-1][0], node_ids[end if end is not None else abort])
            for key in dialog['keys']:
                del self.aliases[key]

    def results(self):
        sessions = []
        for dialog in self.dialogs:
            events = dialog['events']
            first, first_match = events[0]
            last, last_match = events[-1]
            results = {}
            outcome, reason = 'incomplete', 'No terminal observation'
            if dialog['terminal']:
                outcome, reason = 'success', 'TCAP dialogue ended'
                message, field_id = dialog['terminal']
                witness = (message, field_id, 'TCAP End')
            if dialog['failure']:
                outcome = 'failure'
                witness = dialog['failure']
                reason = witness[2]
            if outcome != 'incomplete':
                message, field_id, status = witness
                results[outcome] = {'messageId': message['id'], 'frame': message['packetLocations'][0]['frame'],
                                    'fieldId': field_id, 'status': status,
                                    'sender': message['source'], 'recipient': message['target']}
            ids = list(dict.fromkeys(message['id'] for message, _ in events))
            sessions.append({'id': dialog['id'], 'kind': 'fxt', 'name': 'CAMEL dialogue',
                             'reason': reason, 'includedByTemplate': True,
                             'caller': first['source'], 'callee': first['target'], 'callId': dialog['tid'],
                             'firstFrame': first_match['frame'], 'lastFrame': last_match['frame'],
                             'startTime': first['timestamp'], 'endTime': last['timestamp'],
                             'outcome': outcome, 'messageCount': len(ids), 'messageIds': ids,
                             'results': results, 'branches': []})
        return sessions

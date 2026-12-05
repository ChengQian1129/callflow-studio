"""Session views over recorded Bluetooth HCI and L2CAP observations."""

from collections import defaultdict
from decimal import Decimal


CREATE_CONNECTION = frozenset((0x0405, 0x0409))
REMOTE_NAME = 0x0419
PAIRING_REPLIES = frozenset((0x040B, 0x040C, 0x040D, 0x040E))
PAIRING_EVENTS = frozenset((0x16, 0x17, 0x18, 0x20))
ACL_IDLE_SECONDS = Decimal(60)


def _single(packet, name):
    fields = packet.all.get(name, ())
    return fields[0] if len(fields) == 1 else None


def _show(node):
    return node.get('show', '') if node is not None else ''


def _integer(value):
    try:
        return int(value, 16) if value.startswith('0x') else int(value)
    except ValueError:
        return None


def _witness(event, field_id=None, status=None):
    message, match = event
    return {'messageId': message['id'], 'frame': match['frame'], 'fieldId': field_id or match['fieldId'],
            'sender': message['source'], 'recipient': message['target'], 'status': status or match['title']}


class BluetoothSessions:
    type_count = 4

    def __init__(self):
        self.sessions = []
        self.pending = defaultdict(dict)
        self.unattributed = {}
        self.status_waiting = defaultdict(list)
        self.links = {}
        self.pairing = {}
        self.acl = {}
        self.latest = {}

    def _new(self, name, key, event, time):
        session = {'id': f'bluetooth{len(self.sessions) + 1}', 'name': name, 'key': key,
                   'events': [event], 'last': time, 'outcome': 'incomplete',
                   'reason': 'No terminal event observed', 'terminal': None}
        self.sessions.append(session)
        return session

    @staticmethod
    def _add(session, events, time):
        session['events'].extend(events)
        session['last'] = max(session['last'], time)

    @staticmethod
    def _finish(session, outcome, reason, result=None):
        session.update(outcome=outcome, reason=reason, terminal=result)

    def _start(self, scope, name, address, opcode, event, time):
        key = (scope, name, address)
        session = self._new(name, address, event, time)
        self.pending[key][session['id']] = session
        self.status_waiting[(scope, opcode)].append((key, session))

    def _complete(self, scope, name, address):
        key = (scope, name, address)
        attempts = self.pending.pop(key, {})
        outstanding = len(attempts) + self.unattributed.pop(key, 0)
        if outstanding == 1:
            return next(iter(attempts.values()), None)
        if outstanding > 1:
            self.unattributed[key] = outstanding - 1
        for attempt in attempts.values():
            self._finish(attempt, 'incomplete', 'Overlapping requests for the same peer')
        return None

    def _command_status(self, scope, opcode, event, time, status, status_field_id):
        waiting = self.status_waiting.pop((scope, opcode), ())
        # Command Status carries the opcode but does not carry the peer address.
        if len(waiting) != 1:
            return
        key, session = waiting[0]
        active = self.pending.get(key, {})
        if session['id'] not in active:
            return
        self._add(session, [event], time)
        if status:
            del active[session['id']]
            if not active:
                del self.pending[key]
            self._finish(session, 'failure', f'Command status 0x{status:02x}', (event, status_field_id))

    def _connection_complete(self, scope, address, handle, event, time, status, status_field_id):
        session = self._complete(scope, 'Bluetooth connection', address)
        if session:
            self._add(session, [event], time)
        if status:
            if session:
                self._finish(session, 'failure', f'Connection status 0x{status:02x}', (event, status_field_id))
            if pairing := self.pairing.pop((scope, address), None):
                self._finish(pairing, 'incomplete', 'Link setup failed before authentication completed')
            return
        if handle is None:
            return
        key = (scope, handle)
        old_link = self.links.pop(key, None)
        old_acl = self.acl.pop(key, None)
        if old_link and (pairing := self.pairing.pop((scope, old_link[0]), None)):
            self._finish(pairing, 'incomplete', 'Connection handle reused before authentication completed')
        for previous in (old_link[1] if old_link else None, old_acl):
            if previous:
                self._finish(previous, 'incomplete', 'Connection handle reused before an observed close')
        self.links[key] = (address, session)

    def _disconnection_complete(self, key, event, time, status, status_field_id):
        link = self.links.get(key)
        if status == 0:
            self.links.pop(key, None)
            if link and (pairing := self.pairing.pop((key[0], link[0]), None)):
                self._finish(pairing, 'incomplete', 'Link closed before authentication completed')
        acl = self.acl.pop(key, None) if status == 0 else self.acl.get(key)
        if acl and time - acl['last'] > ACL_IDLE_SECONDS:
            self._finish(acl, 'timeout', 'ACL idle interval exceeded')
            acl = None
        for session in (link[1] if link else None, acl):
            if session:
                self._add(session, [event], time)
                if status == 0:
                    self._finish(session, 'success', 'Disconnection observed', (event, status_field_id))

    def record(self, packet, observations, location, node_ids, time):
        scope = (location.get('sectionNumber', ''), location['interfaceId'])
        self.latest[scope] = max(self.latest.get(scope, time), time)
        if not observations:
            return
        types = {message['protocol'] for message, _ in observations}
        if types <= {'BTL2CAP', 'BTHCI_ACL'}:
            if self._direction(packet) not in (0, 1):
                return
            handle = _integer(_show(_single(packet, 'bthci_acl.chandle')))
            if handle is None:
                return
            key = (scope, handle)
            events = [pair for pair in observations if pair[0]['protocol'] == 'BTL2CAP'] or observations
            session = self.acl.get(key)
            if session and time - session['last'] > ACL_IDLE_SECONDS:
                self._finish(session, 'timeout', 'ACL idle interval exceeded')
                session = None
            if session:
                self._add(session, events, time)
            else:
                session = self._new('Bluetooth ACL', f'Handle 0x{handle:04x}', events[0], time)
                self._add(session, events[1:], time)
                self.acl[key] = session
            return
        if len(observations) != 1:
            return
        event, = observations
        message, _ = event
        direction = self._direction(packet)
        if message['protocol'] == 'BTHCI_CMD' and direction == 0:
            self._command(packet, event, scope, time)
        elif message['protocol'] == 'BTHCI_EVT' and direction == 1:
            self._event(packet, event, scope, time, node_ids)

    @staticmethod
    def _direction(packet):
        field = 'hci_h4.direction' if packet.all.get('hci_h4.direction') else 'hci_h1.direction'
        return _integer(_show(_single(packet, field)))

    def _command(self, packet, event, scope, time):
        opcode = _integer(_show(_single(packet, 'bthci_cmd.opcode')))
        address = _show(_single(packet, 'bthci_cmd.bd_addr'))
        if address and opcode in CREATE_CONNECTION:
            self._start(scope, 'Bluetooth connection', address, opcode, event, time)
        elif address and opcode == REMOTE_NAME:
            self._start(scope, 'Bluetooth remote name', address, opcode, event, time)
        elif opcode in PAIRING_REPLIES:
            if session := self.pairing.get((scope, address)):
                self._add(session, [event], time)
        else:
            self._record_link_event(scope, _integer(_show(_single(packet, 'bthci_cmd.connection_handle'))), event, time)

    def _record_link_event(self, scope, handle, event, time):
        link = self.links.get((scope, handle))
        if link and link[1]:
            self._add(link[1], [event], time)

    def _event(self, packet, event, scope, time, node_ids):
        code = _integer(_show(_single(packet, 'bthci_evt.code')))
        address = _show(_single(packet, 'bthci_evt.bd_addr'))
        handle = _integer(_show(_single(packet, 'bthci_evt.connection_handle')))
        node = _single(packet, 'bthci_evt.status')
        status = _integer(_show(node))
        field_id = node_ids[node] if node is not None else None
        if code == 0x0F and status is not None:
            self._command_status(scope, _integer(_show(_single(packet, 'bthci_evt.opcode'))),
                                 event, time, status, field_id)
        elif code == 0x03 and address and status is not None:
            self._connection_complete(scope, address, handle, event, time, status, field_id)
        elif code == 0x05 and handle is not None and status is not None:
            self._disconnection_complete((scope, handle), event, time, status, field_id)
        elif code == 0x07 and address and status is not None:
            if session := self._complete(scope, 'Bluetooth remote name', address):
                self._add(session, [event], time)
                self._finish(session, 'failure' if status else 'success',
                             f'Remote name status 0x{status:02x}' if status else 'Remote name received',
                             (event, field_id))
        elif code in PAIRING_EVENTS and address:
            key = (scope, address)
            if session := self.pairing.get(key):
                self._add(session, [event], time)
            else:
                self.pairing[key] = self._new('Bluetooth pairing', address, event, time)
        elif code == 0x06 and status is not None:
            link = self.links.get((scope, handle))
            if link and (session := self.pairing.pop((scope, link[0]), None)):
                self._add(session, [event], time)
                self._finish(session, 'failure' if status else 'success',
                             f'Authentication status 0x{status:02x}' if status else 'Authentication completed',
                             (event, field_id))
        else:
            self._record_link_event(scope, handle, event, time)

    def results(self):
        for (scope, _), session in self.acl.items():
            if self.latest[scope] - session['last'] > ACL_IDLE_SECONDS:
                self._finish(session, 'timeout', 'ACL idle interval exceeded')
        results = []
        for session in self.sessions:
            first, first_match = session['events'][0]
            last, last_match = session['events'][-1]
            ids = list(dict.fromkeys(message['id'] for message, _ in session['events']))
            terminal = session['terminal']
            outcome = session['outcome']
            results.append({
                'id': session['id'], 'kind': 'fxt', 'name': session['name'], 'reason': session['reason'],
                'includedByTemplate': True, 'caller': first['source'], 'callee': first['target'],
                'callId': session['key'], 'firstFrame': first_match['frame'], 'lastFrame': last_match['frame'],
                'startTime': first['timestamp'], 'endTime': last['timestamp'], 'outcome': outcome,
                'messageIds': ids, 'messageCount': len(ids), 'branches': [],
                'results': {outcome: _witness(*terminal)} if terminal else {},
            })
        return results

"""Template-defined session views over correlated capture observations."""
from dataclasses import dataclass
from decimal import Decimal, InvalidOperation
import itertools

from utils.capture_fxt_rules import FxtEvaluationError, _enabled, _pattern, _search, _skip, _text


@dataclass(frozen=True, slots=True)
class KeyField:
    name: str
    skip: int

    @classmethod
    def read(cls, element):
        return cls(_text(element), _skip(element))

    def values(self, observed):
        return tuple(value for node in observed(self.name, self.skip) if (value := node.get('show') or node.get('value')))


class Qualifier:
    def __init__(self, element):
        self.field = KeyField.read(element)
        self.exact = frozenset(value.strip() for value in element.get('value', '').split(',') if value.strip())
        self.pattern = _pattern(element.get('value-regex'))
        self.low = int(element.get('value-min')) if element.get('value-min') is not None else None
        self.high = int(element.get('value-max')) if element.get('value-max') is not None else None
        self.absent = _enabled(element, 'not-exists')

    def accepts(self, observed):
        values = self.field.values(observed)
        if self.absent:
            return not values
        for value in values:
            if self.exact and value not in self.exact:
                continue
            if self.pattern and _search(self.pattern, value) is None:
                continue
            if self.low is not None and (not value.isdecimal() or int(value) < self.low):
                continue
            if self.high is not None and (not value.isdecimal() or int(value) > self.high):
                continue
            return True
        return False


class KeyGroup:
    def __init__(self, element):
        self.fallback = _enabled(element, 'fallback')
        self.fields = tuple(KeyField.read(field) for field in element.findall('field'))

    def values(self, observed):
        if self.fallback:
            for field in self.fields:
                if values := field.values(observed):
                    return tuple((value,) for value in values)
            return ()
        columns = [field.values(observed) for field in self.fields]
        if not columns or not all(columns):
            return ()
        size = max(map(len, columns))
        # Values from one layer align by decoded unit. A common singleton
        # applies to each unit. Ambiguous columns cannot prove a composite key.
        if not all(len(column) in (1, size) for column in columns):
            return ()
        return tuple(zip(*(column if len(column) == size else column * size for column in columns)))


class SessionType:
    def __init__(self, element):
        self.name = element.get('name')
        if not self.name:
            raise FxtEvaluationError('An FXT session type has no name.')
        self.direction_agnostic = element.get('direction-agnostic') != 'false'
        self.auto_start = _enabled(element, 'auto-start')
        self.max_duration = self.timeout(element, 'max-duration')
        self.idle_timeout = self.timeout(element, 'idle-timeout')
        self.qualifiers = tuple((any if group.get('logic') == 'or' else all,
                                 tuple(Qualifier(field) for field in group.findall('field')))
                                for group in element.findall('qualify'))
        self.keys = tuple({item.tag: KeyGroup(item) for item in key} for key in element
                          if key.tag in ('key', 'fallback-key'))

    @staticmethod
    def timeout(element, name):
        try:
            value = Decimal(element.get(name, '0'))
        except InvalidOperation:
            value = Decimal('NaN')
        if not value.is_finite() or value < 0:
            raise FxtEvaluationError(f'An FXT session has an invalid {name} value.')
        return value

    def identities(self, observed):
        if not all(combine(field.accepts(observed) for field in fields) for combine, fields in self.qualifiers):
            return ()
        for index, key in enumerate(self.keys):
            source = key['source'].values(observed) if 'source' in key else ((),)
            destination = key['destination'].values(observed) if 'destination' in key else ((),)
            protocol = key['protocol'].values(observed) if 'protocol' in key else ((),)
            if not source or not destination or not protocol:
                continue
            if len(source) * len(destination) * len(protocol) > 256:
                return ()
            identities = []
            for src, dst, selector in itertools.product(source, destination, protocol):
                pair = tuple(sorted((src, dst))) if self.direction_agnostic else (src, dst)
                identities.append((index, pair, selector))
            return tuple(dict.fromkeys(identities))
        return ()


class TemplateSessions:
    def __init__(self, program):
        self.program = program
        self.active = {}
        self.finished = []
        self.latest = {}
        self.sequence = 0

    def observe_frame(self, location, timestamp):
        scope = (location.get('sectionNumber', ''), location['interfaceId'])
        self.latest[scope] = max(self.latest.get(scope, timestamp), timestamp)
        return scope

    def record(self, match, packet, message, projected, scope, timestamp):
        rule = match.rule
        session_type = self.program.sessions.get(rule.session_type or self.program.default)
        if session_type is None:
            return
        identities = session_type.identities(lambda name, skip=0: packet.values(match.scope, name, skip))
        for identity in identities:
            key = (scope, session_type.name, identity)
            current = self.active.get(key)
            if current and session_type.idle_timeout and timestamp - current['last'] > session_type.idle_timeout:
                self.finish(key, 'timeout', 'idle')
                current = None
            if current is None:
                if not rule.start and (rule.stop or not session_type.auto_start):
                    continue
                self.sequence += 1
                self.active[key] = current = {'id': f'fxt{self.sequence}', 'first': timestamp, 'last': timestamp,
                                              'started': rule.start, 'events': {}}
            current['last'] = max(timestamp, current['last'])
            current['events'].setdefault(message['id'], (message, projected))
            if rule.stop:
                outcome, _, reason = rule.result.partition('::')
                if session_type.max_duration and timestamp - current['first'] > session_type.max_duration:
                    outcome = 'late'
                self.finish(key, outcome, reason, (message, projected))

    def finish(self, key, outcome, reason, terminal=None):
        scope, session_type, (_, endpoints, protocol) = key
        session = self.active.pop(key)
        self.finished.append((session, session_type, endpoints, protocol, outcome, reason, terminal))

    def results(self):
        for (scope, name, identity), session in list(self.active.items()):
            session_type = self.program.sessions[name]
            last = self.latest[scope]
            if session_type.idle_timeout and last - session['last'] > session_type.idle_timeout:
                outcome, reason = 'timeout', 'idle'
            elif session_type.max_duration and last - session['first'] > session_type.max_duration:
                outcome, reason = 'timeout', 'max-duration'
            else:
                outcome, reason = 'incomplete', 'no-close' if session['started'] else 'mid-capture'
            self.finish((scope, name, identity), outcome, reason)
        result = []
        for session, name, endpoints, protocol, outcome, reason, terminal in self.finished:
            events = list(session['events'].values())
            message_ids = list(session['events'])
            first, first_match = events[0]
            _, last_match = events[-1]
            parties = [item['text'] for item in first_match.get('endpoints', ())]
            caller, callee = parties or [first['source'], first['target']]
            terminal_result = {}
            if terminal:
                message, match = terminal
                terminal_result[outcome] = {'messageId': message['id'], 'frame': match['frame'],
                                             'fieldId': match['fieldId'], 'status': match['title'],
                                             'sender': message['source'], 'recipient': message['target']}
            result.append({'id': session['id'], 'kind': 'fxt', 'name': name, 'reason': reason,
                           'includedByTemplate': not self.program.outcomes or outcome in self.program.outcomes,
                           'caller': caller, 'callee': callee, 'callId': ' · '.join(protocol),
                           'firstFrame': first_match['frame'], 'lastFrame': last_match['frame'],
                           'startTime': str(session['first']), 'endTime': str(session['last']), 'outcome': outcome,
                           'messageCount': len(message_ids), 'messageIds': message_ids,
                           'results': terminal_result, 'branches': []})
        return result

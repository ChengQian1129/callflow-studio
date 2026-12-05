"""Evaluate FXT data rules against the importer's existing decoded packets."""
from collections import defaultdict
from dataclasses import dataclass
import re
from time import monotonic
import xml.etree.ElementTree as ET

import regex


TRANSPORTS = {
    'message': (),
    'tcp-message': ('ip', 'tcp'), 'tcpv6-message': ('ipv6', 'tcp'),
    'udp-message': ('ip', 'udp'), 'udpv6-message': ('ipv6', 'udp'),
    'sctp-message': ('ip', 'sctp'), 'sctpv6-message': ('ipv6', 'sctp'),
    'ip-message': ('ip',), 'ipv6-message': ('ipv6',),
    'mac-message': ('eth',), 'wifi-message': ('wlan',),
}
FRAME_CONTEXT = {'geninfo', 'frame', 'eth', 'sll', 'sll2', 'wlan', 'ip', 'ipv6', 'tcp', 'udp', 'sctp'}
DOLLAR_GROUP = re.compile(r'\$\$|\$\{([A-Za-z_][A-Za-z_0-9]*|[0-9]+)\}|\$([0-9]+|[A-Za-z_][A-Za-z_0-9]*)')
REGEX_TIMEOUT = .015
MAX_RESULTS_PER_PACKET = 256


class FxtEvaluationError(ValueError):
    pass


def _text(element):
    return (element.text or '').strip()


def _enabled(element, attr):
    return element.get(attr) == 'true'


def _pattern(source):
    if source is None:
        return None
    try:
        return regex.compile(source)
    except regex.error as exc:
        raise FxtEvaluationError(f'Invalid FXT regular expression: {exc.msg}.') from None


def _search(pattern, value):
    try:
        return pattern.search(value, timeout=REGEX_TIMEOUT)
    except TimeoutError:
        raise FxtEvaluationError('An FXT regular expression exceeded its execution limit.') from None


def _render(replacement, match):
    def substitute(token):
        key = token[1] or token[2]
        if key is None:
            return '$'
        try:
            return match.group(int(key) if key.isdecimal() else key) or ''
        except IndexError:
            return ''
    return DOLLAR_GROUP.sub(substitute, replacement)[:4096]


def _skip(element):
    try:
        value = int(element.get('skip-inner', element.get('skip', '0')))
    except ValueError:
        value = -1
    if not 0 <= value <= 64:
        raise FxtEvaluationError('An FXT field has an invalid layer offset.')
    return value


@dataclass(frozen=True, slots=True)
class Extraction:
    name: str
    brief: bool
    pattern: object
    replacement: str | None
    skip: int
    accepted_values: frozenset[str] | None = None

    @classmethod
    def read(cls, element):
        return cls(_text(element), element.get('display') == 'brief', _pattern(element.get('match')),
                   element.get('replace'), _skip(element))

    def value(self, node):
        brief = node.get('show') or node.get('value') or node.get('showname') or self.name
        value = brief if self.brief else node.get('showname') or brief
        if self.accepted_values is not None and value not in self.accepted_values:
            return None
        match = _search(self.pattern, value) if self.pattern else None
        if self.pattern and match is None:
            return None
        return _render(self.replacement, match) if self.replacement is not None and match else value[:4096]

    def extract(self, observed):
        nodes = observed(self.name, self.skip)
        return [(value, node) for node in nodes if (value := self.value(node)) is not None]


@dataclass(frozen=True, slots=True)
class Parameter:
    label: Extraction
    value: Extraction | None
    required: bool

    @classmethod
    def read(cls, element):
        name, value = element.find('name'), element.find('value')
        if (name is None) != (value is None):
            raise FxtEvaluationError('An FXT parameter must provide both name and value.')
        if name is not None:
            return cls(Extraction.read(name), Extraction.read(value), False)
        return cls(Extraction.read(element), None, _enabled(element, 'required'))

    def extract(self, observed):
        labels = self.label.extract(observed)
        if self.value is None:
            return [(label, (node,)) for label, node in labels]
        return [(f'{label}: {value}', (label_node, value_node))
                for (label, label_node), (value, value_node) in zip(labels, self.value.extract(observed))]


@dataclass(frozen=True, slots=True)
class Endpoint:
    address: Extraction
    port: Extraction | None

    @classmethod
    def read(cls, element):
        if element is None or element.find('address') is None:
            raise FxtEvaluationError('A generic FXT rule needs a source and destination address.')
        port = element.find('port')
        return cls(Extraction.read(element.find('address')), Extraction.read(port) if port is not None else None)

    def extract(self, observed):
        address = next(iter(self.address.extract(observed)), None)
        if not address or not address[0]:
            return None
        port = next(iter(self.port.extract(observed)), None) if self.port else None
        return (f'{address[0]}:{port[0]}' if port else address[0], (address[1], port[1]) if port else (address[1],))


class PacketFields:
    def __init__(self, packet, parents, *, ftp_data_fields=False):
        self.packet = packet
        self.parents = parents
        self.all = defaultdict(list)
        self.scopes = defaultdict(lambda: defaultdict(list))
        self.owners = {}
        self.order = {}
        self.context = defaultdict(list)
        ftp_data = packet.findall("proto[@name='ftp-data']") if ftp_data_fields else []
        generated_owner = ftp_data[0] if len(ftp_data) == 1 else None
        generated_fields = set()
        if generated_owner is not None:
            siblings = iter(packet)
            for sibling in siblings:
                if sibling is generated_owner:
                    break
            for sibling in siblings:
                if sibling.get('name') != 'fake-field-wrapper':
                    break
                generated_fields.update(node for node in sibling if node.get('name', '').startswith('ftp-data.')
                                        and node.get('pos') == generated_owner.get('pos'))
        stack = [(packet, packet)]
        while stack:
            node, scope = stack.pop()
            if node.tag in ('proto', 'geninfo'):
                scope = node
            if node.get('name') == 'http2.stream':
                scope = node
            if node in generated_fields:
                scope = generated_owner
            if name := node.get('name'):
                self.owners[node] = scope
                self.order[node] = len(self.order)
                self.all[name].append(node)
                self.scopes[scope][name].append(node)
                if scope.get('name') in FRAME_CONTEXT or scope.tag == 'geninfo':
                    self.context[name].append(node)
            stack.extend((child, scope) for child in reversed(list(node)))
        self.transports = {node.get('name') for node in packet if node.tag == 'proto'}

    def values(self, scope, name, skip=0):
        if skip:
            # Skip layers, not repetitions of a field within one layer.
            occurrences = self.all.get(name, ())
            layers = list(dict.fromkeys(self.owners[node] for node in occurrences))
            if skip >= len(layers):
                return ()
            return self.scopes[layers[-1 - skip]][name]
        while scope is not self.packet:
            if values := self.scopes.get(scope, {}).get(name):
                return values
            scope = self.parents[scope]
        return self.context.get(name, ())

    def owner(self, node):
        node = self.owners[node]
        while node.tag != 'proto' and node in self.parents:
            node = self.parents[node]
        return node


class Rule:
    def __init__(self, ordinal, element, attributes, base, auto_v6):
        self.ordinal = ordinal
        self.transport = TRANSPORTS[element.tag]
        self.auto_v6 = auto_v6 and attributes.get('single-stack') != 'true'
        self.priority = int(attributes.get('priority', '0'))
        opcode = element.find('opcode')
        if opcode is None or not _text(opcode):
            raise FxtEvaluationError('An FXT message rule has no opcode selector.')
        self.opcode = Extraction.read(opcode)
        params = {tuple(_text(x) for x in param) or (_text(param),): param for param in base.findall('param')} if base is not None else {}
        params.update({tuple(_text(x) for x in param) or (_text(param),): param for param in element.findall('param')})
        self.parameters = tuple(Parameter.read(param) for param in params.values())
        self.repeat_opcode_as_parameter = any(param.label.name == self.opcode.name for param in self.parameters)
        remark = element.find('remark')
        if remark is None and base is not None:
            remark = base.find('remark')
        self.remark = Extraction.read(remark) if remark is not None else None
        self.endpoints = tuple(Endpoint.read(element.find(side)) for side in ('source', 'destination')) if not self.transport else ()
        self.session_type = attributes.get('session-type')
        self.start = attributes.get('session-start') == 'true'
        self.stop = attributes.get('session-stop') == 'true'
        self.result = attributes.get('session-result', 'incomplete::no-result')
        self.hidden = attributes.get('filter') == 'true'
        self.bookmark = attributes.get('bookmark') == 'true'
        self.style = attributes.get('style', '')

    def applies(self, packet):
        if all(layer in packet.transports for layer in self.transport):
            return True
        return (self.auto_v6 and self.transport[:1] == ('ip',) and 'ipv6' in packet.transports
                and all(layer in packet.transports for layer in self.transport[1:]))

@dataclass(slots=True)
class NativeRule:
    """A decoder-field selection authored directly as a Callflow rule."""

    ordinal: int
    opcode: Extraction
    parameters: tuple
    priority: int = 0
    repeat_opcode_as_parameter: bool = False
    endpoints: tuple = ()
    remark: Extraction | None = None
    session_type: str | None = None
    start: bool = False
    stop: bool = False
    result: str = 'incomplete::no-result'
    hidden: bool = False
    bookmark: bool = False
    style: str = ''

    def applies(self, packet):
        return True


def _match_rule(self, packet):
        if not self.applies(packet):
            return
        opcodes = packet.all[self.opcode.name]
        for index, opcode in enumerate(opcodes):
            title = self.opcode.value(opcode)
            if not title:
                continue
            scope = packet.owners[opcode]
            start = packet.order[opcode]
            end = packet.order[opcodes[index + 1]] if index + 1 < len(opcodes) else float('inf')

            def observed(name, skip=0):
                values = packet.values(scope, name, skip)
                if skip or self.repeat_opcode_as_parameter:
                    return [node for node in values if node is not opcode]
                if len(opcodes) > 1 and any(packet.owners[node] is scope for node in opcodes[max(0, index - 1):index + 2] if node is not opcode):
                    # Repeated units in the same decoded layer own fields up to
                    # the next opcode, even when that opcode fails its regex.
                    return [node for node in values if packet.owners[node] is not scope or
                            (node is not opcode and (index == 0 or packet.order[node] >= start) and packet.order[node] < end)]
                return values

            endpoints = tuple(endpoint.extract(observed) for endpoint in self.endpoints)
            if any(endpoint is None for endpoint in endpoints):
                continue
            extracted = [param.extract(observed) for param in self.parameters]
            if any(param.required and not values for param, values in zip(self.parameters, extracted)):
                continue
            yield RuleMatch(self, packet.owner(opcode), scope, opcode, title, endpoints,
                            [item for values in extracted for item in values],
                            self.remark.extract(observed) if self.remark else ())


@dataclass(slots=True)
class RuleMatch:
    rule: Rule
    owner: ET.Element
    scope: ET.Element
    opcode: ET.Element
    title: str
    endpoints: tuple
    parameters: list
    remarks: list

    def project(self, node_ids, frame):
        def rendered(value, nodes):
            return {'text': value, 'fieldIds': [node_ids[node] for node in nodes]}

        return {'rule': self.rule.ordinal, 'frame': frame, 'title': self.title,
                'fieldId': node_ids[self.opcode], 'hidden': self.rule.hidden,
                'bookmark': self.rule.bookmark, 'style': self.rule.style,
                'parameters': [rendered(text, nodes) for text, nodes in self.parameters],
                'remarks': [rendered(text, (node,)) for text, node in self.remarks],
                **({'endpoints': [rendered(text, nodes) for text, nodes in self.endpoints]} if self.endpoints else {})}


class AnalysisProgram:
    def __init__(self, rules, *, multi_match=False, sessions=None, default=None, outcomes=()):
        self.rules = defaultdict(list)
        for rule in rules:
            self.rules[rule.opcode.name].append(rule)
        self.multi_match = multi_match
        self.sessions = sessions or {}
        self.default = default
        self.outcomes = frozenset(outcomes)
        self.deadline = monotonic() + 120

    def match(self, packet, *, max_results=MAX_RESULTS_PER_PACKET):
        if monotonic() > self.deadline:
            raise FxtEvaluationError('Analysis rules exceeded their execution limit.')
        candidates = (rule for name in packet.all for rule in self.rules.get(name, ()))
        result = defaultdict(list)
        count = 0
        for rule in sorted(candidates, key=lambda item: (-item.priority, item.ordinal)):
            matched = False
            for match in _match_rule(rule, packet):
                result[match.owner].append(match)
                matched = True
                count += 1
                if count > max_results:
                    raise FxtEvaluationError('A packet matched too many analysis rules or decoded units.')
            if matched and not self.multi_match:
                break
        return result


class FxtProgram(AnalysisProgram):
    def __init__(self, root):
        from utils.capture_fxt_sessions import SessionType
        rules, sessions = [], {}
        default = None
        outcomes = ()
        bases = {element.get('name'): element for element in root.findall('message-base')}
        ordinal = 0
        try:
            for element in root:
                if element.tag == 'session-type':
                    session = SessionType(element)
                    sessions[session.name] = session
                    if _enabled(element, 'default'):
                        default = session.name
                    continue
                if element.tag == 'session-filter':
                    outcomes = element.get('outcome-in', '').split()
                    continue
                group = element.tag == 'template-group'
                for child in element if group else (element,):
                    if child.tag not in TRANSPORTS:
                        continue
                    attributes = {**element.attrib, **child.attrib} if group else child.attrib
                    ordinal += 1
                    rule = Rule(ordinal, child, attributes, bases.get(attributes.get('extends')), _enabled(root, 'auto-v6'))
                    rules.append(rule)
        except FxtEvaluationError:
            raise
        except ValueError as exc:
            raise FxtEvaluationError(f'An FXT rule contains an invalid value: {exc}.') from None
        super().__init__(rules, multi_match=_enabled(root, 'multi-match'), sessions=sessions,
                         default=default, outcomes=outcomes)

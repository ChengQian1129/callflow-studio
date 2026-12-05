"""Read-only views of a completed private import or its selected Case observations."""
from collections import defaultdict
import gzip
import json
from pathlib import Path
import re
from urllib.parse import urlencode

from database import TestCase
from utils.capture_import import MESSAGE_ID, capture_binding_matches, decode_revision
from utils.content_access import visible_case


class CaptureReadError(Exception):
    def __init__(self, message, status=400):
        super().__init__(message)
        self.status = status


STALE = 'This capture or Case has changed. Open a new Preview link or reconnect MCP.'
HASH = re.compile(r'[a-f0-9]{64}')
FRAME_PAGE_SIZE = 25
FIELD_PAGE_CHARS = 24_000


def text_arg(value, max_length):
    if not isinstance(value, str) or len(value) > max_length:
        raise CaptureReadError('Invalid capture reading arguments.')
    return value


def int_arg(value, minimum, maximum=2**53 - 1):
    if type(value) is not int or not minimum <= value <= maximum:
        raise CaptureReadError('Invalid capture reading arguments.')
    return value


def exact_args(value, allowed):
    if not isinstance(value, dict) or value.keys() - allowed:
        raise CaptureReadError('Invalid capture reading arguments.')
    return value


def field_nodes(roots):
    stack = [(None, node) for node in reversed(roots)]
    while stack:
        parent, node = stack.pop()
        yield parent, node
        stack.extend((node['id'], child) for child in reversed(node.get('children', [])))


def field_page(roots, field_id, index, offset):
    if field_id:
        for _, node in field_nodes(roots):
            if node['id'] == field_id:
                roots = [node]
                break
        else:
            raise FileNotFoundError
    rows, size = [], 0
    for position, (parent_id, node) in enumerate(field_nodes(roots)):
        if position < index:
            continue
        row = {'parentId': parent_id, 'field': {key: value for key, value in node.items() if key != 'children'}}
        encoded = json.dumps(row, ensure_ascii=True, separators=(',', ':'))
        if len(encoded) > FIELD_PAGE_CHARS or offset:
            if rows:
                return {'fields': rows, 'next': {'index': position, 'offset': 0}}
            if offset >= len(encoded):
                raise CaptureReadError('Invalid capture field cursor.')
            end = min(offset + FIELD_PAGE_CHARS, len(encoded))
            return {'fields': [], 'fragment': {'fieldId': node['id'], 'text': encoded[offset:end]},
                    'next': {'index': position, 'offset': end} if end < len(encoded)
                    else {'index': position + 1, 'offset': 0}}
        if len(rows) >= 40 or size + len(encoded) > FIELD_PAGE_CHARS:
            return {'fields': rows, 'next': {'index': position, 'offset': 0}}
        rows.append(row)
        size += len(encoded)
    if offset:
        raise CaptureReadError('Invalid capture field cursor.')
    return {'fields': rows, 'next': None}


class CaptureRead:
    def __init__(self, store, user, asset_id, case_id=None, *, expected=None):
        self.store = store
        self.owner = user.id
        self.asset_id = asset_id
        self.case = None
        if case_id is not None:
            case = TestCase.query.filter_by(id=int_arg(case_id, 1), user_id=user.id, is_public=False).first()
            if case is None or not visible_case(case, user):
                raise FileNotFoundError
            self.case = case
        self.job = store.read(self.owner, asset_id)
        if self.case:
            if expected is not None and self.case.revision != expected.get('caseRevision'):
                raise CaptureReadError(STALE, 409)
            self.case_steps = self._case_steps()
            if not self.case_steps:
                raise FileNotFoundError
        if self.job['state'] != 'ready':
            raise CaptureReadError('This capture is not ready for review.', 409)
        directory = store.result_directory(self.owner, asset_id)
        revision = decode_revision(self.job, directory)
        self.resource = {'assetId': asset_id, 'pcapSha256': self.job['sha256'], 'decodeRevision': revision}
        self.title = Path(self.job['filename']).stem
        if self.case:
            self.resource.update(caseId=self.case.id, caseRevision=self.case.revision)
            self.title = self.case.name
        if expected is not None and self.resource != expected:
            raise CaptureReadError(STALE, 409)
        if self.case:
            self.case_messages = defaultdict(list)
            for step_id, capture in self.case_steps:
                self.case_messages[capture['messageIds'][0]].append(step_id)
            observations = store.observations(self.owner, asset_id, list(self.case_messages))
            if any(
                (message := observations.get(capture['messageIds'][0])) is None
                or not capture_binding_matches(self.job, asset_id, message, capture, revision)
                for _, capture in self.case_steps
            ):
                raise CaptureReadError(STALE, 409)

    def _case_steps(self):
        try:
            content = json.loads(self.case.content)
        except (ValueError, TypeError):
            raise FileNotFoundError from None
        sequence = content.get('sequence') if isinstance(content, dict) else None
        if not isinstance(sequence, list):
            raise FileNotFoundError
        steps = {}
        for step in sequence:
            if not isinstance(step, dict) or step.get('type') != 'message':
                continue
            capture = step.get('capture')
            if not isinstance(capture, dict) or capture.get('assetId') != self.asset_id:
                continue
            step_id, message_ids = step.get('id'), capture.get('messageIds')
            if (not isinstance(step_id, str) or not 0 < len(step_id) <= 256 or step_id in steps
                    or not isinstance(message_ids, list) or len(message_ids) != 1
                    or not isinstance(message_ids[0], str) or not MESSAGE_ID.fullmatch(message_ids[0])):
                raise CaptureReadError(STALE, 409)
            steps[step_id] = capture
        return list(steps.items())

    def list(self, args):
        exact_args(args, {'search', 'protocol', 'frame', 'page', 'ranUeId', 'amfUeId', 'sctpScope',
                          'sipMethod', 'sipStatus'})
        query = text_arg(args.get('search', ''), 512).strip()
        if 'frame' in args:
            if query:
                raise CaptureReadError('Use either a frame or a search expression.')
            query = str(int_arg(args['frame'], 1))
        context = {key: text_arg(args.get(key, ''), 48) for key in
                   ('ranUeId', 'amfUeId', 'sctpScope', 'sipMethod', 'sipStatus')}
        page = self.store.list_messages(self.owner, self.asset_id, int_arg(args.get('page', 0), 0, 250_000),
                                        query, text_arg(args.get('protocol', ''), 32), context,
                                        allowed_ids=self.case_messages if self.case else None,
                                        page_size=FRAME_PAGE_SIZE, reading=True)
        if self.case:
            for message in page['messages']:
                message['stepIds'] = self.case_messages[message['id']]
        return {'resource': self.resource, **page}

    def read(self, args):
        exact_args(args, {'messageId', 'fieldId', 'cursor'})
        identity = text_arg(args.get('messageId'), 50)
        if not MESSAGE_ID.fullmatch(identity) or (self.case and identity not in self.case_messages):
            raise FileNotFoundError
        observation = self.store.observations(self.owner, self.asset_id, [identity]).get(identity)
        if not observation:
            raise FileNotFoundError
        field_id = text_arg(args.get('fieldId', ''), 1024)
        cursor = exact_args(args.get('cursor', {}), {'index', 'offset'})
        index = int_arg(cursor.get('index', 0), 0)
        offset = int_arg(cursor.get('offset', 0), 0)
        roots = self._field_roots(identity, observation)
        return {'resource': self.resource, 'observation': self._coordinates(observation),
                **field_page(roots, field_id, index, offset)}

    def _field_roots(self, identity, observation, *, packet=False):
        path = self.store.detail_file(self.owner, self.asset_id, identity)
        opener = gzip.open if path.suffix == '.gz' else open
        with opener(path, 'rb') as fields:
            roots = json.load(fields)['fields']
        if self.case and not packet:
            allowed_roots = set(observation.get('readingFieldIds', []))
            roots = [node for _, node in field_nodes(roots) if node['id'] in allowed_roots]
        return roots

    def field_path(self, identity, field_id):
        if self.case and identity not in self.case_messages:
            raise FileNotFoundError
        observation = self.store.observations(self.owner, self.asset_id, [identity]).get(identity)
        if not observation:
            raise FileNotFoundError
        scoped = self._field_roots(identity, observation)
        if not any(node['id'] == field_id for _, node in field_nodes(scoped)):
            raise FileNotFoundError
        # The browser resolves the path against the full decode. Authorize the
        # leaf against the Case projection first, then return its ancestors.
        path = self.store.detail_file(self.owner, self.asset_id, identity)
        opener = gzip.open if path.suffix == '.gz' else open
        with opener(path, 'rb') as fields:
            roots = json.load(fields)['fields']
        parents = {}
        for parent, node in field_nodes(roots):
            parents[node['id']] = parent
            if node['id'] == field_id:
                result = []
                while field_id is not None:
                    result.append(field_id)
                    field_id = parents[field_id]
                return list(reversed(result))
        raise FileNotFoundError

    @staticmethod
    def _coordinates(observation):
        result = {key: observation[key] for key in ('id', 'protocol', 'messageName', 'source', 'target',
                                                     'frames', 'packetLocations', 'decoderOccurrence', 'warnings')}
        if sender := observation.get('sipParticipants', {}).get('responseSender'):
            result['responseSender'] = sender
        if observation.get('templateFieldIds'):
            result['templateFieldIds'] = observation['templateFieldIds']
        return result

    def preview(self, args, *, browser=False):
        key = 'stepId' if self.case else 'messageId'
        exact_args(args, {key, 'viewRef', 'move'})
        reference = args.get('viewRef')
        if reference is not None:
            exact_args(reference, {'resource', key})
            if key in args:
                raise CaptureReadError('Use one focus or a view reference.')
            if reference.get('resource') != self.resource:
                raise CaptureReadError(STALE, 409)
        focus_data = reference if reference is not None else args
        if key not in focus_data:
            raise CaptureReadError(f'Select the observation by {key}.')
        focus = text_arg(focus_data[key], 256)
        move = args.get('move')
        if move not in (None, 'previous', 'next'):
            raise CaptureReadError('Invalid Preview direction.')
        if self.case:
            steps, focus_id, all_keys = self._case_preview(focus, move)
        else:
            if not MESSAGE_ID.fullmatch(focus):
                raise FileNotFoundError
            if focus not in self.store.observations(self.owner, self.asset_id, [focus]):
                raise FileNotFoundError
            projection = self.store.project(self.owner, self.asset_id, None, review=True, focus_message=focus)
            all_keys = projection['exchangeIds']
            steps = [step for step in projection['steps'] if step['capture']['messageIds'][0] in all_keys]
            focus = self._move(all_keys, focus, move)
            focus_id = next(step['id'] for step in steps if step['capture']['messageIds'][0] == focus)
        if self.case:
            focus = focus_id
        index = all_keys.index(focus)
        view = {**self.resource, key: focus}
        result = {'resource': self.resource, 'title': self.title, 'focusId': focus_id,
                  'previous': all_keys[index - 1] if index else None,
                  'next': all_keys[index + 1] if index + 1 < len(all_keys) else None}
        if browser:
            result['steps'] = steps
        else:
            result['steps'] = [{'stepId': step['id'], 'messageId': step['capture']['messageIds'][0],
                                **{field: step[field] for field in ('protocol', 'messageName', 'source', 'target')},
                                **{field: step['capture'][field] for field in ('frames', 'packetLocations', 'warnings')}}
                               for step in steps]
            result['viewRef'] = {'resource': self.resource, key: focus}
            result['previewPath'] = '/?workspace=studio&view=preview#' + urlencode(
                {'capturePreview': json.dumps(view, separators=(',', ':'))})
        return result

    def _case_preview(self, focus, move):
        keys = [step_id for step_id, _ in self.case_steps]
        focus = self._move(keys, focus, move)
        index = keys.index(focus)
        start = max(0, index - 12)
        selected = self.case_steps[start:index + 13]
        message_ids = [capture['messageIds'][0] for _, capture in selected]
        projection = self.store.project(self.owner, self.asset_id, list(dict.fromkeys(message_ids)), review=True)
        projected = {step['capture']['messageIds'][0]: step for step in projection['steps']}
        return ([{**projected[message_id], 'id': step_id, 'stepNumber': position}
                 for position, ((step_id, _), message_id) in enumerate(zip(selected, message_ids), start + 1)],
                focus, keys)

    @staticmethod
    def _move(keys, focus, move):
        if focus not in keys:
            raise FileNotFoundError
        index = keys.index(focus) + {'previous': -1, 'next': 1, None: 0}[move]
        if not 0 <= index < len(keys):
            raise CaptureReadError('There is no more captured context in this direction.')
        return keys[index]

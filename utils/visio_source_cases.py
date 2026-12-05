"""Curated Visio source Cases and explicitly pinned loopback recording reviews.

The private import file contains aliases and bindings. Only its strict, reviewed
source-case projection can reach shared APIs. No automatic VSDX/raw-text export.
"""
import hashlib
import json
from pathlib import Path
import re
from urllib.parse import urlencode

from flask import current_app, g, request


_LOOPBACK_AUTHORITY = r'(?:localhost|127\.0\.0\.1|\[::1\])(?::[0-9]+)?'


def _text(value):
    return isinstance(value, str) and bool(value.strip())


def valid_source_case(item):
    if not isinstance(item, dict) or set(item) != {
            'kind', 'id', 'title', 'availability', 'reason', 'description', 'coverage', 'notes', 'choices'}:
        return False
    if item['kind'] != 'source_case' or item['availability'] not in ('awaiting_reading', 'unrecorded'):
        return False
    if not all(_text(item[key]) for key in ('id', 'title', 'reason', 'description')):
        return False
    coverage = item['coverage']
    if (not isinstance(coverage, dict) or set(coverage) != {'imported', 'inventoried', 'complete'}
            or coverage['complete'] is not False
            or type(coverage['imported']) is not int or type(coverage['inventoried']) is not int
            or not 0 < coverage['imported'] <= coverage['inventoried']):
        return False
    notes = item['notes']
    if not isinstance(notes, list) or len(notes) != coverage['imported']:
        return False
    if not all(isinstance(note, dict) and set(note) == {'id', 'title', 'text', 'reference'}
               and all(_text(value) for value in note.values()) for note in notes):
        return False
    ids = {note['id'] for note in notes}
    choices = item['choices']
    if len(ids) != len(notes) or not isinstance(choices, list):
        return False
    if not all(isinstance(choice, dict) and set(choice) == {'id', 'axis', 'label', 'reason', 'noteIds'}
               and all(_text(choice[key]) for key in ('id', 'label', 'reason'))
               and choice['axis'] in ('condition', 'failure')
               and isinstance(choice['noteIds'], list)
               and all(isinstance(key, str) and key in ids for key in choice['noteIds']) for choice in choices):
        return False
    return len({choice['id'] for choice in choices}) == len(choices)


def load_source_cases():
    """An explicit path opt-in keeps isolated apps/tests independent of local data."""
    path = current_app.config.get('VISIO_SOURCE_CASES_PATH')
    if not path:
        return []
    try:
        data = json.loads(Path(path).read_text(encoding='utf-8-sig'))
        if data.get('schema_version') != 1 or not isinstance(data.get('cases'), list):
            return []
        result = []
        for entry in data['cases']:
            item = entry.get('case') if isinstance(entry, dict) else None
            if not valid_source_case(item):
                continue
            raw = json.dumps(item, sort_keys=True, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
            if entry.get('shared_content_sha256') != hashlib.sha256(raw).hexdigest():
                continue
            aliases = entry.get('aliases', [])
            if not isinstance(aliases, list) or not all(_text(alias) for alias in aliases):
                continue
            result.append({'case': item, 'aliases': aliases, 'sha256': entry['shared_content_sha256']})
        ids = [entry['case']['id'] for entry in result]
        return result if len(set(ids)) == len(ids) else []
    except (OSError, ValueError, TypeError, AttributeError):
        current_app.logger.warning('Visio source-case import unavailable')
        return []


def _valid_recorded_descriptions(notes, steps, nodes):
    from utils.content_access import public_operation_text_is_safe

    if not isinstance(notes, list):
        return False
    by_id = {step['id']: step for step in steps}
    anchors = {step['id']: (step['stepNumber'], index)
               for index, step in enumerate(steps) if not step.get('background')}
    ids = set(by_id)
    for note in notes:
        if (not isinstance(note, dict) or set(note) != {'type', 'id', 'stepNumber', 'title', 'children', 'annotation'}
                or note['type'] != 'generic' or not _text(note['id']) or note['id'] in ids
                or type(note['stepNumber']) is not int or note['stepNumber'] < 1 or note['children'] != []
                or not _text(note['title']) or not public_operation_text_is_safe(note['title'])):
            return False
        ids.add(note['id'])
        annotation = note['annotation']
        if (not isinstance(annotation, dict) or set(annotation) - {'text', 'source', 'sourceText', 'documentOrder', 'placement', 'targetStepIds', 'evidenceStepIds', 'fieldPath'}
                or not _text(annotation.get('text')) or not public_operation_text_is_safe(annotation['text'])
                or not _text(annotation.get('source')) or not public_operation_text_is_safe(annotation['source'])
                or ('sourceText' in annotation and (not _text(annotation['sourceText']) or not public_operation_text_is_safe(annotation['sourceText'])))
                or type(annotation.get('documentOrder')) is not int):
            return False
        if 'evidenceStepIds' in annotation:
            evidence = annotation['evidenceStepIds']
            if (not isinstance(evidence, list) or not evidence
                    or not all(_text(target) and target in anchors for target in evidence)
                    or len(set(evidence)) != len(evidence)):
                return False
        placement = annotation.get('placement')
        if 'fieldPath' in annotation and placement != {'kind': 'steps'}:
            return False
        if 'placement' not in annotation:
            if 'targetStepIds' in annotation:
                return False
            continue
        if not isinstance(placement, dict):
            return False
        if placement == {'kind': 'steps'} or (set(placement) == {'kind', 'detailsOnly'}
                                             and placement['kind'] == 'steps' and placement['detailsOnly'] is True):
            targets = annotation.get('targetStepIds')
            if (not isinstance(targets, list) or not targets or not all(_text(target) and target in anchors for target in targets)
                    or len(set(targets)) != len(targets)):
                return False
            if 'fieldPath' in annotation:
                path = annotation['fieldPath']
                if len(targets) != 1 or not isinstance(path, list) or not path or not all(_text(identity) for identity in path):
                    return False
                capture = by_id[targets[0]]['capture']
                fields = capture.get('fields', [])
                reading_roots = capture.get('readingFieldIds')
                if reading_roots is not None and path[0] not in reading_roots:
                    return False
                for identity in path:
                    matches = [field for field in fields if field.get('id') == identity]
                    if len(matches) != 1:
                        return False
                    fields = matches[0].get('children', [])
        elif placement.get('kind') in ('node', 'between', 'reference'):
            kind = placement['kind']
            participants = ('startParticipantId', 'endParticipantId') if kind == 'reference' else ('participantId',)
            if set(placement) - {'kind', 'afterStepId', 'beforeStepId', *participants}:
                return False
            boundaries = [placement[key] for key in ('afterStepId', 'beforeStepId') if key in placement]
            owners = [placement[key] for key in participants if key in placement]
            if ('targetStepIds' in annotation or not boundaries or (kind == 'between' and len(boundaries) != 2)
                    or not all(_text(anchor) and anchor in anchors for anchor in boundaries)
                    or (len(boundaries) == 2 and anchors[boundaries[0]] >= anchors[boundaries[1]])
                    or (kind != 'between' and len(owners) != len(participants))
                    or not all(_text(owner) and owner in nodes for owner in owners)
                    or len(set(owners)) != len(owners)):
                return False
        else:
            return False
    return True


def _valid_recorded_reading_groups(steps, notes, checkpoints):
    from utils.content_access import public_operation_text_is_safe

    ordered = sorted(steps, key=lambda step: step['stepNumber'])
    grouped = set()
    for index, step in enumerate(ordered):
        if 'readingGroup' not in step:
            continue
        group = step['readingGroup']
        if (not isinstance(group, dict) or set(group) != {'title', 'memberIds'}
                or not _text(group['title']) or not public_operation_text_is_safe(group['title'])):
            return False
        members = group['memberIds']
        if not isinstance(members, list) or len(members) < 2:
            return False
        run = ordered[index:index + len(members)]
        if (members != [member['id'] for member in run]
                or any(member.get('background') for member in run)
                or grouped.intersection(members) or checkpoints.intersection(members)):
            return False
        occurrences = set()
        for member in run:
            capture = member['capture']
            identities = set(capture['messageIds'])
            if (not capture['pcapSha256'] or not capture['frames']
                    or occurrences.intersection(identities)):
                return False
            occurrences.update(identities)
        member_set = set(members)
        for note in notes:
            annotation = note['annotation']
            placement = annotation.get('placement', {})
            if 'fieldPath' in annotation or placement.get('detailsOnly'):
                continue
            if placement.get('kind') in ('between', 'node', 'reference'):
                after, before = placement.get('afterStepId'), placement.get('beforeStepId')
                if (after in member_set and after != members[-1]) or (before in member_set and before != members[0]):
                    return False
            else:
                targets = set(annotation.get('targetStepIds', []))
                if targets.intersection(member_set) and not member_set.issubset(targets):
                    return False
        grouped.update(member_set)
    return True


def _valid_comparison(comparison, anchors_by_scenario):
    if (not isinstance(comparison, dict) or set(comparison) != {'context', 'checkpoints'}
            or not _text(comparison['context']) or len(anchors_by_scenario) < 2
            or not isinstance(comparison['checkpoints'], list) or not comparison['checkpoints']):
        return False
    labels = set()
    for checkpoint in comparison['checkpoints']:
        if (not isinstance(checkpoint, dict) or set(checkpoint) != {'label', 'readings'}
                or not _text(checkpoint['label']) or checkpoint['label'] in labels
                or not isinstance(checkpoint['readings'], dict) or set(checkpoint['readings']) != set(anchors_by_scenario)):
            return False
        labels.add(checkpoint['label'])
        for identity, reading in checkpoint['readings'].items():
            if (not isinstance(reading, dict) or set(reading) - {'value', 'detail', 'stepId'}
                    or not _text(reading.get('value')) or ('detail' in reading and not _text(reading['detail']))
                    or not _text(reading.get('stepId')) or reading['stepId'] not in anchors_by_scenario[identity]):
                return False
    return True


def _valid_recorded_scenes(scenarios, anchors):
    scenes = scenarios['scenes']
    if not isinstance(scenes, list) or not scenes or 'comparison' in scenarios:
        return False
    scene_ids, assigned = set(), set()
    for scene in scenes:
        if (not isinstance(scene, dict) or not _text(scene.get('id')) or scene['id'] in scene_ids
                or not _text(scene.get('label')) or not _text(scene.get('defaultId'))):
            return False
        ids = scene.get('recordingIds')
        if (not isinstance(ids, list) or not all(_text(identity) for identity in ids)
                or scene['defaultId'] not in ids or len(set(ids)) != len(ids)
                or not set(ids) <= anchors.keys() or assigned.intersection(ids)):
            return False
        if scenarios['defaultId'] in ids and scene['defaultId'] != scenarios['defaultId']:
            return False
        if len(ids) > 1:
            comparison = scene.get('comparison')
            decision = scene.get('decision')
            if (not _valid_comparison(comparison, {identity: anchors[identity] for identity in ids})
                    or not isinstance(decision, dict) or not _text(decision.get('label'))
                    or decision.get('checkpoint') not in {point['label'] for point in comparison['checkpoints']}):
                return False
        elif 'comparison' in scene or 'decision' in scene:
            return False
        scene_ids.add(scene['id'])
        assigned.update(ids)
    return assigned == anchors.keys() and _valid_source_coverage(scenarios)


def _condition_key(conditions):
    if not isinstance(conditions, list) or not all(
            isinstance(row, dict) and _text(row.get('label')) and _text(row.get('value')) for row in conditions):
        return None
    if len({row['label'] for row in conditions}) != len(conditions):
        return None
    return frozenset((row['label'], row['value']) for row in conditions)


def _valid_source_coverage(scenarios):
    coverage = scenarios.get('sourceCoverage', [])
    exclusions = scenarios.get('exclusions', [])
    if not isinstance(coverage, list) or not isinstance(exclusions, list):
        return False
    excluded = []
    for rule in exclusions:
        if not isinstance(rule, dict) or not _text(rule.get('reason')):
            return False
        key = _condition_key(rule.get('when'))
        if key is None or len(key) < 2 or any(
                key <= (_condition_key(scene.get('conditions')) or frozenset()) for scene in scenarios['scenes']):
            return False
        excluded.append(key)
    reviewed = set()
    for rule in coverage:
        if not isinstance(rule, dict) or not _text(rule.get('reason')):
            return False
        key = _condition_key(rule.get('conditions'))
        if not key or key in reviewed or any(exclusion <= key for exclusion in excluded):
            return False
        reviewed.add(key)
    return True


def _load_recording_review(app, root, expected_sha):
    root = Path(root).resolve()
    raw = (root / 'review.json').read_bytes()
    if hashlib.sha256(raw).hexdigest() != expected_sha:
        raise ValueError('Visio recording review digest differs')
    bundle = json.loads(raw)
    packet_bytes = validate_recording_review(app, bundle, lambda capture_id: (root / f'{capture_id}.pcap').read_bytes())
    case = bundle['case']
    scenarios = case['recordedScenarios']
    recordings = {}
    for scenario in scenarios['items']:
        content = scenario.get('content', case['content'])
        steps = {step['id']: step for step in content['steps']}
        capture_id = content['steps'][0]['capture']['captureId']
        recordings[scenario['id']] = (capture_id, content, steps)
    return (bundle, packet_bytes), (expected_sha, recordings)


def install_recording_review(app, root, expected_sha):
    """Load a detached, hash-pinned review, not a production Case release."""
    review, index = _load_recording_review(app, root, expected_sha)
    app.extensions.setdefault('visio_recording_reviews', {})[review[0]['case']['id']] = (review, index)
    return review


def install_recording_review_manifest(app, path):
    """Load explicitly configured reviews against the same curated catalogue."""
    path = Path(path).resolve()
    manifest = json.loads(path.read_bytes())
    if (not isinstance(manifest, dict) or set(manifest) != {'reviews'}
            or not isinstance(manifest['reviews'], list) or not manifest['reviews']):
        raise ValueError('Invalid Visio recording review manifest')
    reviews = dict(app.extensions.get('visio_recording_reviews', {}))
    for item in manifest['reviews']:
        if (not isinstance(item, dict) or set(item) != {'directory', 'sha256'}
                or not _text(item['directory']) or not isinstance(item['sha256'], str)
                or not re.fullmatch(r'[a-f0-9]{64}', item['sha256'])):
            raise ValueError('Invalid Visio recording review reference')
        review, index = _load_recording_review(app, path.parent / item['directory'], item['sha256'])
        case_id = review[0]['case']['id']
        if case_id in reviews:
            raise ValueError('More than one Visio review was configured for a Case')
        reviews[case_id] = (review, index)
    app.extensions['visio_recording_reviews'] = reviews


def validate_recording_review(app, bundle, read_packets):
    from utils.content_access import valid_public_content, public_value_text_is_safe
    from utils.pcap_records import select_pcap_frames

    if (set(bundle) != {'case', 'schema_version', 'source_case_sha256', 'captures'}
            or bundle['schema_version'] != 1):
        raise ValueError('Invalid Visio recording review')
    case, maps = bundle['case'], bundle['captures']
    if set(case) != {'id', 'title', 'content', 'recordedScenarios'} or not public_value_text_is_safe(case):
        raise ValueError('Invalid shared recorded Case')
    scenarios = case['recordedScenarios']
    default = scenarios['defaultId']
    anchors_by_scenario, note_ids_by_scenario, step_ids, packet_bytes = {}, {}, set(), {}
    recordings_with_groups = []
    for scenario in scenarios['items']:
        is_default = scenario['id'] == default
        content = case['content'] if is_default else scenario.get('content')
        if (scenario['id'] in anchors_by_scenario or (is_default and 'content' in scenario)
                or not isinstance(content, dict) or content.get('operations')):
            raise ValueError('Invalid recording in Visio review')
        steps = content.get('steps')
        if not isinstance(steps, list) or not all(isinstance(step, dict) and 'capture' in step for step in steps):
            raise ValueError('Invalid recording in Visio review')
        shared = {key: value for key, value in content.items() if key != 'descriptions'}
        shared['steps'] = [{key: value for key, value in step.items() if key != 'readingGroup'} for step in steps]
        if not valid_public_content(shared):
            raise ValueError('Invalid recording in Visio review')
        notes = content.get('descriptions', [])
        if not _valid_recorded_descriptions(notes, steps, content.get('nodes', [])):
            raise ValueError('Invalid recorded description scope in Visio review')
        note_ids_by_scenario[scenario['id']] = {note['id'] for note in notes}
        anchors = {step['id'] for step in steps if not step.get('background')}
        anchors_by_scenario[scenario['id']] = anchors
        ids = {step['id'] for step in steps}
        if (not {scenario['resultStepId'], scenario['endingStepId']} <= anchors
                or len(steps) != len(ids) or step_ids & ids):
            raise ValueError('Invalid Visio review step identities')
        if any('readingGroup' in step for step in steps):
            recordings_with_groups.append((scenario, steps, notes))
        step_ids.update(ids)
        captures = [step['capture'] for step in steps]
        capture_id = captures[0]['captureId']
        mapping = maps.get(capture_id)
        if (not mapping or capture_id in packet_bytes or not re.fullmatch(r'[a-z0-9-]+', capture_id)
                or any(capture['captureId'] != capture_id or capture['evidenceKind'] != 'pcap_frame'
                       or capture['pcapSha256'] != mapping['original_pcap_sha256'] for capture in captures)):
            raise ValueError('Mixed capture identities in Visio review')
        frames = sorted({frame for capture in captures for frame in capture['frames']})
        expected_map = [{'original_frame': frame, 'download_frame': number} for number, frame in enumerate(frames, 1)]
        pcap = read_packets(capture_id)
        if (expected_map != mapping['frames'] or hashlib.sha256(pcap).hexdigest() != mapping['selected_pcap_sha256']
                or select_pcap_frames(pcap, set(range(1, len(frames) + 1))) != pcap):
            raise ValueError('Visio review selected packet bytes or frame map differ')
        packet_bytes[capture_id] = pcap
    for choice in scenarios.get('unavailable', []):
        if 'noteIdsByRecording' in choice:
            links = choice['noteIdsByRecording']
            if (not isinstance(links, dict) or links.keys() != note_ids_by_scenario.keys()
                    or not all(isinstance(note_id, str) and note_id in note_ids_by_scenario[recording_id]
                               for recording_id, note_id in links.items())):
                raise ValueError('Unbound source alternative description in Visio review')
    if (('sourceCoverage' in scenarios and 'scenes' not in scenarios)
            or ('scenes' in scenarios and not _valid_recorded_scenes(scenarios, anchors_by_scenario))):
        raise ValueError('Unbound recorded scenarios in Visio review')
    if 'comparison' in scenarios and (len(anchors_by_scenario) != 2
                                       or not _valid_comparison(scenarios['comparison'], anchors_by_scenario)):
        raise ValueError('Unbound comparison checkpoints in Visio review')
    comparisons = [scenarios.get('comparison'), *(scene.get('comparison') for scene in scenarios.get('scenes', []))]
    for scenario, steps, notes in recordings_with_groups:
        protected = {scenario['resultStepId'], scenario['endingStepId']}
        for comparison in comparisons:
            if comparison:
                protected.update(checkpoint['readings'][scenario['id']]['stepId']
                                 for checkpoint in comparison['checkpoints'] if scenario['id'] in checkpoint['readings'])
        if not _valid_recorded_reading_groups(steps, notes, protected):
            raise ValueError('Invalid recorded reading group in Visio review')
    if default not in anchors_by_scenario or set(maps) != set(packet_bytes):
        raise ValueError('Unbound Visio review captures')
    with app.app_context():
        if not any(entry['case']['id'] == case['id'] and entry['case']['title'] == case['title']
                   and entry['sha256'] == bundle['source_case_sha256'] for entry in load_source_cases()):
            raise ValueError('Visio review does not match the curated source Case')
    return packet_bytes


def is_loopback_review_request():
    origin = request.headers.get('Origin')
    return (request.remote_addr in ('127.0.0.1', '::1')
            and re.fullmatch(_LOOPBACK_AUTHORITY, request.host, re.IGNORECASE) is not None
            and request.headers.get('Sec-Fetch-Site') != 'cross-site'
            and (not origin or re.fullmatch(rf'https?://{_LOOPBACK_AUTHORITY}', origin, re.IGNORECASE) is not None))


def _recording_review(entry):
    installed = current_app.extensions.get('visio_recording_reviews', {}).get(entry['case']['id'])
    if not installed or installed[0][0]['source_case_sha256'] != entry['sha256'] or not is_loopback_review_request():
        return None
    g.protected_content = True
    return installed


def source_case_recording_reviews():
    if not current_app.extensions.get('visio_recording_reviews') or not is_loopback_review_request():
        return
    for entry in load_source_cases():
        if installed := _recording_review(entry):
            yield installed


def source_case_catalog(query=''):
    rows = []
    for entry in load_source_cases():
        item = entry['case']
        if not query or any(query in text.casefold() for text in [item['title'], *entry['aliases']]):
            row = {'id': item['id'], 'title': item['title']}
            if not _recording_review(entry):
                row.update(kind='source_case', availability=item['availability'])
            rows.append(row)
    return rows


def source_case_detail(case_id):
    entry = next((entry for entry in load_source_cases() if entry['case']['id'] == case_id), None)
    if not entry:
        return None
    review = _recording_review(entry)
    return review[0][0]['case'] if review else entry['case']


def source_case_review_capture(case_id, capture_id, *, frame_map=False, revision=None, recording_id=None):
    entry = next((entry for entry in load_source_cases() if entry['case']['id'] == case_id), None)
    installed = _recording_review(entry) if entry else None
    if installed:
        review, index = installed
        if revision is not None:
            recording = index[1].get(recording_id) if index[0] == revision else None
            if not recording or recording[0] != capture_id:
                return None
        return (review[0]['captures'] if frame_map else review[1]).get(capture_id)
    return None


def source_case_recording_review(case_id):
    if case_id not in current_app.extensions.get('visio_recording_reviews', {}) or not is_loopback_review_request():
        return None
    entry = next((entry for entry in load_source_cases() if entry['case']['id'] == case_id), None)
    return _recording_review(entry) if entry else None


def _review_index(case_id):
    installed = source_case_recording_review(case_id)
    return installed[1] if installed else None


def source_case_scene_directory(case):
    index = _review_index(case['id'])
    if not index:
        return case
    revision, recordings = index
    scenarios = case['recordedScenarios']
    items = [{key: value for key, value in scenario.items() if key != 'content'} for scenario in scenarios['items']]
    return {**case, 'content': {'steps': []}, 'recordedScenarios': {**scenarios, 'items': items},
            'recordingDirectory': {'revision': revision, 'captures': {key: row[0] for key, row in recordings.items()}}}


_TIMELINE_FIELD = re.compile(
    r'^(?:Wireshark: http2\.(?:headers\.(?:method|status|path)|header\.(?:name|value)|'
    r'flags\.end_stream|request_in|response_in)|Decoded field: (?:tcp\.stream|http2\.(?:streamid|request_in)));')


def _timeline_fields(fields, paths, roots):
    """Keep exact locator paths and the decoded facts the existing diagram uses."""
    result = []
    for node in fields:
        node_id = node['id']
        matches = [path[1:] for path in paths if path and path[0] == node_id]
        if node['type'] == 'container':
            children = _timeline_fields(node['children'], matches + (paths if node_id in roots else []), roots)
            if children or matches or node_id in roots:
                result.append({'id': node_id, 'type': 'container', 'label': node['label'],
                               'isExpanded': node.get('isExpanded', False), 'children': children})
        elif (matches or node_id in roots or node_id.startswith('http.')
              or _TIMELINE_FIELD.match(node.get('description') or '')
              or re.match(r'^Message type:.*\(0x[0-9a-f]+\)$', node['label'].strip(), re.I)):
            result.append(node)
    return result


def source_case_recording(case_id, revision, recording_id, *, authoring=False):
    index = _review_index(case_id)
    if not index or index[0] != revision or recording_id not in index[1]:
        return None
    capture_id, content, _ = index[1][recording_id]
    if authoring:
        return {'recordingId': recording_id, 'revision': revision, 'captureId': capture_id, 'content': content}
    paths_by_step = {}
    for note in content.get('descriptions', []):
        annotation = note['annotation']
        if path := annotation.get('fieldPath'):
            paths_by_step.setdefault(annotation['targetStepIds'][0], []).append(path)
    query = urlencode({'revision': revision, 'recording': recording_id})
    base = f'/api/cases/{case_id}/captures/{capture_id}'
    steps = []
    for step in content['steps']:
        capture = step['capture']
        roots = set(capture.get('readingFieldIds', []))
        fields = _timeline_fields(capture['fields'], paths_by_step.get(step['id'], []), roots)
        projected = {key: value for key, value in step.items() if key not in {'optionalIEs', 'mandatoryIEs'}}
        projected['capture'] = {**capture, 'fields': fields, 'sourcePcapUrl': f'{base}/source-pcap?{query}',
                                'detailUrl': f'{base}/messages/{step["id"]}?{query}'}
        steps.append(projected)
    return {'recordingId': recording_id, 'revision': revision, 'captureId': capture_id,
            'content': {**content, 'steps': steps}}


def source_case_recording_message(case_id, capture_id, message_id, revision, recording_id):
    index = _review_index(case_id)
    if not index or index[0] != revision:
        return None
    recording = index[1].get(recording_id)
    if recording and recording[0] == capture_id and message_id in recording[2]:
        return {'id': message_id, 'fields': recording[2][message_id]['capture']['fields']}
    return None

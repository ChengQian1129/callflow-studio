"""Compare a saved private HTTP/2 description with the current capture selection."""
import json

from database import TestCase
from utils.capture_descriptions import PRODUCER, SBI_OPERATION_PRODUCER, describe_selection, selected_observations
from utils.capture_diagnostics import private_preview
from utils.capture_import import IDENTITY, MESSAGE_ID
from utils.capture_preview import CaptureRead, CaptureReadError, exact_args, int_arg, text_arg
from utils.content_access import case_restricted, public_text_is_safe


def _notes(case):
    try:
        content = json.loads(case.content)
    except (ValueError, TypeError):
        return
    sequence = content.get('sequence') if isinstance(content, dict) else None
    if not isinstance(sequence, list):
        return
    for step in sequence:
        if not isinstance(step, dict) or step.get('type') != 'generic':
            continue
        annotation = step.get('annotation')
        if not isinstance(annotation, dict):
            continue
        suggestion = annotation.get('captureSuggestion')
        title, identity, prose = step.get('title'), step.get('id'), annotation.get('text')
        if (isinstance(suggestion, dict) and suggestion.get('producer') in (PRODUCER, SBI_OPERATION_PRODUCER)
                and isinstance(identity, str) and 0 < len(identity) <= 256
                and isinstance(title, str) and 0 < len(title.strip()) <= 300 and public_text_is_safe(title)
                and isinstance(prose, str) and 0 < len(prose.strip()) <= 8000 and public_text_is_safe(prose)):
            yield step, annotation, suggestion


def reference_options(user, reading):
    cases = TestCase.query.filter_by(user_id=user.id, is_public=False).filter(
        TestCase.content.contains('"captureSuggestion"'))
    if reading.case:
        cases = cases.filter(TestCase.id != reading.case.id)
    options = []
    for case in cases.order_by(TestCase.updated_at.desc(), TestCase.id.desc()).limit(50):
        if case_restricted(case) or not public_text_is_safe(case.name):
            continue
        for step, _, suggestion in _notes(case):
            fields = suggestion.get('fields')
            frames = [field.get('frame') for field in fields if isinstance(field, dict)
                      and field.get('messageId') == suggestion.get('targetMessageId')] if isinstance(fields, list) else []
            location = f' / Frame {frames[0]}' if len(frames) == 1 and type(frames[0]) is int and frames[0] > 0 else ''
            options.append({'caseId': case.id, 'revision': case.revision, 'noteId': step['id'],
                            'label': f'{step["title"]}{location} / {case.name}'})
            if len(options) == 50:
                return options
    return options


def compare_reference(user, reading, reference, candidates, records, paths):
    exact_args(reference, {'caseId', 'revision', 'noteId'})
    case_id = int_arg(reference.get('caseId'), 1)
    revision = int_arg(reference.get('revision'), 1)
    note_id = text_arg(reference.get('noteId'), 256)
    case = TestCase.query.filter_by(id=case_id, user_id=user.id, is_public=False).first()
    if (case is None or (reading.case and reading.case.id == case_id)
            or case_restricted(case) or not public_text_is_safe(case.name)):
        raise FileNotFoundError
    if case.revision != revision:
        raise CaptureReadError('The reference Case revision changed. Choose the reference again.', 409)
    matches = [item for item in _notes(case) if item[0]['id'] == note_id]
    if len(matches) != 1:
        raise FileNotFoundError
    _, annotation, suggestion = matches[0]
    comparison = {'status': 'unresolved', 'originalText': annotation['text'],
                  'reason': 'The saved description could not be verified against its original capture.'}
    asset_id, ids = suggestion.get('assetId'), suggestion.get('evidenceMessageIds')
    if (not isinstance(asset_id, str) or not IDENTITY.fullmatch(asset_id) or not isinstance(ids, list)
            or len(ids) != 2 or any(not isinstance(i, str) or not MESSAGE_ID.fullmatch(i) for i in ids)
            or ids[0] == ids[1]):
        return comparison
    try:
        original = CaptureRead(reading.store, user, asset_id, case_id)
        rows = selected_observations(original, ids)
    except (FileNotFoundError, CaptureReadError):
        return comparison
    if (original.resource['caseRevision'] != revision or any(suggestion.get(key) != original.resource[key]
            for key in ('pcapSha256', 'decodeRevision'))):
        return comparison
    targets = [original.case_messages[i] for i in ids]
    if any(len(steps) != 1 for steps in targets):
        return comparison
    source_records, source_paths = [], {}
    source_batch = describe_selection(original, rows, focus_records=source_records, verified_paths=source_paths)
    candidate_id = suggestion.get('candidateId')
    if not isinstance(candidate_id, str):
        return comparison
    path = source_paths.get(candidate_id)
    if not path or not path.startswith('/'):
        return comparison
    source = next((item for item in source_batch['candidates'] if item['id'] == candidate_id), None)
    source_signature = next((record for record in source_records if record['id'] == candidate_id), None)
    if not source or not source_signature:
        return comparison
    proposed_text = source['text']
    if suggestion['producer'] == PRODUCER:
        proposed_text = f"The captured {source_signature['method']} request received HTTP {source_signature['status']}."
    if (source['targetMessageId'] != ids[1] or source['evidenceMessageIds'] != ids
            or suggestion.get('targetMessageId') != ids[1] or suggestion.get('proposedText') != proposed_text
            or annotation.get('targetStepIds') != targets[1] or annotation.get('placement') != {'kind': 'steps'}
            or annotation.get('evidenceStepIds') != [target[0] for target in targets]
            or annotation.get('fieldPath') != source.get('fieldPath')):
        return comparison
    comparison['path'] = private_preview(original.resource, stepId=targets[1][0], fieldId=source['fieldPath'][-1])
    matching_ids = {record['id'] for record in records if paths.get(record['id']) == path
                    and all(record.get(key) == source_signature.get(key) for key in ('method', 'status'))}
    matched = [candidate for candidate in candidates if candidate['id'] in matching_ids]
    if not matched:
        return {**comparison, 'status': 'insufficient_coverage',
                'reason': 'No verified exchange in this selection matches the saved method, request path and final status.'}
    if len(matched) > 1:
        return {**comparison, 'status': 'ambiguous',
                'reason': 'Multiple verified exchanges match. Select a narrower capture range.'}
    candidate, = matched
    citation = {**reference, 'reference': f'Private Case #{case_id} (revision {revision})'}
    candidate['caseReference'] = citation
    return {**comparison, 'status': 'supported_match', 'candidateId': candidate['id'],
            'reason': 'The selected capture and the source Case have the same verified method, request path and final status.'}

"""Private, content-addressed history beside the original capture asset."""

import json
from collections import defaultdict

from database import db, CaptureDescriptionDecisionRevision
from utils import capture_description_harness as harness
from utils.capture_description_map import MAP_MT_RESULT_PRODUCER
from utils.capture_description_focus import (
    MAP_SIGNAL_DRAFT_VERSION, NGAP_SIGNAL_DRAFT_VERSION, PFCP_SIGNAL_DRAFT_VERSION, PREVIOUS_SIGNAL_DRAFT_VERSION,
    REPLAY_VERSION, SIGNAL_DRAFT_VERSION, authored_candidate, authored_ims_flow,
    authored_signal_flow, compact_signal_context, comparison_candidate, replay_digest, signal_flow_context,
)
from utils.capture_import import CaptureImportError, _json_write
from utils.capture_preview import CaptureRead, CaptureReadError, HASH
from utils.content_access import case_restricted


def _directory(reading):
    return reading.store.directory(reading.owner, reading.asset_id) / 'description-focus'


def record_focus(reading, message_ids, reference, batch, exchange, *, case_reference=None):
    ranked_ids = set(exchange['result']['ids'])
    record = {
        **exchange,
        'scope': {'messageIds': list(message_ids), 'visioReference': reference,
                  **({'caseReference': case_reference} if case_reference else {})},
        'candidateProducer': batch['producer'],
        'candidateSha256': replay_digest(batch['candidates']),
        'rankedCandidates': [candidate for candidate in batch['candidates'] if candidate['id'] in ranked_ids],
    }
    if derived := exchange.get('derivedCandidate'):
        record['rankedCandidates'].append(derived)
    record['rankedCandidates'].extend(exchange.get('derivedCandidates', []))
    identity = replay_digest(record)
    directory = _directory(reading)
    directory.mkdir(exist_ok=True)
    path = directory / (identity + '.json')
    if not path.is_file():
        _json_write(path, record, max_bytes=512 * 1024)
    return identity


def revalidate_comparison(reading, identity, message_ids, reference, case_reference, batch, records, *, rows=None):
    if reading.case and case_restricted(reading.case):
        raise FileNotFoundError
    record = _load_focus(reading, identity)
    scope = record['scope']
    version = record['input'].get('prompt')
    historical_exclusions = {
        PREVIOUS_SIGNAL_DRAFT_VERSION: {'pfcp-modification-acceptance/1', MAP_MT_RESULT_PRODUCER},
        PFCP_SIGNAL_DRAFT_VERSION: {'pfcp-modification-acceptance/1', MAP_MT_RESULT_PRODUCER},
        NGAP_SIGNAL_DRAFT_VERSION: {MAP_MT_RESULT_PRODUCER},
        MAP_SIGNAL_DRAFT_VERSION: set(),
    }
    candidates = [candidate for candidate in batch['candidates']
                  if candidate.get('producer') not in historical_exclusions.get(version, ())]
    if (record['input']['resource'] != reading.resource or set(scope['messageIds']) != set(message_ids)
            or scope.get('visioReference') != reference or scope.get('caseReference') != case_reference
            or record['candidateProducer'] != batch['producer']
            or record['candidateSha256'] != replay_digest(candidates)):
        raise CaptureReadError('The comparison evidence changed. Run AI focus again.', 409)
    frames = record['input'].get('comparisonFrames')
    if record['input'].get('draftFlow'):
        version = record['input']['prompt']
        verified = version in harness.VERSIONS
        if verified or version == SIGNAL_DRAFT_VERSION or version in historical_exclusions:
            signal_version = SIGNAL_DRAFT_VERSION if verified else version
            context, witnesses, bases = signal_flow_context(
                {**batch, 'candidates': candidates}, rows, version=signal_version, reading=reading)
            if any(record['input'].get(key) != value for key, value in context.items()):
                raise CaptureReadError('The signaling evidence changed. Draft with AI again.', 409)
            model_input = record['input'].get('modelInput')
            expected_input = None
            if verified:
                expected_input = {'format': version, 'sha256': replay_digest(harness.model_input(context))}
            elif model_input is not None:
                expected_input = {'format': 'signal-columns/1', 'sha256': replay_digest(compact_signal_context(context))}
            if model_input != expected_input:
                raise CaptureReadError('The signaling draft input changed. Draft with AI again.', 409)
            try:
                notes = harness.restore_notes(context, record['output']) if verified else record['output']
                drafts = authored_signal_flow(context, witnesses, bases, notes, version=signal_version,
                                              verified_version=version if verified else None)
            except ValueError as error:
                raise CaptureReadError('The description evidence could not be verified. Draft with AI again.', 409) from error
        else:
            drafts = authored_ims_flow(batch, record['output'])
        if not drafts or drafts != record.get('derivedCandidates'):
            raise CaptureReadError('The description evidence could not be verified. Draft with AI again.', 409)
        return drafts
    derived = record.get('derivedCandidate')
    draft = record['input'].get('draftRequest')
    rebuilt = (authored_candidate(batch, draft['candidateId'], draft['style'], record['output']) if draft
               else comparison_candidate(batch, records, frames, record['output']['ids']) if frames else None)
    if not derived or rebuilt != derived:
        raise CaptureReadError('The comparison evidence could not be verified. Run AI focus again.', 409)
    return derived


def _changed_description_fields(reading, steps, step, candidate):
    def unique_steps(identities):
        ids = []
        for message_id in identities:
            matches = reading.case_messages.get(message_id, [])
            if len(matches) != 1:
                return None
            ids.append(matches[0])
        return ids

    annotation = step['annotation']
    targets = unique_steps(candidate.get('targetMessageIds', [candidate['targetMessageId']]))
    anchor = unique_steps([candidate['targetMessageId']])
    placement = {'kind': 'steps', **({'detailsOnly': True} if candidate.get('draftStyle') == 'detail'
                                    or candidate.get('detailsOnly') is True else {})}
    expected_targets = targets
    if node := candidate.get('nodePlacement'):
        before_only = node['beforeMessageId'] == candidate['targetMessageId']
        targets = unique_steps([candidate['targetMessageId']] if before_only else [candidate['targetMessageId'], node['beforeMessageId']])
        placement = ({'kind': 'node', 'participantId': node['participantId'], 'beforeStepId': targets[-1]}
                     if targets else None)
        if placement and not before_only:
            placement['afterStepId'] = targets[0]
        expected_targets = None
    related = unique_steps(candidate['evidenceMessageIds'])
    source = candidate.get('source') or {}
    changed = []
    if step.get('title') != candidate['title']:
        changed.append('title')
    if (targets is None or annotation.get('targetStepIds') != expected_targets
            or annotation.get('placement') != placement
            or (annotation.get('fieldPath') or None) != candidate.get('fieldPath')
            or step.get('procedureInstanceId') != steps.get(anchor[0] if anchor else None, {}).get('procedureInstanceId')):
        changed.append('placement')
    if related is None or annotation.get('evidenceStepIds') != related:
        changed.append('relatedMessages')
    reference = source.get('reference') or (candidate.get('caseReference') or {}).get('reference')
    if annotation.get('source') != reference or annotation.get('sourceText') != source.get('originalText'):
        changed.append('source')
    return changed


def _author_decisions(reading, identity, record):
    result = record['result']
    candidates = {candidate['id']: candidate for candidate in record['rankedCandidates']}
    sequence = json.loads(reading.case.content)['sequence']
    steps = {step['id']: step for step in sequence if isinstance(step, dict) and isinstance(step.get('id'), str)}
    decisions = []
    for step in sequence:
        if not isinstance(step, dict) or step.get('type') != 'generic':
            continue
        annotation = step.get('annotation')
        if not isinstance(annotation, dict) or not isinstance(annotation.get('text'), str):
            continue
        suggestion = annotation.get('captureSuggestion')
        if not isinstance(suggestion, dict) or not isinstance(suggestion.get('focus'), dict):
            continue
        focus = suggestion['focus']
        candidate_id = suggestion.get('candidateId')
        candidate = candidates.get(candidate_id) if isinstance(candidate_id, str) else None
        if not candidate or focus != {
            'receiptId': identity, 'model': result['model'], 'promptVersion': result['promptVersion'],
            'inputSha256': result['inputSha256'], 'rank': result['ids'].index(candidate_id) + 1,
        }:
            continue
        expected = {key: reading.resource[key] for key in ('assetId', 'pcapSha256', 'decodeRevision')}
        expected.update(producer=candidate.get('producer', record['candidateProducer']),
                        targetMessageId=candidate['targetMessageId'], evidenceMessageIds=candidate['evidenceMessageIds'],
                        proposedText=candidate['text'])
        if candidate.get('nodePlacement'):
            expected['nodePlacement'] = candidate['nodePlacement']
        if candidate.get('caseReference'):
            expected['caseReference'] = candidate['caseReference']
        if any(suggestion.get(key) != value for key, value in expected.items()):
            continue
        changed = _changed_description_fields(reading, steps, step, candidate)
        decision = {'noteId': step.get('id'), 'candidateId': candidate_id, 'text': annotation['text'],
                    'status': 'edited' if changed or annotation['text'] != candidate['text'] else 'accepted'}
        if changed:
            decision['changed'] = changed
        decisions.append(decision)
    documented = {item['candidateId'] for item in decisions}
    for candidate_id in result['ids']:
        if candidate_id in documented:
            continue
        target_ids = reading.case_messages.get(candidates[candidate_id]['targetMessageId'], [])
        if len(target_ids) != 1:
            continue
        target = steps[target_ids[0]]
        markers = target.get('captureFocusDecisions')
        if target.get('type') != 'message' or not isinstance(markers, list):
            continue
        matching = [entry for entry in markers if isinstance(entry, dict)
                    and entry.get('receiptId') == identity and entry.get('candidateId') == candidate_id]
        if len(matching) != 1:
            continue
        marker, = matching
        if 'noteId' not in marker:
            decisions.append({'candidateId': candidate_id, 'status': 'skipped'})
            continue
        note_id = marker['noteId']
        applied = target.get('appliedDescriptionIds')
        if isinstance(note_id, str) and note_id not in steps and isinstance(applied, list) and candidate_id in applied:
            decisions.append({'candidateId': candidate_id, 'noteId': note_id, 'status': 'deleted'})
    return decisions


def _load_focus(reading, identity):
    if not HASH.fullmatch(identity):
        raise CaptureReadError('Invalid AI match record.')
    path = _directory(reading) / (identity + '.json')
    try:
        record = json.loads(path.read_bytes())
        if replay_digest(record) != identity or record['version'] != REPLAY_VERSION:
            raise ValueError
    except (OSError, ValueError, TypeError, KeyError):
        raise FileNotFoundError from None
    original = record['input']['resource']
    if any(original[key] != reading.resource[key] for key in ('assetId', 'pcapSha256', 'decodeRevision')):
        raise FileNotFoundError
    return record


def _check_scope(reading, record, revision):
    original = record['input']['resource']
    if (original.get('caseId', reading.case.id) != reading.case.id
            or original.get('caseRevision', 0) > revision
            or any(message_id not in reading.case_messages for message_id in record['scope']['messageIds'])):
        raise FileNotFoundError


def archive_case_decisions(store, user, case):
    if case.is_public or ('captureSuggestion' not in case.content and 'captureFocusDecisions' not in case.content):
        return []
    if case_restricted(case):
        return []
    try:
        content = json.loads(case.content)
    except (ValueError, TypeError):
        return []
    sequence = content.get('sequence') if isinstance(content, dict) else None
    if not isinstance(sequence, list):
        return []

    refs = defaultdict(set)
    for step in sequence:
        if not isinstance(step, dict):
            continue
        capture = step.get('capture')
        markers = step.get('captureFocusDecisions')
        if step.get('type') == 'message' and isinstance(capture, dict) and isinstance(markers, list):
            asset = capture.get('assetId')
            if isinstance(asset, str):
                refs[asset].update(marker['receiptId'] for marker in markers if isinstance(marker, dict)
                                   and isinstance(marker.get('receiptId'), str) and HASH.fullmatch(marker['receiptId']))
        annotation = step.get('annotation')
        suggestion = annotation.get('captureSuggestion') if isinstance(annotation, dict) else None
        if step.get('type') == 'generic' and isinstance(suggestion, dict):
            asset = suggestion.get('assetId')
            focus = suggestion.get('focus')
            identity = focus.get('receiptId') if isinstance(focus, dict) else None
            if isinstance(asset, str) and isinstance(identity, str) and HASH.fullmatch(identity):
                refs[asset].add(identity)

    archive = []
    for asset, identities in refs.items():
        if not identities:
            continue
        try:
            reading = CaptureRead(store, user, asset, case.id)
        except (CaptureReadError, CaptureImportError, FileNotFoundError):
            continue
        for identity in identities:
            try:
                record = _load_focus(reading, identity)
                _check_scope(reading, record, case.revision)
            except FileNotFoundError:
                continue
            decisions = _author_decisions(reading, identity, record)
            if decisions:
                archive.append(CaptureDescriptionDecisionRevision(case_id=case.id, case_revision=case.revision,
                    asset_id=asset, receipt_id=identity, decisions_json=json.dumps(decisions)))
    return archive


def replay_focus(reading, identity, *, decision_revision=None):
    if reading.case and case_restricted(reading.case):
        raise FileNotFoundError
    record = _load_focus(reading, identity)
    original = record['input']['resource']
    decisions = []
    if reading.case:
        revision = reading.case.revision if decision_revision is None else decision_revision
        _check_scope(reading, record, revision)
        if revision == reading.case.revision:
            decisions = _author_decisions(reading, identity, record)
        else:
            archived = db.session.get(CaptureDescriptionDecisionRevision, (reading.case.id, revision, reading.asset_id, identity))
            if archived is None:
                raise FileNotFoundError
            decisions = json.loads(archived.decisions_json)
    if original != reading.resource and not decisions:
        raise FileNotFoundError
    result = {'receiptId': identity, 'record': record, 'resource': reading.resource, 'authorDecisions': decisions}
    if reading.case:
        result['decisionRevision'] = revision
    return result

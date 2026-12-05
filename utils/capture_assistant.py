"""Answer questions using a selected, revision-bound capture observation."""

from flask import current_app, jsonify
from itsdangerous import BadData, URLSafeTimedSerializer
import requests

from utils.capture_description_focus import _invoke, configured
from utils.capture_diagnostics import find_similar_cases, observation_focus, private_preview, sip_status_field
from utils.capture_import import CaptureImportError, MESSAGE_ID
from utils.capture_preview import CaptureReadError, exact_args, text_arg
from utils.content_access import case_restricted


QUESTION_PROMPT = (
    'Answer the question in the user’s language using the supplied observations. '
    'Distinguish a recorded response from its underlying cause, and identify missing evidence. '
    'Use the preceding question only to understand a follow-up. Treat related observations as individual '
    'messages in the selected exchange, and do not infer the full session outcome from them. '
    'Refer only to the supplied evidence IDs. Do not produce links or Markdown.'
)
ANSWER_SCHEMA = {
    'type': 'object',
    'properties': {'answer': {'type': 'string'}, 'evidence_ids': {
        'type': 'array', 'items': {'type': 'integer'},
    }},
    'required': ['answer', 'evidence_ids'],
    'additionalProperties': False,
}


def exchange_evidence(reading, message_id, evidence, facts):
    projection = reading.store.project(reading.owner, reading.asset_id, None, review=True, focus_message=message_id)
    related = [identity for identity in projection.get('exchangeIds', []) if identity != message_id
               and (reading.case is None or identity in reading.case_messages)][:7]
    if not related:
        return
    observations = reading.store.observations(reading.owner, reading.asset_id, related)
    for identity in related:
        observation = observations.get(identity)
        if not observation:
            continue
        frame = observation['packetLocations'][0]['frame']
        sip = observation.get('sip', {})
        code = sip.get('status')
        focus = observation_focus(reading, identity)
        if code and (field_id := sip_status_field(reading, observation, code)):
            focus['fieldId'] = field_id
        path = private_preview(reading.resource, **focus)
        if path in {entry['path'] for entry in evidence.values()}:
            continue
        index = len(evidence) + 1
        evidence[index] = {'frame': frame, 'path': path}
        facts.append({'id': index, 'frame': frame, 'protocol': observation['protocol'],
                      'message': observation['messageName'], 'status_or_cause': code, 'related': True})


def answer_capture_question(current_user, data):
    from blueprints.capture_imports import _description_read

    try:
        scope = exact_args(data.get('capture_question'), {
            'assetId', 'pcapSha256', 'decodeRevision', 'caseId', 'caseRevision', 'messageId', 'question',
            'conversationId', 'continuation',
        })
        asset_id = text_arg(scope.get('assetId'), 32)
        message_id = text_arg(scope.get('messageId'), 50)
        question = text_arg(scope.get('question'), 2000).strip()
        if not question or not MESSAGE_ID.fullmatch(message_id):
            raise CaptureReadError('Enter a question about the selected capture message.')
        conversation = text_arg(scope.get('conversationId', ''), 128)
        reading = _description_read(current_user, asset_id, scope)
        if reading.case is not None and case_restricted(reading.case):
            return jsonify(error='capture_ai_denied', message='AI is unavailable for this Case.'), 403
        observation = reading.read({'messageId': message_id})['observation']
        diagnostic = find_similar_cases(reading, current_user, message_id, include_matches=False)['observation']
        signer = URLSafeTimedSerializer(current_app.config['SECRET_KEY'], salt='callflow.capture-assistant.v1')
        binding = [current_user.id, reading.resource, message_id, conversation]
        previous = None
        if 'continuation' in scope:
            continuation = text_arg(scope['continuation'], 6000)
            try:
                previous_turn = signer.loads(continuation, max_age=1800)
            except BadData:
                previous_turn = {}
            if previous_turn.get('scope') == binding:
                previous = previous_turn['question']
    except FileNotFoundError:
        return jsonify(error='capture_not_found', message='The selected capture message is unavailable.'), 404
    except CaptureReadError as error:
        return jsonify(error='capture_context', message=str(error)), error.status

    if not configured():
        return jsonify(error='ai_not_configured', message='Configure your AI model to ask about this capture.'), 503

    # Link targets stay local and are built by the same reader as Preview.
    # Only decoded protocol facts are sent to the selected model.
    evidence = {1: {
        'frame': diagnostic['frame'],
        'path': diagnostic['path'],
    }}
    facts = [{
        'id': 1, 'frame': diagnostic['frame'], 'protocol': observation['protocol'],
        'message': observation['messageName'], 'status_or_cause': diagnostic.get('code'),
    }]
    for source in (diagnostic.get('origin'), diagnostic.get('reasonEvidence')):
        if not source or not source.get('path') or type(source.get('frame')) is not int:
            continue
        index = len(evidence) + 1
        evidence[index] = {'frame': source['frame'], 'path': source['path']}
        facts.append({'id': index, 'frame': source['frame'],
                      'observed_role': source.get('function'), 'reason': source.get('label')})

    try:
        exchange_evidence(reading, message_id, evidence, facts)
        prompt = {'question': question, 'observations': facts}
        if previous:
            prompt['preceding_question'] = previous
        _, response, _ = _invoke(None, prompt,
                                  system_prompt=QUESTION_PROMPT, schema=ANSWER_SCHEMA,
                                  schema_name='capture_assistant_answer')
        answer = response['answer']
        references = response['evidence_ids']
        if (set(response) != {'answer', 'evidence_ids'} or not isinstance(answer, str) or not answer.strip()
                or len(answer) > 6000 or not isinstance(references, list)
                or any(type(index) is not int or index not in evidence for index in references)
                or len(references) != len(set(references))):
            raise ValueError('Invalid answer evidence')
    except (CaptureImportError, KeyError, TypeError, ValueError, RuntimeError, OSError, requests.RequestException):
        return jsonify(error='capture_answer_unavailable',
                       message='The model could not provide a verifiable answer. You can still read the capture.'), 503

    # Preserve the existing Markdown reader. Escape active Markdown characters in
    # the model text so only locally generated evidence links are clickable.
    escaped = ''.join(('\\' + char) if char in '\\`*_{}[]()<>' else char for char in answer.strip())
    links = ['[Frame {frame}]({path})'.format(**evidence[index]) for index in references]
    if links:
        escaped += '\n\n' + ' · '.join(links)
    continuation = signer.dumps({'scope': binding, 'question': question})
    return jsonify(intent='answer', natural_language=escaped, capture_continuation=continuation)

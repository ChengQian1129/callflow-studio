"""Question-driven selection of independently verified capture descriptions."""
import hashlib
import json
import re
import time
from urllib.parse import urlsplit
import requests
from flask import current_app
from utils import capture_description_harness as harness
from utils.content_access import case_restricted, public_operation_text_is_safe, public_text_is_safe
from utils.capture_description_map import MAP_MT_RESULT_PRODUCER, RETRY_PRODUCER, map_retry_facts
from utils.capture_description_pfcp import MODIFICATION_PRODUCER
from utils.capture_preview import field_nodes
from utils.capture_registration_review import decoded_field_name
from utils.capture_description_subscription import PRODUCER as SUBSCRIPTION_PRODUCER
PROMPT_VERSION = 'capture-observation-focus/6'
COMPARISON_PRODUCER = 'http2-exchange-comparison/1'
DRAFT_PRODUCER = 'capture-description-draft/1'
DRAFT_PROMPT_VERSION = 'capture-description-draft/2'
DRAFT_STYLES = {'short': 140, 'detail': 600}
DRAFT_FACT = 'The SDM operation establishes a subscription for future changes to the selected subscriber data. The paired data repository operation establishes a subscription for the same four resources: access and mobility data, SMF selection data, UE context in SMF, and SMS data. Both creations were confirmed. Notification delivery needs separate evidence.'
DRAFT_PROMPT = 'Write a new editable capture note from the verified facts. Return only JSON with title and text. For short, write a diagram caption about the core-network operation. For detail, explain the purpose of the two subscriptions, their shared scope, and what was confirmed. Use the language of the question if provided. Treat it as an author preference, not as evidence. Do not infer delivery, later changes, provider or actor details, or any action outside the supplied evidence. Use an empty title and text if the requested explanation cannot be supported.'
IMS_DRAFT_PROMPT_VERSION = 'capture-ims-flow-draft/3'
IMS_DRAFT_PROMPT = 'Draft brief English notes for a network engineer reading the selected SIP call checkpoints. A note earns its place by explaining an outcome, a verified relationship, or a limit of the evidence that the message label alone does not show. Read all checkpoints before choosing notes. State each finding once, at the supplied phase that best establishes it. Use separate notes when distinct phases answer different reading questions. Lead each note with what the reader learns at that phase. Keep any supplied status code, verified origin or relay distinction, and the stated limit. If all you can add is a restatement of the message label, omit that checkpoint. Do not guess causes, actor identities, events outside the capture, or field and frame references. Return only JSON of the form {"notes":[{"phase":1,"text":"..."}]} in input order, using only supplied phase numbers. Prefer one sentence. Use a second sentence for a necessary qualification only. The limit is 350 characters per note. An empty notes list is valid.'
IMS_PHASE_PRODUCER = 'ims-session-phase/1'
PREVIOUS_SIGNAL_DRAFT_VERSION = 'capture-signal-flow-draft/1'
PFCP_SIGNAL_DRAFT_VERSION = 'capture-signal-flow-draft/2'
NGAP_SIGNAL_DRAFT_VERSION = 'capture-signal-flow-draft/3'
MAP_SIGNAL_DRAFT_VERSION = 'capture-signal-flow-draft/4'
SIGNAL_DRAFT_VERSION = 'capture-signal-flow-draft/5'
NGAP_OUTCOME_VERSIONS = (NGAP_SIGNAL_DRAFT_VERSION, MAP_SIGNAL_DRAFT_VERSION, SIGNAL_DRAFT_VERSION)
SIGNAL_DRAFT_PROMPT = 'Read the complete ordered signaling selection. Every numbered observation is eligible, across all protocols. Choose the smallest useful set of notes that explain a trigger, decision, branch, outcome, or evidence limit. Cover distinct meaningful phases. A caption must explain what changed for the reader beyond the message names. Prioritize verified reversals, such as a failed operation that succeeds on retry, above routine setup. Use a diagram caption for that result and cite the complete verified fact. Skip routine initiation, provisional replies, successful extensions and ordinary teardown unless they change the outcome or mark an important limit. If a verified fact and nearby observations report the same outcome, use the verified fact once. Peer numbers are anonymous observed endpoints. A carrier number identifies the enclosing observation in this selection. Order, adjacency and peer numbers alone do not establish a relationship, subscriber identity, cause or successful outcome. Undecoded observations establish only their visible metadata. Use only supplied observations and verified facts. Do not invent a field, packet, role, payload or network state. Use verified facts when they answer the question. Preserve their material qualifications, such as unverified media or a confirmed rejection origin. A PFCP outcome belongs to the response that carries it. Preserve an explicit PFCP cause and distinguish it from delivery of user-plane data. NGAP setup lists establish outcomes only for the listed sessions. Preserve those outcomes and distinguish them from user-plane delivery. A fact marked alreadyDescribed has a description from a rule. Reference it as context for a different finding, without drafting another note at that anchor. Return JSON only: {"notes":[{"anchor":3,"evidence":[2,3],"title":"Short conclusion","text":"One or two sentences","display":"diagram"}]}. List notes in anchor order, one per distinct anchor. Evidence must include the anchor and only the observations supporting the note. When the note explains a verified fact, include its "fact" number, use its listed anchor and its exact evidence list. Use display "diagram" for one short caption that helps follow the flow, or "details" for supporting context. Keep observation numbers and input labels out of the title and text. Name the signaling message or the result directly. Use at most 65 characters for title and 350 for text. Return an empty notes list if no note adds value.'
REPLAY_VERSION = 'capture-description-focus-replay/1'
COMPACT_SIGNAL_SCOPE = 200
COMPACT_SIGNAL_FIELDS = ('n', 'protocol', 'message', 'from', 'to', 'carrier')
COMPACT_SIGNAL_FACT_FIELDS = ('fact', 'anchor', 'evidence', 'title', 'statement', 'alreadyDescribed')
COMPACT_SIGNAL_PROMPT = '\nInput observations and verifiedFacts use the column order given by observationColumns and factColumns. null or an omitted trailing column means no value was supplied. An optional seventh observation column holds named attributes beyond the standard columns. Each row is a separate observation or fact. Response anchor, evidence and fact numbers come from the respective n and fact columns.'
MAX_RECORDS = 500
FRAME_SCOPE = re.compile('^(?:frame[ \\t]+([1-9][0-9]{0,9})|第[ \\t]*([1-9][0-9]{0,9})[ \\t]*帧)[ \\t]*:[ \\t]*(?=\\S)', re.IGNORECASE | re.ASCII)
_QUESTION_WIDTH = str.maketrans('０１２３４５６７８９：？\u3000', '0123456789:? ')
HTTP_METHODS = frozenset({'GET', 'HEAD', 'POST', 'PUT', 'DELETE', 'CONNECT', 'OPTIONS', 'TRACE', 'PATCH'})
_QUESTION_FLAGS = re.IGNORECASE | re.ASCII
_EXCHANGE_QUESTION = re.compile('which\\s+(?:(sip|http2?)\\s+)?([a-z]+)(?:\\s+at\\s+frame\\s+([1-9][0-9]{0,9}))?\\s+received\\s+(?:an?\\s+)?(?:(sip|http2?)\\s+)?([1-6][0-9]{2})\\s*\\??', _QUESTION_FLAGS)
_CHINESE_EXCHANGE_QUESTION = re.compile('(?:第\\s*([1-9][0-9]{0,9})\\s*帧(?:的)?\\s*|哪[个条笔]\\s*)?(?:(sip|http2?)\\s*)?([a-z]+)\\s*请求\\s*收到(?:了)?\\s*(?:(sip|http2?)\\s*)?([1-6][0-9]{2})(?:\\s*(?:响应|应答))?\\s*(?:吗)?\\s*\\??', _QUESTION_FLAGS)
_REJECT_CAUSE_QUESTION = re.compile('which\\s+initial\\s+registration\\s+reject\\s+carried\\s+5gmm\\s+cause\\s+([0-9]{1,3})\\s*\\??', _QUESTION_FLAGS)
_CHINESE_REJECT_CAUSE_QUESTION = re.compile('哪[个条]\\s*初始注册拒绝(?:消息)?\\s*携带(?:了)?\\s*5gmm\\s*原因码\\s*([0-9]{1,3})\\s*\\??', _QUESTION_FLAGS)
_AKA_RESULT_QUESTION = re.compile('which\\s+5g\\s+aka\\s+confirmation\\s+reported\\s+authentication[\\s_]+(success|failure)\\s*\\??', _QUESTION_FLAGS)
_CHINESE_AKA_RESULT_QUESTION = re.compile('哪[个条次]\\s*5g\\s*aka\\s*确认(?:应答)?\\s*(?:报告|返回)(?:了)?\\s*(?:认证)?\\s*(成功|失败)\\s*\\??', _QUESTION_FLAGS)
_PFCP_QUESTION = re.compile('which\\s+pfcp\\s+report\\s+(received\\s+an\\s+acceptance|was\\s+rejected)(?:\\s+in\\s+frame\\s+([1-9][0-9]{0,9}))?\\s*\\??', _QUESTION_FLAGS)
_CHINESE_PFCP_QUESTION = re.compile('哪[个条]\\s*pfcp\\s*报告\\s*(?:在第\\s*([1-9][0-9]{0,9})\\s*帧\\s*)?被(接受|拒绝)\\s*\\??', _QUESTION_FLAGS)
_HTTP_COMPARISON = re.compile('compare the http/2 exchanges at request frames ([1-9][0-9]{0,9}) and ([1-9][0-9]{0,9})[.?]?', _QUESTION_FLAGS)
_CHINESE_HTTP_COMPARISON = re.compile('对比\\s*第\\s*([1-9][0-9]{0,9})\\s*帧\\s*和\\s*第\\s*([1-9][0-9]{0,9})\\s*帧(?:的)?\\s*http/2\\s*请求(?:的响应)?[。?]?', _QUESTION_FLAGS)
INTENT_CHECK_VERSION = 'capture-description-explicit-intent/3'
SYSTEM_PROMPT = 'Select relevant verified capture observations or optional source candidates for the question. The question can contain assumptions. Treat the supplied records as the only observations. A source reference identifies a reviewed candidate, and does not establish any additional capture fact. A service prefix is not proof of an actor, procedure outcome or state. An accepted PFCP report does not establish paging or subscriber delivery. A SIP status applies only to its listed request and response. It does not establish a different hop, the source of a forwarded response, or the outcome of a complete call or registration. A registration reject cause gives the code carried by that result. It does not establish the underlying network condition. If the requested claim cannot be answered from these records, abstain. Return only JSON with keys "decision" (match or abstain) and "ids" (up to 20 supplied IDs, in relevance order, empty for abstain). No prose, tools, or links.'

def configured():
    config = current_app.config
    return all((isinstance(config.get(key), str) and config[key].strip() for key in ('CAPTURE_DESCRIPTION_AI_UPSTREAM', 'CAPTURE_DESCRIPTION_AI_MODEL')))

def available(reading):
    return not current_app.config.get('CAPTURE_DESCRIPTION_VERIFIED_ONLY') and configured() and (not reading.case or not case_restricted(reading.case))

def flow_draft_available(reading):
    return (configured() or (False and (not current_app.config.get('CAPTURE_DESCRIPTION_VERIFIED_ONLY')))) and (not reading.case or not case_restricted(reading.case))

def _resolve_provider():
    import server
    config = current_app.config
    if not configured():
        raise RuntimeError('Capture-description upstream and model must be configured.')
    name = config['CAPTURE_DESCRIPTION_AI_UPSTREAM'].strip().casefold()
    model = config['CAPTURE_DESCRIPTION_AI_MODEL'].strip()
    server.ensure_ai_upstream_dynamic_loaded()
    with server.AI_UPSTREAM_LOCK:
        upstreams = [u for u in server.AI_UPSTREAM_POOL.upstreams if u.name.casefold() == name]
        upstreams = server._filter_upstreams_by_policy(upstreams)
        if len(upstreams) != 1:
            raise RuntimeError('The designated capture-description upstream is missing or disallowed.')
        upstream, = upstreams
        health = server.AI_UPSTREAM_POOL.health.get(upstream.name)
        if health and (not health.available()):
            raise RuntimeError('The designated capture-description upstream is unavailable.')
    if not server.is_allowed_ai_model(model):
        raise RuntimeError('The configured capture-description model is unsupported.')
    mapped, upstream_model = server._lookup_upstream_model_mapping_entry(upstream.name, model)
    if mapped and (not upstream_model):
        raise RuntimeError('The configured model is disabled on the designated upstream.')
    if mapped:
        model = upstream_model
    allow, deny = server._normalize_model_allow_deny_lists()
    if not server._model_allowed_by_lists(model, allow, deny):
        raise RuntimeError('The capture-description model is disallowed by the upstream policy.')
    url = server.normalize_openai_url(upstream.url)
    parts = urlsplit(url)
    if parts.scheme != 'https' or not parts.hostname or parts.username or parts.password or parts.query or parts.fragment:
        raise RuntimeError('The designated capture-description upstream requires an approved HTTPS URL.')
    uses_responses = upstream.mode == 'responses_only'
    if uses_responses:
        url = server.build_root_v1(url) + '/responses'
    return (upstream, model, url, uses_responses)

def check_provider_configuration():
    """Validate the configured provider without requesting a model response."""
    _resolve_provider()

def _unique_json_object(pairs):
    value = dict(pairs)
    if len(value) != len(pairs):
        raise ValueError('duplicate JSON keys')
    return value

def _assistant_output(result, uses_responses):
    if uses_responses:
        output = result.get('output')
        if result.get('status') != 'completed' or not isinstance(output, list):
            raise ValueError('incomplete response')
        messages = [item for item in output if isinstance(item, dict) and item.get('type') == 'message']
        if len(messages) != 1 or any((not isinstance(item, dict) or item.get('type') not in ('message', 'reasoning') for item in output)):
            raise ValueError('unexpected response output')
        message, = messages
        parts = message.get('content')
        if message.get('role') != 'assistant' or message.get('status') != 'completed' or (not isinstance(parts, list)) or (len(parts) != 1) or (not isinstance(parts[0], dict)) or (parts[0].get('type') != 'output_text'):
            raise ValueError('invalid response message')
        return parts[0].get('text')
    choices = result.get('choices')
    if not isinstance(choices, list) or len(choices) != 1 or (not isinstance(choices[0], dict)):
        raise ValueError('unexpected chat choices')
    choice, = choices
    message = choice.get('message')
    if choice.get('finish_reason') != 'stop' or not isinstance(message, dict) or message.get('role') != 'assistant' or message.get('tool_calls') or message.get('function_call') or message.get('refusal'):
        raise ValueError('invalid chat message')
    return message.get('content')

def _invoke(question, records, *, system_prompt=SYSTEM_PROMPT, schema=None, schema_name='capture_description'):
    import server
    upstream, model, url, uses_responses = _resolve_provider()
    if not server.consume_rate_limit(None, bucket_suffix='capture_description_focus', enabled=True):
        raise RuntimeError('upstream unavailable')
    supplied = records if question is None else {'question': question, 'observations': records}
    messages = [{'role': 'system', 'content': system_prompt}, {'role': 'user', 'content': json.dumps(supplied, ensure_ascii=True)}]
    output_limit = 4000 if system_prompt == SIGNAL_DRAFT_PROMPT else 1200
    payload = {'model': model, 'messages': messages, 'max_tokens': output_limit}
    if uses_responses:
        payload = {'model': model, 'input': messages, 'max_output_tokens': output_limit, 'store': False}
        if schema:
            payload['text'] = {'format': {'type': 'json_schema', 'name': schema_name, 'strict': True, 'schema': schema}}
    else:
        payload['stream'] = False
        if schema:
            payload['response_format'] = {'type': 'json_schema', 'json_schema': {'name': schema_name, 'strict': True, 'schema': schema}}
    headers = server.build_upstream_headers(upstream.key, False)
    timeout = (10, 75) if current_app.config.get('CAPTURE_DESCRIPTION_VERIFIED_ONLY') else (3, 25)
    started = time.monotonic()
    with requests.post(url, headers=headers, json=payload, timeout=timeout, allow_redirects=False, stream=True) as reply:
        if reply.status_code != 200:
            raise RuntimeError('upstream failed')
        content = bytearray()
        for chunk in reply.iter_content(8192):
            content.extend(chunk)
            if len(content) > 65536 or time.monotonic() - started > timeout[1] + 5:
                raise RuntimeError('upstream reply exceeded bounds')
    result = json.loads(content, object_pairs_hook=_unique_json_object)
    if not isinstance(result, dict):
        raise ValueError('invalid response')
    returned_model = result.get('model')
    if not isinstance(returned_model, str) or not re.fullmatch('[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}', returned_model) or (upstream.key and upstream.key in returned_model):
        returned_model = model
    return (returned_model, json.loads(_assistant_output(result, uses_responses), object_pairs_hook=_unique_json_object), result.get('usage'))

def _explicit_requirements(question):
    """Return required facts, an empty dict for open questions, or None for contradictory protocols."""
    if (exchange := _EXCHANGE_QUESTION.fullmatch(question)):
        protocol, method, frame, response_protocol, status = exchange.groups()
    elif (exchange := _CHINESE_EXCHANGE_QUESTION.fullmatch(question)):
        frame, protocol, method, response_protocol, status = exchange.groups()
    else:
        method = None
    if method is not None:
        protocols = {name.lower().removesuffix('2') for name in (protocol, response_protocol) if name}
        if len(protocols) > 1:
            return None
        method = method.upper()
        if protocols == {'sip'}:
            requirements = {'sipMethod': method, 'sipStatus': status}
        elif method in HTTP_METHODS:
            requirements = {'method': method, 'status': status}
        else:
            return {}
        if frame:
            requirements['requestFrame'] = int(frame)
        return requirements
    if (cause := (_REJECT_CAUSE_QUESTION.fullmatch(question) or _CHINESE_REJECT_CAUSE_QUESTION.fullmatch(question))):
        return {'registrationResult': 'Registration Reject', 'registrationRejectCause': int(cause[1])}
    if (aka := (_AKA_RESULT_QUESTION.fullmatch(question) or _CHINESE_AKA_RESULT_QUESTION.fullmatch(question))):
        value = 'AUTHENTICATION_SUCCESS' if aka[1].lower() in ('success', '成功') else 'AUTHENTICATION_FAILURE'
        return {'akaConfirmationResult': value}
    if (report := _PFCP_QUESTION.fullmatch(question)):
        outcome = 'Rejected' if 'rejected' in report[1].lower() else 'Accepted'
        frame = report[2]
    elif (report := _CHINESE_PFCP_QUESTION.fullmatch(question)):
        frame, result = report.groups()
        outcome = 'Accepted' if result == '接受' else 'Rejected'
    else:
        return {}
    requirements = {'pfcpReport': f'{outcome} downlink data report'}
    if frame:
        requirements['responseFrame'] = int(frame)
    return requirements

def comparison_candidate(batch, records, frames, ids):
    if len(ids) != 2 or len(set(frames)) != 2:
        return None
    ordered = [[record for record in records if record.get('requestFrame') == frame and record.get('method') in HTTP_METHODS and ('status' in record)] for frame in frames]
    if any((len(matches) != 1 for matches in ordered)):
        return None
    first, second = (matches[0] for matches in ordered)
    if {first['id'], second['id']} != set(ids):
        return None
    by_id = {candidate['id']: candidate for candidate in batch['candidates']}
    left, right = (by_id.get(record['id']) for record in (first, second))
    if any((not candidate or candidate['status'] != 'supported_match' or (not candidate.get('fieldPath')) or (len(candidate['witnesses']) != 2) for candidate in (left, right))):
        return None
    witnesses = [*left['witnesses'], *right['witnesses']]
    evidence = [witness['messageId'] for witness in witnesses]
    if len(set(evidence)) != 4:
        return None
    identity = replay_digest(sorted(ids))[:32]
    same_status = first['status'] == second['status']
    return {'id': 'http2-comparison-' + identity, 'producer': COMPARISON_PRODUCER, 'status': 'supported_match', 'title': 'HTTP/2 response comparison', 'text': f"The captured {first['method']} request received HTTP {first['status']}. The other captured {second['method']} request received HTTP {second['status']}. " + ('The final status codes match.' if same_status else 'The final status codes differ.'), 'targetMessageId': right['targetMessageId'], 'fieldPath': right['fieldPath'], 'evidenceMessageIds': evidence, 'witnesses': witnesses}

def focus_descriptions(batch, records, question, reading, *, record_result=None):
    if not available(reading) or not public_text_is_safe(question):
        return {'status': 'unavailable'}
    check_question = question.translate(_QUESTION_WIDTH)
    frame_match = FRAME_SCOPE.match(check_question)
    frame = int(frame_match[1] or frame_match[2]) if frame_match else None
    comparison = _HTTP_COMPARISON.fullmatch(check_question) or _CHINESE_HTTP_COMPARISON.fullmatch(check_question)
    comparison_frames = [int(part) for part in comparison.groups()] if comparison else []
    if comparison_frames and len(set(comparison_frames)) != 2:
        return {'status': 'no_evidence'}
    comparison_frames.sort()
    allowed_candidates = {candidate['id'] for candidate in batch['candidates'] if frame is None or any((witness['fieldFrame'] == frame for witness in candidate['witnesses']))}
    records = [record for record in records if record['id'] in allowed_candidates]
    if comparison_frames:
        records = [record for record in records if record.get('requestFrame') in comparison_frames and record.get('method') in HTTP_METHODS and ('status' in record)]
        if any((sum((record['requestFrame'] == value for record in records)) != 1 for value in comparison_frames)):
            return {'status': 'no_evidence'}
    if not records:
        return {'status': 'no_evidence'}
    if len(records) > MAX_RECORDS:
        return {'status': 'narrow_selection'}
    records = [{**record, 'method': record['method'] if record['method'] in HTTP_METHODS else 'OTHER'} if 'method' in record else record for record in records]
    by_id = {record['id']: record for record in records}
    start = time.monotonic()
    try:
        model, decision, usage = _invoke(question, records)
        if not isinstance(decision, dict) or set(decision) != {'decision', 'ids'}:
            raise ValueError('invalid response')
        ids = decision['ids']
        if not isinstance(ids, list) or len(ids) > 20 or any((not isinstance(item, str) or item not in by_id for item in ids)) or (len(ids) != len(set(ids))) or (decision['decision'] != ('match' if ids else 'abstain')):
            raise ValueError('invalid response')
    except (ValueError, TypeError, RuntimeError, requests.RequestException):
        return {'status': 'unavailable'}
    inputs = {'prompt': PROMPT_VERSION, 'question': question, 'resource': reading.resource, 'observations': records}
    if frame is not None:
        inputs['frameScope'] = frame
    requirements = _explicit_requirements(check_question[frame_match.end():] if frame_match else check_question)
    if requirements is None:
        inputs['intentCheck'] = {'version': INTENT_CHECK_VERSION, 'reason': 'conflicting_protocols'}
        ids = []
    elif requirements:
        inputs['intentCheck'] = {'version': INTENT_CHECK_VERSION, 'requiredFacts': requirements}
        ids = [identity for identity in ids if all((by_id[identity].get(key) == value for key, value in requirements.items()))]
    derived = None
    if comparison_frames:
        inputs['comparisonFrames'] = comparison_frames
        derived = comparison_candidate(batch, records, comparison_frames, ids)
        ids = [derived['id']] if derived else []
    digest = replay_digest(inputs)
    result = {'status': 'matched' if ids else 'abstained', 'ids': ids, 'model': model, 'promptVersion': PROMPT_VERSION, 'inputSha256': digest, 'elapsedMs': round((time.monotonic() - start) * 1000)}
    if not derived and len(ids) != len(decision['ids']):
        result['evidenceRejected'] = len(decision['ids']) - len(ids)
    if isinstance(usage, dict):
        result['usage'] = {key: usage[key] for key in ('input_tokens', 'output_tokens', 'prompt_tokens', 'completion_tokens') if type(usage.get(key)) is int and usage[key] >= 0}
    if record_result is not None:
        try:
            exchange = {'version': REPLAY_VERSION, 'input': inputs, 'systemPrompt': SYSTEM_PROMPT, 'output': decision, 'result': result}
            if derived:
                exchange['derivedCandidate'] = derived
            identity = record_result(exchange)
        except (OSError, ValueError, RuntimeError):
            return {'status': 'unavailable'}
        return {**result, 'receiptId': identity, **({'derivedCandidate': derived} if derived else {})}
    return result

def _draft_base(batch, base_id):
    return next((item for item in batch['candidates'] if item['id'] == base_id and item.get('producer') == SUBSCRIPTION_PRODUCER and (item['status'] == 'supported_match')), None)

def authored_candidate(batch, base_id, style, output):
    base = _draft_base(batch, base_id)
    limit = DRAFT_STYLES.get(style)
    if not base or not limit or (not isinstance(output, dict)) or (set(output) != {'title', 'text'}):
        return None
    title, text = (output['title'], output['text'])
    if not all((isinstance(value, str) and value.strip() and (len(value) <= length) and public_operation_text_is_safe(value) for value, length in ((title, 65), (text, limit)))):
        return None
    anchor = base['targetMessageId']
    return {'id': f'ai-note-{style}-{base_id}', 'producer': DRAFT_PRODUCER, 'status': 'needs_review', 'draftStyle': style, 'title': title.strip(), 'text': text.strip(), 'targetMessageId': anchor, 'evidenceMessageIds': base['evidenceMessageIds'], 'witnesses': base['witnesses']}

def draft_description(batch, base_id, style, question, reading, *, record_result):
    if not available(reading) or not public_operation_text_is_safe(question):
        return {'status': 'unavailable'}
    if style not in DRAFT_STYLES or not _draft_base(batch, base_id):
        return {'status': 'no_evidence'}
    records = [{'style': style, 'verifiedFacts': DRAFT_FACT}]
    inputs = {'prompt': DRAFT_PROMPT_VERSION, 'question': question, 'resource': reading.resource, 'draftRequest': {'candidateId': base_id, 'style': style}, 'observations': records}
    start = time.monotonic()
    try:
        model, output, usage = _invoke(question, records, system_prompt=DRAFT_PROMPT)
        candidate = authored_candidate(batch, base_id, style, output)
        if not candidate:
            return {'status': 'abstained'}
        result = {'status': 'matched', 'ids': [candidate['id']], 'model': model, 'promptVersion': DRAFT_PROMPT_VERSION, 'inputSha256': replay_digest(inputs), 'elapsedMs': round((time.monotonic() - start) * 1000)}
        if isinstance(usage, dict):
            result['usage'] = {key: usage[key] for key in ('input_tokens', 'output_tokens', 'prompt_tokens', 'completion_tokens') if type(usage.get(key)) is int and usage[key] >= 0}
        identity = record_result({'version': REPLAY_VERSION, 'input': inputs, 'systemPrompt': DRAFT_PROMPT, 'output': output, 'result': result, 'derivedCandidate': candidate})
    except (OSError, ValueError, TypeError, RuntimeError, requests.RequestException):
        return {'status': 'unavailable'}
    return {**result, 'receiptId': identity, 'derivedCandidate': candidate}

def ims_flow_facts(batch):
    phases = [candidate for candidate in batch['candidates'] if candidate.get('producer') == IMS_PHASE_PRODUCER and candidate['status'] == 'supported_match' and candidate.get('fieldPath')]
    facts = [{'phase': index, 'title': phase['title'], 'verifiedFact': phase['text']} for index, phase in enumerate(phases, 1)]
    return (phases, facts)

def authored_ims_flow(batch, output):
    phases, _ = ims_flow_facts(batch)
    if not phases or not isinstance(output, dict) or set(output) != {'notes'}:
        return []
    notes = output['notes']
    if not isinstance(notes, list) or len(notes) > len(phases):
        return []
    drafts = []
    last_phase = 0
    for note in notes:
        if not isinstance(note, dict) or set(note) != {'phase', 'text'} or type(note['phase']) is not int or (not last_phase < note['phase'] <= len(phases)) or (not isinstance(note['text'], str)) or (not note['text'].strip()) or (len(note['text']) > 350) or (not public_operation_text_is_safe(note['text'])):
            return []
        last_phase = note['phase']
        base = phases[last_phase - 1]
        drafts.append({**base, 'id': 'ai-flow-' + base['id'], 'baseCandidateId': base['id'], 'producer': DRAFT_PRODUCER, 'status': 'needs_review', 'draftStyle': 'flow', 'text': note['text'].strip()})
    return drafts

def _ngap_setup_outcomes(reading, row):
    root_ids = row.get('readingFieldIds', ())
    if len(root_ids) != 1:
        return {}
    roots = [node for _, node in field_nodes(reading._field_roots(row['id'], row)) if node['id'] == root_ids[0] and decoded_field_name(node) == 'ngap']
    if len(roots) != 1:
        return {}
    outcomes = {}
    for suffix, key in (('SetupListCxtRes', 'setupAccepted'), ('FailedToSetupListCxtRes', 'setupFailed')):
        lists = [node for _, node in field_nodes(roots) if decoded_field_name(node) == 'ngap.PDUSessionResource' + suffix]
        if not lists:
            continue
        if len(lists) != 1:
            return {}
        values = [node.get('value', '') for _, node in field_nodes(lists) if node.get('type') == 'leaf' and decoded_field_name(node) == 'ngap.pDUSessionID']
        if not values or any((not re.fullmatch('[0-9]{1,3}', value) or not 1 <= int(value) <= 255 for value in values)):
            return {}
        sessions = [int(value) for value in values]
        if len(sessions) != len(set(sessions)):
            return {}
        outcomes[key] = sessions
    if set(outcomes.get('setupAccepted', ())) & set(outcomes.get('setupFailed', ())):
        return {}
    return outcomes

def signal_flow_context(batch, rows, *, version=SIGNAL_DRAFT_VERSION, reading=None):
    from utils.capture_descriptions import field_witness
    positions = {identity: index for index, identity in enumerate(rows, 1)}
    endpoints = {}
    observations = []
    witnesses = {}
    for identity, row in rows.items():
        position = positions[identity]
        protocol = row.get('protocol', '')
        title = row.get('messageName', '')
        if protocol in ('HTTP', 'HTTP2'):
            match = re.match('^(?:GET|HEAD|POST|PUT|DELETE|CONNECT|OPTIONS|TRACE|PATCH|HTTP [1-5][0-9]{2})\\b', title)
            title = match[0] if match else ''
        elif protocol == 'SIP':
            match = re.match('^(?:Method:\\s*[A-Z]{3,12}|Status-Line:\\s*SIP/2\\.0 [1-6][0-9]{2})\\b', title)
            title = match[0] if match else ''
        elif row.get('templateOnly') or not re.fullmatch('[A-Za-z][A-Za-z0-9 ()_+-]{0,79}', title):
            title = ''
        observation = {'n': position, 'protocol': protocol}
        if title and public_operation_text_is_safe(title):
            observation['message'] = title
        if version != PREVIOUS_SIGNAL_DRAFT_VERSION and protocol == 'PFCP':
            cause = row.get('pfcp', {}).get('cause', '')
            if re.fullmatch('[0-9]{1,3}', cause) and 0 < int(cause) <= 255:
                observation['pfcpCause'] = int(cause)
                if cause == '1':
                    observation['pfcpOutcome'] = 'Request accepted'
        if version in NGAP_OUTCOME_VERSIONS and reading is not None and (protocol == 'NGAP') and (title == 'InitialContextSetupResponse'):
            observation.update(_ngap_setup_outcomes(reading, row))
        carrier = positions.get(row['decoderOccurrence'].get('carrierId'))
        if carrier is not None:
            observation['carrier'] = carrier
        for field, key in (('from', 'sourceKey'), ('to', 'targetKey')):
            if (endpoint := row.get(key)):
                observation[field] = endpoints.setdefault(endpoint, len(endpoints) + 1)
        order = row.get('order')
        if order and (witness := field_witness(row, order[0], [])):
            witnesses[position] = witness
        else:
            observation['anchorUnavailable'] = True
        observations.append(observation)
    facts = []
    bases = {}
    map_results = {candidate['targetMessageId']: candidate for candidate in batch['candidates'] if candidate.get('producer') == MAP_MT_RESULT_PRODUCER and candidate['status'] == 'supported_match'}
    retries = {}
    if version == SIGNAL_DRAFT_VERSION and reading is not None and map_results:
        for retry in map_retry_facts(reading, rows):
            result = retry[-1]['messageId']
            evidence = [positions[witness['messageId']] for witness in retry]
            if result in map_results and all((position in witnesses for position in evidence)):
                retries[result] = retry
    ims_anchors = {candidate['targetMessageId'] for candidate in batch['candidates'] if candidate.get('producer') == IMS_PHASE_PRODUCER and candidate['status'] == 'supported_match'}
    for candidate in batch['candidates']:
        if candidate['status'] != 'supported_match' or candidate.get('source') or candidate.get('caseReference'):
            continue
        producer = candidate.get('producer')
        already_described = version in NGAP_OUTCOME_VERSIONS and producer == MODIFICATION_PRODUCER or (version in (MAP_SIGNAL_DRAFT_VERSION, SIGNAL_DRAFT_VERSION) and producer == MAP_MT_RESULT_PRODUCER)
        if already_described and producer == MAP_MT_RESULT_PRODUCER and (candidate['targetMessageId'] in retries):
            retry = retries[candidate['targetMessageId']]
            evidence = [positions[witness['messageId']] for witness in retry]
            number = len(facts) + 1
            title = 'MT-ForwardSM retry succeeds'
            statement = 'The first MAP attempt returned an error. A new transaction carried the identical MT-ForwardSM invoke and returned a final result. Handset delivery requires separate evidence.'
            facts.append({'fact': number, 'anchor': evidence[-1], 'evidence': evidence, 'title': title, 'statement': statement})
            bases[number] = {**candidate, 'producer': RETRY_PRODUCER, 'title': title, 'text': statement, 'witnesses': retry, 'evidenceMessageIds': [witness['messageId'] for witness in retry]}
            continue
        if not already_described and candidate.get('producer') not in {None, IMS_PHASE_PRODUCER, 'sip-final-response/1', 'sbi-operation/1', 'rrc-paging-setup/1', 'pfcp-downlink-report/1', 'sdm-change-subscription/1', 'nas-registration-outcome/2', 'nas-registration-outcome/3', 'aka-confirmation-result/1', 'nas-security-after-aka/1'}:
            continue
        if candidate.get('producer') == 'sip-final-response/1' and candidate['targetMessageId'] in ims_anchors:
            continue
        anchor = positions.get(candidate['targetMessageId'])
        evidence = [positions.get(identity) for identity in candidate['evidenceMessageIds']]
        if anchor not in witnesses or any((position not in witnesses for position in evidence)):
            continue
        number = len(facts) + 1
        facts.append({'fact': number, 'anchor': anchor, 'evidence': evidence, 'title': candidate['title'], 'statement': candidate['text'], **({'alreadyDescribed': True} if already_described else {})})
        bases[number] = candidate
    return ({'observations': observations, 'verifiedFacts': facts}, witnesses, bases)

def authored_signal_flow(context, witnesses, bases, output, *, version=SIGNAL_DRAFT_VERSION, verified_version=None):
    if not isinstance(output, dict) or set(output) != {'notes'} or (not isinstance(output['notes'], list)):
        raise ValueError('invalid signal draft')
    drafts = []
    previous = 0
    rule_anchors = {fact['anchor'] for fact in context['verifiedFacts'] if fact.get('alreadyDescribed')}
    for note in output['notes']:
        if not isinstance(note, dict) or set(note) - {'anchor', 'evidence', 'title', 'text', 'display', 'fact'}:
            raise ValueError('invalid signal note')
        anchor, evidence = (note.get('anchor'), note.get('evidence'))
        if type(anchor) is not int or anchor <= previous or anchor not in witnesses or (not isinstance(evidence, list)) or (not evidence) or any((type(position) is not int or position not in witnesses for position in evidence)) or (anchor not in evidence) or (len(set(evidence)) != len(evidence)) or (note.get('display') not in ('diagram', 'details')) or any((not isinstance(note.get(key), str) or not note[key].strip() or len(note[key]) > limit or ('\n' in note[key]) or ('\r' in note[key]) or (not public_operation_text_is_safe(note[key])) for key, limit in (('title', 65), ('text', 350)))):
            raise ValueError('invalid note or evidence')
        previous = anchor
        if anchor in rule_anchors:
            continue
        base = None
        target = witnesses[anchor]['messageId']
        bound = [witnesses[position] for position in evidence]
        candidate = {'id': 'ai-signal-' + target, 'targetMessageId': target, 'evidenceMessageIds': [item['messageId'] for item in bound], 'witnesses': bound, 'title': note['title'].strip()}
        if 'fact' in note:
            number = note['fact']
            if type(number) is not int or number not in bases:
                raise ValueError('unknown verified fact')
            fact = context['verifiedFacts'][number - 1]
            if anchor != fact['anchor'] or evidence != fact['evidence']:
                raise ValueError('verified fact evidence changed')
            base = bases[number]
            candidate['baseCandidateId'] = base['id']
            if base.get('producer') == IMS_PHASE_PRODUCER:
                candidate = {**base, 'id': 'ai-flow-' + base['id'], 'baseCandidateId': base['id']}
            elif verified_version == harness.VERSION and base.get('producer') == 'sip-final-response/1' and base.get('fieldPath'):
                status = re.fullmatch('[A-Z]+ received SIP ([2-6][0-9]{2})', base['title'])
                if status:
                    candidate = {**base, 'id': candidate['id'], 'baseCandidateId': base['id'], 'fieldDisplay': {'label': 'SIP status code', 'value': status[1]}}
        retry_facts = [fact for fact in context['verifiedFacts'] if fact['anchor'] == anchor and bases[fact['fact']].get('producer') == RETRY_PRODUCER]
        if retry_facts:
            verified = bases[retry_facts[0]['fact']]
            candidate.update(baseCandidateId=verified['id'], title=verified['title'], witnesses=verified['witnesses'], evidenceMessageIds=verified['evidenceMessageIds'])
            if verified_version in (harness.RETRY_SCOPE_VERSION, harness.VERSION) and base is verified:
                candidate['targetMessageIds'] = verified['evidenceMessageIds']
        if not candidate.get('fieldPath') and note['display'] == 'details':
            candidate['detailsOnly'] = True
        text = verified['text'] if retry_facts else note['text'].strip()
        observation = context['observations'][anchor - 1]
        if version != PREVIOUS_SIGNAL_DRAFT_VERSION and base and (base.get('producer') == 'pfcp-downlink-report/1'):
            text = base['text']
        if version == PFCP_SIGNAL_DRAFT_VERSION and observation.get('pfcpCause') == 1 and (observation.get('message') == 'PFCP Session Modification Response'):
            candidate['title'] = 'PFCP session modification accepted'
            text = 'The response carries PFCP Cause 1 (Request accepted). User-plane delivery requires separate evidence.'
        if version in NGAP_OUTCOME_VERSIONS and observation.get('setupAccepted'):
            accepted = ', '.join(map(str, observation['setupAccepted']))
            rejected = ', '.join(map(str, observation.get('setupFailed', ())))
            candidate['title'] = 'NGAP reports PDU session resource setup'
            text = f'The response lists successful resource setup for PDU session IDs {accepted}.'
            if rejected:
                text += f' It lists failed setup for PDU session IDs {rejected}.'
        drafts.append({**candidate, 'producer': DRAFT_PRODUCER, 'status': 'needs_review', 'draftStyle': 'flow', 'text': text})
    return drafts

def compact_signal_context(context):
    observations = []
    for observation in context['observations']:
        row = [observation.get(key) for key in COMPACT_SIGNAL_FIELDS]
        extra = {key: value for key, value in observation.items() if key not in COMPACT_SIGNAL_FIELDS}
        if extra:
            row.append(extra)
        else:
            while row[-1] is None:
                row.pop()
        observations.append(row)
    facts = [[fact[key] for key in COMPACT_SIGNAL_FACT_FIELDS if key in fact] for fact in context['verifiedFacts']]
    return {'observationColumns': [*COMPACT_SIGNAL_FIELDS, 'attributes'], 'factColumns': COMPACT_SIGNAL_FACT_FIELDS, 'observations': observations, 'verifiedFacts': facts}

def draft_signal_flow(batch, rows, reading, *, record_result):
    if not flow_draft_available(reading):
        return {'status': 'unavailable'}
    context, witnesses, bases = signal_flow_context(batch, rows, reading=reading)
    if not witnesses:
        return {'status': 'no_evidence'}
    rule_anchors = {fact['anchor'] for fact in context['verifiedFacts'] if fact.get('alreadyDescribed')}
    if len(rule_anchors) == len(rows):
        return {'status': 'rule_covered'}
    verified_only = current_app.config.get('CAPTURE_DESCRIPTION_VERIFIED_ONLY')
    inputs = {'prompt': SIGNAL_DRAFT_VERSION, 'resource': reading.resource, 'draftFlow': True, **context}
    system_prompt = SIGNAL_DRAFT_PROMPT
    model_context = context
    if verified_only:
        model_context = harness.model_input(context)
        if not model_context:
            return {'status': 'no_evidence'}
        system_prompt = harness.PROMPT
        inputs['prompt'] = harness.VERSION
        inputs['modelInput'] = {'format': harness.VERSION, 'sha256': replay_digest(model_context)}
    start = time.monotonic()
    try:
        if verified_only:
            model, output, usage = _invoke(None, model_context, system_prompt=system_prompt)
            notes = harness.restore_notes(context, output)
        else:
            model, output, usage = _invoke('', context, system_prompt=SIGNAL_DRAFT_PROMPT)
            notes = output
        drafts = authored_signal_flow(context, witnesses, bases, notes, verified_version=harness.VERSION if verified_only else None)
        result = {'status': 'matched' if drafts else 'abstained', 'ids': [draft['id'] for draft in drafts], 'model': model, 'promptVersion': inputs['prompt'], 'inputSha256': replay_digest(inputs), 'elapsedMs': round((time.monotonic() - start) * 1000), **({'verifiedFactsReviewed': len(model_context)} if verified_only else {'observationsReviewed': len(context['observations'])})}
        if isinstance(usage, dict):
            result['usage'] = {key: usage[key] for key in ('input_tokens', 'output_tokens', 'prompt_tokens', 'completion_tokens') if type(usage.get(key)) is int and usage[key] >= 0}
        identity = record_result({'version': REPLAY_VERSION, 'input': inputs, 'systemPrompt': system_prompt, 'output': output, 'result': result, 'derivedCandidates': drafts})
    except (OSError, ValueError, TypeError, RuntimeError, requests.RequestException):
        return {'status': 'unavailable'}
    return {**result, 'receiptId': identity, 'derivedCandidates': drafts}

def draft_ims_flow(batch, reading, *, record_result):
    if current_app.config.get('CAPTURE_DESCRIPTION_VERIFIED_ONLY') or not flow_draft_available(reading):
        return {'status': 'unavailable'}
    _, facts = ims_flow_facts(batch)
    if not facts:
        return {'status': 'no_evidence'}
    inputs = {'prompt': IMS_DRAFT_PROMPT_VERSION, 'question': '', 'resource': reading.resource, 'draftFlow': True, 'observations': facts}
    start = time.monotonic()
    try:
        model, output, usage = _invoke('', facts, system_prompt=IMS_DRAFT_PROMPT)
        drafts = authored_ims_flow(batch, output)
        if not drafts:
            return {'status': 'abstained'}
        result = {'status': 'matched', 'ids': [draft['id'] for draft in drafts], 'model': model, 'promptVersion': IMS_DRAFT_PROMPT_VERSION, 'inputSha256': replay_digest(inputs), 'elapsedMs': round((time.monotonic() - start) * 1000)}
        if isinstance(usage, dict):
            result['usage'] = {key: usage[key] for key in ('input_tokens', 'output_tokens', 'prompt_tokens', 'completion_tokens') if type(usage.get(key)) is int and usage[key] >= 0}
        identity = record_result({'version': REPLAY_VERSION, 'input': inputs, 'systemPrompt': IMS_DRAFT_PROMPT, 'output': output, 'result': result, 'derivedCandidates': drafts})
    except (OSError, ValueError, TypeError, RuntimeError, requests.RequestException):
        return {'status': 'unavailable'}
    return {**result, 'receiptId': identity, 'derivedCandidates': drafts}

def replay_digest(record):
    return hashlib.sha256(json.dumps(record, sort_keys=True, ensure_ascii=True, separators=(',', ':')).encode('utf-8')).hexdigest()

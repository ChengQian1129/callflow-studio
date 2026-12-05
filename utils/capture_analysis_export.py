"""Write a private NDJSON export from the capture observation index."""

import json
from tempfile import SpooledTemporaryFile

from utils.capture_import import MESSAGE_ID
from utils.capture_import_index import all_session_records, observation_rows, selected_rows
from utils.capture_preview import CaptureReadError, field_nodes
from utils.capture_rotation import rotation_frame_sources


def _record(reading, observation, include_source_urls):
    data = reading._coordinates(observation)
    if reading.case:
        data['stepIds'] = reading.case_messages[observation['id']]
    data['readingFieldIds'] = observation.get('readingFieldIds', [])
    data['timestamp'] = observation['timestamp']
    if parts := rotation_frame_sources(reading.job, observation['frames']):
        if not include_source_urls:
            for part in parts:
                del part['url']
        data['rotationSources'] = parts
    matches = observation.get('templateMatches', ())
    if reading.case and matches:
        roots = reading._field_roots(observation['id'], observation)
        allowed = {node['id'] for _, node in field_nodes(roots)}
        matches = [{
            **match,
            **{key: [field for field in match.get(key, ()) if allowed.issuperset(field['fieldIds'])]
               for key in ('parameters', 'remarks', 'endpoints') if key in match},
        } for match in matches if match['fieldId'] in allowed]
    data['analysisMatches'] = list(matches)
    return data


def _line(file, record_type, **record):
    row = json.dumps({'type': record_type, **record}, ensure_ascii=False, separators=(',', ':'))
    file.write((row + '\n').encode('utf-8'))


def analysis_export(reading, ids, query, protocol, context, *, include_source_urls=True, combined=False):
    """Return an attachment staged before any bytes are sent."""
    if ids is not None and (not isinstance(ids, list) or not ids
            or any(not isinstance(identity, str) or not MESSAGE_ID.fullmatch(identity) for identity in ids)
            or len(ids) != len(set(ids))):
        raise CaptureReadError('Select valid capture observations to export.')
    selected_scope = query or protocol or any(context.values())
    if combined and (reading.case or ids is not None or selected_scope):
        raise CaptureReadError('A combined report requires the whole capture.')
    if ids is not None and selected_scope:
        raise CaptureReadError('Export selected observations or a filtered view.')
    if reading.case:
        if selected_scope:
            raise CaptureReadError('Export the observations saved in this Case without a capture filter.')
        if ids is not None and not reading.case_messages.keys() >= set(ids):
            raise FileNotFoundError
        ids = ids if ids is not None else list(reading.case_messages)

    file = SpooledTemporaryFile(max_size=2 * 1024 * 1024)
    try:
        with reading.store._browse(reading.owner, reading.asset_id) as database:
            session = None
            if ids is not None:
                rows = selected_rows(database, ids)
                if len(rows) != len(ids):
                    raise FileNotFoundError
            else:
                if session_id := context.get('sessionId'):
                    result = database.execute('SELECT content FROM sessions WHERE id = ?', (session_id,)).fetchone()
                    if not result:
                        raise FileNotFoundError
                    if not query and not protocol and not any(value for key, value in context.items() if key != 'sessionId'):
                        session = json.loads(result[0])
                rows = observation_rows(database, query, protocol, context)
            profile = reading.job.get('analysisProfile')
            source = {'filename': reading.job['filename'], 'format': reading.job['format']}
            if not include_source_urls:
                source['local'] = True
            if not reading.case and (parts := reading.job.get('rotationParts')):
                source['rotationParts'] = parts
            scope = ('combined' if combined else 'case' if reading.case else 'selected' if ids is not None
                     else 'session' if session else 'filtered' if selected_scope else 'capture')
            _line(file, 'capture', schemaVersion=1, resource=reading.resource, source=source,
                  scope=scope,
                  **({'analysisProfile': {key: profile[key] for key in ('id', 'sha256', 'ftpControlPort') if key in profile}}
                     if profile else {}))
            if session:
                _line(file, 'session', **session)
            if combined:
                for entry in all_session_records(database):
                    _line(file, 'session', **entry)
            count = 0
            for _, content in rows:
                _line(file, 'observation', **_record(reading, json.loads(content), include_source_urls))
                count += 1
            _line(file, 'end', observationCount=count)
        file.seek(0)
        return file
    except BaseException:
        file.close()
        raise

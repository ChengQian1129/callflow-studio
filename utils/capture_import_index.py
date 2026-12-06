"""Derived, owner-scoped index for browsing decoded capture messages."""
from contextlib import closing
from datetime import datetime, timezone
import json
import os
import sqlite3
from urllib.parse import quote
import uuid


INDEX_FILENAME = 'browse-v4.sqlite3'
PAGE_SIZE = 100
FRAME_DISPLAY_LIMIT = 8
LABEL_DISPLAY_LIMIT = 512


def _utc_search(epoch):
    try:
        return datetime.fromtimestamp(float(epoch), timezone.utc).isoformat(sep=' ', timespec='milliseconds')
    except (ValueError, OverflowError, OSError):
        return ''


def write_browse_index(directory, messages, sessions=()):
    path = directory / INDEX_FILENAME
    temporary = path.with_name(f'{path.name}.{uuid.uuid4().hex}.tmp')
    try:
        with closing(sqlite3.connect(temporary)) as database:
            database.executescript("""
                CREATE TABLE messages (
                    position INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE,
                    protocol TEXT NOT NULL, search TEXT NOT NULL,
                    transaction_id TEXT,
                    ran_ue_id TEXT, amf_ue_id TEXT, sctp_scope TEXT,
                    content TEXT NOT NULL
                );
                CREATE INDEX transactions ON messages (transaction_id, position);
                CREATE TABLE message_frames (
                    frame INTEGER NOT NULL, position INTEGER NOT NULL,
                    PRIMARY KEY (frame, position)
                ) WITHOUT ROWID;
                CREATE TABLE sessions (
                    id TEXT PRIMARY KEY, first_frame INTEGER NOT NULL, search TEXT NOT NULL,
                    outcome TEXT NOT NULL, content TEXT NOT NULL
                ) WITHOUT ROWID;
                CREATE TABLE session_messages (
                    session_id TEXT NOT NULL, message_id TEXT NOT NULL,
                    PRIMARY KEY (session_id, message_id)
                ) WITHOUT ROWID;
            """)
            database.executemany('INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', (
                (position, message['id'], message['protocol'], ' '.join((
                    message['id'], message['protocol'], message['messageName'],
                    f"{message['src']}:{message['src_port']}", f"{message['dst']}:{message['dst_port']}",
                    _sip_search(message.get('sip', {})), _pfcp_search(message.get('pfcp', {})),
                )).lower(), message.get('sip', {}).get('transactionId'),
                 message.get('ngap', {}).get('ranUeId'), message.get('ngap', {}).get('amfUeId'),
                 message.get('ngap', {}).get('association', {}).get('scope'),
                 json.dumps(message, ensure_ascii=False, separators=(',', ':')))
                for position, message in enumerate(messages)
            ))
            database.executemany('INSERT INTO message_frames VALUES (?, ?)', (
                (frame, position) for position, message in enumerate(messages) for frame in set(message['frames'])
            ))
            database.executemany('INSERT INTO sessions VALUES (?, ?, ?, ?, ?)', (
                (session['id'], session['firstFrame'], ' '.join((session['caller'], session['callee'],
                 session['callId'], session['startTime'], session['endTime'],
                 _utc_search(session['startTime']), _utc_search(session['endTime']),
                 session.get('name', ''), session.get('reason', ''),
                 *[item['status'] for item in session['branches']])).lower(), session['outcome'],
                 json.dumps({key: value for key, value in session.items() if key != 'messageIds'},
                            ensure_ascii=False, separators=(',', ':'))) for session in sessions
            ))
            database.executemany('INSERT INTO session_messages VALUES (?, ?)', (
                (session['id'], identity) for session in sessions for identity in session['messageIds']
            ))
            database.commit()
        try:
            os.replace(temporary, path)
        except PermissionError:
            # Another process may have finished indexing the same immutable asset.
            if not path.is_file():
                raise
    finally:
        temporary.unlink(missing_ok=True)


def open_browse_index(path):
    value = str(path)
    # An extended Windows path is not a URI authority. Encode it as the path
    # component so SQLite sees the exact native path after URI decoding.
    uri = 'file:' + quote(value, safe='') if os.name == 'nt' and value.startswith('\\\\?\\') else path.as_uri()
    return closing(sqlite3.connect(uri + '?mode=ro', uri=True))


def _sip_search(sip):
    return ' '.join((sip.get('method', ''), sip.get('cseq', ''), sip.get('status', ''),
                     sip.get('callId', ''), *sip.get('finalStatuses', [])))


def _pfcp_search(pfcp):
    return ' '.join(pfcp.values())


def _filters(query, protocol, context, allowed_ids=None):
    conditions, parameters = [], []
    if protocol:
        conditions.append('protocol = ?')
        parameters.append(protocol)
    if identity := context.get('sessionId'):
        conditions.append('id IN (SELECT message_id FROM session_messages WHERE session_id = ?)')
        parameters.append(identity)
    if stream := context.get('ftpStream'):
        conditions.append("protocol = 'FTP' AND json_extract(content, '$.tcp_stream') = ?")
        parameters.append(stream)
    if template := context.get('template'):
        condition = {
            'visible': "json_extract(value, '$.hidden') = 0",
            'bookmarks': "json_extract(value, '$.hidden') = 0 AND json_extract(value, '$.bookmark') = 1",
            'all': '1',
        }[template]
        conditions.append("EXISTS (SELECT 1 FROM json_each(content, '$.templateMatches') WHERE " + condition + ')')
    for key, column in (('ranUeId', 'ran_ue_id'), ('amfUeId', 'amf_ue_id'), ('sctpScope', 'sctp_scope')):
        value = context.get(key)
        if value:
            conditions.append(column + ' = ?')
            parameters.append(value)
    for key, path in (('sipMethod', '$.sip.method'), ('sipStatus', '$.sip.status')):
        if value := context.get(key):
            conditions.append(f"json_extract(content, '{path}') = ?")
            parameters.append(value)
    for key, field in (('radioUeId', 'ueId'), ('radioDirection', 'direction'), ('radioBearerType', 'bearerType'),
                       ('radioBearerId', 'bearerId'), ('radioScope', 'scope')):
        if value := context.get(key):
            conditions.append(f"json_extract(content, '$.radioBearer.{field}') = ?")
            parameters.append(value)
    if allowed_ids is not None:
        conditions.append('id IN (SELECT value FROM json_each(?))')
        parameters.append(json.dumps(list(allowed_ids)))
    if query.isascii() and query.isdigit():
        conditions.append('position IN (SELECT position FROM message_frames WHERE frame = ?)')
        parameters.append(min(int(query), 2**63 - 1))
    elif query:
        column = 'search' if allowed_ids is None else """lower(
            id || ' ' || protocol || ' ' || json_extract(content, '$.messageName') || ' ' ||
            json_extract(content, '$.src') || ':' || json_extract(content, '$.src_port') || ' ' ||
            json_extract(content, '$.dst') || ':' || json_extract(content, '$.dst_port') || ' ' ||
            coalesce(json_extract(content, '$.sip.method'), '') || ' ' ||
            coalesce(json_extract(content, '$.sip.cseq'), '') || ' ' ||
            coalesce(json_extract(content, '$.sip.status'), '') || ' ' ||
            coalesce(json_extract(content, '$.sip.callId'), '') || ' ' ||
            coalesce(json_extract(content, '$.pfcp.sequence'), '') || ' ' ||
            coalesce(json_extract(content, '$.pfcp.seid'), '') || ' ' ||
            coalesce(json_extract(content, '$.pfcp.cause'), '') || ' ' ||
            coalesce(json_extract(content, '$.pfcp.fSeidIpv4'), '')
        )"""
        for term in query.lower().split():
            conditions.append(f'instr({column}, ?) > 0')
            parameters.append(term)
    return (' WHERE ' + ' AND '.join(conditions) if conditions else ''), parameters


def session_page(database, page, query, outcome, focus=None, kind='sip', template_filter=False):
    conditions = ['instr(search, ?) > 0' for _ in query.split()]
    parameters = query.lower().split()
    if kind == 'fxt':
        conditions.append("json_extract(content, '$.kind') = 'fxt'")
        if template_filter:
            conditions.append("json_extract(content, '$.includedByTemplate') = 1")
    else:
        conditions.append("json_extract(content, '$.kind') IS NULL")
    if outcome:
        conditions.append("(outcome = ? OR (? = 'connected' AND outcome = 'released'))")
        parameters.extend((outcome, outcome))
    where = ' WHERE ' + ' AND '.join(conditions) if conditions else ''
    total = database.execute('SELECT COUNT(*) FROM sessions' + where, parameters).fetchone()[0]
    rows = database.execute('''SELECT content, id IN (
        SELECT session_id FROM session_messages WHERE message_id = ?) AS includes_focus FROM sessions'''
        + where + ' ORDER BY includes_focus DESC, first_frame, id LIMIT ? OFFSET ?',
        [focus, *parameters, PAGE_SIZE, page * PAGE_SIZE])
    return {'sessions': [{**json.loads(content), 'includesFocus': bool(included)} for content, included in rows], 'page': page,
            'pageSize': PAGE_SIZE, 'matchedCount': total}


def matching_ids(database, query, protocol, context):
    where, parameters = _filters(query, protocol, context)
    return [row[0] for row in database.execute('SELECT id FROM messages' + where + ' ORDER BY position', parameters)]


def matching_sip_session(database, message_ids, first_message_id):
    row = database.execute("""SELECT content FROM sessions WHERE id = ?
        AND json_extract(content, '$.kind') IS NULL
        AND json_extract(content, '$.messageCount') = ?""", (first_message_id, len(message_ids))).fetchone()
    if row and set(matching_ids(database, '', '', {'sessionId': first_message_id})) == set(message_ids):
        return json.loads(row[0])
    return None


def observation_rows(database, query, protocol, context):
    where, parameters = _filters(query, protocol, context)
    return database.execute('SELECT position, content FROM messages' + where + ' ORDER BY position', parameters)


def all_session_records(database):
    for (content,) in database.execute('SELECT content FROM sessions ORDER BY first_frame, id'):
        session = json.loads(content)
        session['messageIds'] = [identity for (identity,) in database.execute(
            '''SELECT messages.id FROM session_messages
               JOIN messages ON messages.id = session_messages.message_id
               WHERE session_id = ? ORDER BY messages.position''', (session['id'],))]
        yield session


def selected_rows(database, identities):
    rows = []
    for start in range(0, len(identities), 500):
        group = identities[start:start + 500]
        placeholders = ','.join('?' for _ in group)
        rows.extend(database.execute(f'SELECT position, content FROM messages WHERE id IN ({placeholders})', group))
    return sorted(rows)


def related_id(message):
    evidence = message.get('relayEvidence', {})
    return evidence.get('requestId') or evidence.get('responseId')


def _frames(message):
    return {'frames': message['frames'][:FRAME_DISPLAY_LIMIT], 'frameCount': len(message['frames'])}


def message_page(database, page, query, protocol, context, *, allowed_ids=None, page_size=PAGE_SIZE, reading=False):
    where, parameters = _filters(query, protocol, context, allowed_ids)
    total = database.execute('SELECT COUNT(*) FROM messages' + where, parameters).fetchone()[0]
    observations = [json.loads(row[0]) for row in database.execute(
        'SELECT content FROM messages' + where + ' ORDER BY position LIMIT ? OFFSET ?',
        [*parameters, page_size, page * page_size],
    )]
    peers = {}
    related = {peer for message in observations if (peer := related_id(message))}
    if allowed_ids is not None:
        related.intersection_update(allowed_ids)
    for _, content in selected_rows(database, sorted(related)):
        peer = json.loads(content)
        http = peer.get('http', {})
        peers[peer['id']] = {'id': peer['id'], 'http': {key: http[key] for key in ('kind', 'status') if key in http},
                            **_frames(peer)}

    messages = []
    for observation in observations:
        message = {key: observation[key] for key in (
            'id', 'protocol', 'src', 'dst', 'src_port', 'dst_port', 'warnings',
        )}
        label = observation['messageName']
        message.update(_frames(observation), messageName=label if len(label) <= LABEL_DISPLAY_LIMIT
                       else label[:LABEL_DISPLAY_LIMIT - 3] + '...',
                       counterpart=peers.get(related_id(observation)))
        if 'sip' in observation:
            sip = observation['sip']
            message['sip'] = {key: sip[key] for key in ('method', 'cseq', 'status', 'finalStatuses', 'transactionSize')
                              if key in sip}
            if allowed_ids is None and sip.get('retransmissionOf'):
                message['sip']['retransmissionOf'] = sip['retransmissionOf']
        if observation.get('ngap'):
            message['ngap'] = observation['ngap']
        if observation.get('pfcp'):
            message['pfcp'] = observation['pfcp']
        if observation.get('radioBearer'):
            message['radioBearer'] = observation['radioBearer']
        if not reading and observation['protocol'] == 'FTP' and observation.get('tcp_stream'):
            message['ftpStream'] = observation['tcp_stream']
        if not reading and (matches := observation.get('templateMatches')):
            match = next((item for item in matches if not item['hidden']), matches[0])
            message['templateMatch'] = {key: match[key] for key in ('title', 'bookmark', 'hidden')}
            message['templateMatch']['title'] = match['title'][:LABEL_DISPLAY_LIMIT]
        for side in ('source', 'target'):
            label = observation.get(side)
            participant = observation.get('nodeParticipants', {}).get(side, {})
            # A role-only endpoint has no observed device instance. The
            # import list can show its role without displaying a lane suffix.
            if not reading and participant.get('reason') == 'Transport endpoints unavailable':
                label = participant.get('role') or label
            if label:
                message[side] = label[:LABEL_DISPLAY_LIMIT]
        if reading:
            message['direction'] = observation.get('direction', 'unknown')
            sip = observation.get('sip', {})
            if allowed_ids is None and sip.get('transactionId'):
                message['sip']['transactionId'] = sip['transactionId']
            if allowed_ids is not None and 'sip' in message:
                for key in ('finalStatuses', 'transactionSize'):
                    message['sip'].pop(key, None)
            if sender := observation.get('sipParticipants', {}).get('responseSender'):
                message['responseSender'] = sender
        messages.append(message)
    return {'messages': messages, 'page': page, 'pageSize': page_size, 'matchedCount': total}


def review_rows(database, focus_id):
    primary = selected_rows(database, [focus_id])
    if not primary:
        return [], []
    focus = json.loads(primary[0][1])
    transaction_id = focus.get('sip', {}).get('transactionId')
    if transaction_id:
        members = database.execute('SELECT position, id, content FROM messages WHERE transaction_id = ? ORDER BY position LIMIT ?',
                                   (transaction_id, PAGE_SIZE + 1)).fetchall()
        if len(members) <= PAGE_SIZE:
            rows = {position: content for position, _, content in members}
            position = primary[0][0]
            rows.update(database.execute('SELECT position, content FROM messages WHERE position BETWEEN ? AND ?',
                                         (position - 2, position + 2)))
            return sorted(rows.items()), [identity for _, identity, _ in members]
    peer_id = related_id(focus)
    peer = selected_rows(database, [peer_id]) if peer_id else []
    centers = primary + peer
    observations = {}
    for position, _ in centers:
        observations.update(database.execute(
            'SELECT position, content FROM messages WHERE position BETWEEN ? AND ?',
            (position - 2, position + 2),
        ))
    return sorted(observations.items()), [focus_id, peer_id] if peer else [focus_id]

"""Read FTP control and transfer evidence from decoded capture observations."""

from collections import defaultdict
from xml.etree import ElementTree as ET

from scripts.pdml_carrier import physical_carrier
from utils.capture_tcp_diagnostics import tcp_diagnostics


TRANSFER_COMMANDS = frozenset(('RETR', 'STOR', 'STOU', 'APPE', 'LIST', 'NLST', 'MLSD'))
COMMAND = 'ftp.request.command'
REPLY = 'ftp.response.code'
DATA = 'ftp-data.command'


def record_ftp_observation(packet, match, observation, message):
    field = match.opcode
    name = field.get('name')
    if name not in (COMMAND, REPLY, DATA) or not message.get('tcp_stream'):
        return
    value = field.get('show') or ''
    if name == DATA:
        def frame_ref(selector):
            nodes = packet.values(match.scope, selector)
            value = nodes[0].get('show', '') if len(nodes) == 1 else ''
            return int(value) if value.isascii() and value.isdecimal() and len(value) <= 9 else 0

        setup = frame_ref('ftp-data.setup-frame')
        command = frame_ref('ftp-data.command-frame')
        value = (value.split(' ', 1)[0], setup, command)
    message.setdefault('_ftpObservations', []).append((name, value, observation))


def _location(message):
    location = message['packetLocations'][0]
    return location.get('sectionNumber', ''), location['interfaceId']


def _peers(message):
    return tuple(sorted((message['src'], message['dst'])))


def _connection(message):
    return (*_location(message), _peers(message), message['tcp_stream'])


def _direction(message):
    return message['src'], message['src_port'], message['dst'], message['dst_port']


def _tcp_key(carrier, section, interface):
    source, source_port, target, target_port = _direction(carrier)
    stream = carrier['tcp_stream']
    if all((source, source_port, target, target_port, stream)) and (source, source_port) != (target, target_port):
        return (section, interface, tuple(sorted(((source, source_port), (target, target_port)))), stream)
    return None


def tcp_transport_events(path, control_port, data_keys, cancelled, *, diagnostics=None, context=False):
    """Visit physical TCP flags and diagnostics within the selected profile scope."""
    if hasattr(path, 'seek'):
        path.seek(0)
    parser = ET.iterparse(path, events=('start', 'end'))
    _, root = next(parser)
    for event, packet in parser:
        if event != 'end' or packet.tag != 'packet':
            continue
        if cancelled():
            return
        if packet.find('proto[@name="tcp"]/field[@name="tcp.flags"]') is not None:
            carrier, tcp = physical_carrier(packet)
            if tcp is not None and tcp.get('name') == 'tcp':
                flags = tcp.findall('field[@name="tcp.flags"]')
                frame = packet.find('proto[@name="frame"]')
                if len(flags) == 1 and frame is not None:
                    section = frame.find('field[@name="frame.section_number"]')
                    interface = frame.find('field[@name="frame.interface_id"]')
                    key = _tcp_key(carrier, section.get('show', '') if section is not None else '',
                                   interface.get('show', '') if interface is not None else '')
                    control = (carrier['src_port'] == control_port) != (carrier['dst_port'] == control_port)
                    if key and (control_port is None or control or key in data_keys):
                        action = _tcp_flag_action(flags[0]) if control_port is not None else None
                        findings = tcp_diagnostics(tcp, packet=packet if context else None) if diagnostics else []
                        if action or findings:
                            yield packet, tcp, carrier, key, control, action, findings
        root.clear()


def _tcp_flag_action(flags):
    try:
        value = int(flags.get('show', ''), 16)
    except ValueError:
        return None
    if value & 0x04:
        return 'RST', 'tcp.flags.reset'
    if value & 0x02:
        return ('SYN, ACK' if value & 0x10 else 'SYN'), 'tcp.flags.syn'
    if value & 0x01:
        return 'FIN', 'tcp.flags.fin'
    return None


def build_ftp_transport_sessions(groups):
    sessions = []
    for control, rows in groups.values():
        first, first_match, first_action = rows[0]
        last, last_match, _ = rows[-1]
        caller, callee = first['source'], first['target']
        if first_action == 'SYN, ACK':
            caller, callee = callee, caller
        closing_directions = set()
        closure = reset = None
        for message, match, action in rows:
            if action == 'RST' and reset is None:
                reset = _witness(message, match)
            if action == 'FIN':
                closing_directions.add(_direction(message))
                if len(closing_directions) == 2 and closure is None:
                    closure = _witness(message, match)
        if reset:
            outcome, reason, result = 'failure', 'TCP reset observed', reset
        elif closure:
            outcome, reason, result = 'success', 'TCP FIN observed in both directions', closure
        else:
            reason = ('TCP FIN observed in one direction' if closing_directions else 'No TCP close observed')
            outcome, result = 'incomplete', None
        message_ids = [message['id'] for message, _, _ in rows]
        sessions.append({
            'id': 'ftptcp' + first['id'], 'kind': 'fxt',
            'name': 'FTP control TCP lifecycle' if control else 'FTP data TCP lifecycle',
            'reason': reason, 'includedByTemplate': True, 'caller': caller, 'callee': callee,
            'callId': 'TCP ' + first['tcp_stream'], 'firstFrame': first_match['frame'],
            'lastFrame': last_match['frame'], 'startTime': first['timestamp'], 'endTime': last['timestamp'],
            'outcome': outcome, 'messageIds': message_ids, 'messageCount': len(message_ids),
            'results': {outcome: result} if result else {},
            'branches': [_witness(message, match) for message, match, _ in rows
                         if not result or message['id'] != result['messageId']],
        })
    return sessions


def _valid_data(row, transfer, setup_frames):
    message, observation, (verb, setup_frame, command_frame) = row
    command, match = transfer['command']
    setup = setup_frames.get(setup_frame)
    if (verb != transfer['verb'] or not setup or not _peers(command)[0]
            or _connection(message) == _connection(command)
            or (_location(message), _peers(message)) != (_location(command), _peers(command))):
        return False
    setup_message, setup_kind, value = setup
    return (setup_frame < command_frame == match['frame'] < observation['frame']
            and _connection(setup_message) == _connection(command)
            and ((setup_kind == COMMAND and value in ('PORT', 'EPRT')
                  and _direction(setup_message) == _direction(command))
                 or (setup_kind == REPLY and value in ('227', '229')
                     and _direction(setup_message) == (*_direction(command)[2:], *_direction(command)[:2]))))


def _session(transfer, data_rows):
    command, match = transfer['command']
    events = [transfer['command'], *transfer['responses'], *data_rows]
    events.sort(key=lambda event: (event[1]['frame'], event[0]['order']))
    last, last_match = events[-1]
    outcome, reason, result = 'incomplete', 'No final FTP reply', {}
    if abort := transfer.get('abort'):
        if interrupted := transfer.get('abort_interrupted'):
            outcome, reason = 'failure', 'Server confirmed that ABOR interrupted the transfer'
            result[outcome] = _witness(*interrupted)
        elif rejection := transfer.get('abort_rejection'):
            reason = 'Server rejected ABOR without confirming the transfer outcome'
            result[outcome] = _witness(*rejection)
        else:
            reason = 'ABOR observed without a confirmed transfer outcome'
            result[outcome] = _witness(*abort)
    elif terminal := transfer.get('terminal'):
        final, reply, code = terminal
        if code.startswith(('4', '5')):
            outcome, reason = 'failure', 'Server rejected or aborted the transfer'
        elif data_rows:
            if data_rows[-1][1]['frame'] <= reply['frame']:
                outcome, reason = 'success', 'Server reported completion with related data frames'
            else:
                reason = 'Related data frames continued after the server reported completion'
        else:
            reason = 'Server reported completion without captured data evidence'
        result[outcome] = _witness(final, reply)
    branches = [_witness(*data_rows[0])] if data_rows else []
    if abort and result[outcome]['messageId'] != abort[0]['id']:
        branches.append(_witness(*abort))
    if confirmation := transfer.get('abort_confirmation'):
        branches.append(_witness(*confirmation))
    return {
        'id': 'ftp' + command['id'], 'kind': 'fxt', 'name': f"FTP {transfer['verb']}",
        'reason': reason, 'includedByTemplate': True, 'caller': command['source'], 'callee': command['target'],
        'callId': 'TCP ' + command['tcp_stream'], 'firstFrame': match['frame'], 'lastFrame': last_match['frame'],
        'startTime': command['timestamp'], 'endTime': last['timestamp'], 'outcome': outcome,
        'messageIds': list(dict.fromkeys(message['id'] for message, _ in events)),
        'messageCount': len({message['id'] for message, _ in events}), 'results': result,
        'branches': branches,
    }


def _witness(message, match):
    return {'messageId': message['id'], 'frame': match['frame'], 'fieldId': match['fieldId'],
            'sender': message['source'], 'recipient': message['target'], 'status': match['title']}


def _control_session(events, port):
    first, _, first_match = events[0]
    last, _, last_match = events[-1]
    caller, callee = ((first['target'], first['source']) if first['src_port'] == port
                      else (first['source'], first['target']))
    failures, branches = [], []
    quit_requested, quit_reply = False, None
    for message, (kind, value), match in events:
        if kind == COMMAND and value == 'QUIT':
            quit_requested = True
        elif kind == REPLY and value == '221' and quit_requested:
            quit_reply = _witness(message, match)
        elif kind == REPLY and (value == '421' or len(value) == 3 and value.isascii()
                                and value.isdecimal() and value.startswith('5')):
            failures.append(_witness(message, match))
        elif kind == COMMAND and value == 'ABOR':
            branches.append(_witness(message, match))
    if failures:
        outcome, reason = 'failure', 'Server reported an FTP command or service failure'
        results = {outcome: failures[0]}
        branches.extend(failures[1:])
        if quit_reply:
            branches.append(quit_reply)
    elif quit_reply:
        outcome, reason = 'success', 'Server confirmed FTP logout'
        results = {outcome: quit_reply}
    else:
        outcome, reason = 'incomplete', 'No confirmed FTP logout'
        results = {}
    message_ids = list(dict.fromkeys(message['id'] for message, *_ in events))
    return {
        'id': 'ftpcontrol' + first['id'], 'kind': 'fxt', 'name': 'FTP control connection',
        'reason': reason, 'includedByTemplate': True, 'caller': caller, 'callee': callee,
        'callId': 'TCP ' + first['tcp_stream'], 'firstFrame': first_match['frame'],
        'lastFrame': last_match['frame'], 'startTime': first['timestamp'], 'endTime': last['timestamp'],
        'outcome': outcome, 'messageIds': message_ids, 'messageCount': len(message_ids),
        'results': results, 'branches': sorted(branches, key=lambda branch: branch['frame']),
    }


def correlate_ftp_sessions(messages, *, control_port=None):
    pending, transfers, data_by_command = {}, [], defaultdict(list)
    control = defaultdict(list)
    setup_frames, ambiguous_setup = {}, set()
    for message in messages:
        observations = message.pop('_ftpObservations', ())
        if control_port and observations and message['src'] and message['dst']:
            source_port, target_port = message['src_port'], message['dst_port']
            if source_port and target_port and source_port != target_port:
                endpoints = tuple(sorted(((message['src'], source_port), (message['dst'], target_port))))
                for kind, value, match in observations:
                    if ((kind == COMMAND and target_port == control_port)
                            or (kind == REPLY and source_port == control_port)):
                        key = (*_location(message), endpoints, message['tcp_stream'])
                        control[key].append((message, (kind, value), match))
        if sum(kind == COMMAND for kind, _, _ in observations) > 1:
            # A frame reference cannot identify one of several pipelined commands
            # in this decoded message. Stop pairing replies on that connection.
            pending.pop(_connection(message), None)
            continue
        for kind, value, match in observations:
            frame = match['frame']
            if kind == DATA:
                data_by_command[value[2]].append((message, match, value))
                continue
            connection = _connection(message)
            if value in ('227', '229', 'PORT', 'EPRT'):
                if frame in setup_frames:
                    ambiguous_setup.add(frame)
                setup_frames[frame] = (message, kind, value)
            if kind == COMMAND:
                active = pending.get(connection)
                if (value == 'ABOR' and active and not active.get('abort')
                        and _direction(message) == _direction(active['command'][0])):
                    active['abort'] = (message, match)
                    active['responses'].append((message, match))
                    continue
                pending.pop(connection, None)
                if value in TRANSFER_COMMANDS:
                    transfer = {'verb': value, 'command': (message, match), 'responses': [], 'preliminary': False}
                    pending[connection] = transfer
                    transfers.append(transfer)
                continue
            transfer = pending.get(connection)
            if not transfer:
                continue
            command, witness = transfer['command']
            direction = _direction(command)
            if frame <= witness['frame'] or _direction(message) != (*direction[2:], *direction[:2]):
                continue
            if abort := transfer.get('abort'):
                if frame < abort[1]['frame']:
                    continue
                if value == '426':
                    transfer.setdefault('abort_interrupted', (message, match))
                    transfer['responses'].append((message, match))
                    continue
                if value in ('225', '226'):
                    transfer['abort_confirmation'] = (message, match)
                    transfer['responses'].append((message, match))
                    del pending[connection]
                    continue
                if value.startswith(('4', '5')) and len(value) == 3:
                    transfer['abort_rejection'] = (message, match)
                    transfer['responses'].append((message, match))
                    del pending[connection]
                continue
            if value in ('125', '150'):
                transfer['preliminary'] = True
                transfer['responses'].append((message, match))
            elif len(value) == 3 and value.isdecimal() and int(value) >= 200:
                if value.startswith(('4', '5')) or (value in ('226', '250') and transfer['preliminary']):
                    transfer['responses'].append((message, match))
                    transfer['terminal'] = (message, match, value)
                del pending[connection]

    for frame in ambiguous_setup:
        del setup_frames[frame]
    bound_transfers = []
    for transfer in transfers:
        _, match = transfer['command']
        associated = [(message, data_match) for message, data_match, refs in data_by_command[match['frame']]
                      if _valid_data((message, data_match, refs), transfer, setup_frames)]
        connections = {_connection(message) for message, _ in associated}
        bound_transfers.append((transfer, associated if len(connections) == 1 else []))
    return control, bound_transfers


def ftp_data_connection_keys(transfers):
    return {key for _, data_rows in transfers for message, _ in data_rows
            if (key := _tcp_key(message, *_location(message))) is not None}


def build_ftp_sessions(correlation, control_port):
    control, transfers = correlation
    return [_control_session(events, control_port) for events in control.values()] + [
        _session(transfer, data_rows) for transfer, data_rows in transfers]

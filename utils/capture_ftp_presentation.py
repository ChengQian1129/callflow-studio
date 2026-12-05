"""Presentation for versioned Callflow FTP observations."""

from utils.capture_ftp_sessions import COMMAND, REPLY


COMMANDS = {
    'USER': ('Authentication', 'User name', 'Identify the account for this FTP session.'),
    'PASS': ('Authentication', None, 'Submit the account password.'),
    'AUTH': ('Authentication', 'Mechanism', 'Request a security mechanism on the control connection.'),
    'PWD': ('Directory', None, 'Ask for the server working directory.'),
    'CWD': ('Directory', 'Path', 'Request a different working directory.'),
    'CDUP': ('Directory', None, 'Request the parent directory.'),
    'MKD': ('Directory', 'Path', 'Request creation of a directory.'),
    'RMD': ('Directory', 'Path', 'Request removal of a directory.'),
    'LIST': ('Directory', 'Listing argument', 'Request a directory listing on the data connection.'),
    'NLST': ('Directory', 'Listing argument', 'Request names on the data connection.'),
    'MLSD': ('Directory', 'Path', 'Request machine-readable directory entries on the data connection.'),
    'RETR': ('Download', 'File', 'Request file contents on the data connection.'),
    'STOR': ('Upload', 'File', 'Request storage of the data sent by the client.'),
    'STOU': ('Upload', 'File', 'Request storage under a unique name.'),
    'APPE': ('Upload', 'File', 'Request that data be appended to a server file.'),
    'DELE': ('File operation', 'File', 'Request deletion of a server file.'),
    'RNFR': ('File operation', 'Source name', 'Select the source for a rename.'),
    'RNTO': ('File operation', 'Target name', 'Supply the destination for a rename.'),
    'SIZE': ('File operation', 'File', 'Ask for the transfer size of a server file.'),
    'MDTM': ('File operation', 'File', 'Ask for a file modification timestamp.'),
    'PASV': ('Data setup', None, 'Ask the server to listen for a data connection.'),
    'EPSV': ('Data setup', 'Address family', 'Ask the server for a listening data port.'),
    'PORT': ('Data setup', 'Endpoint argument', 'Supply the client endpoint for the data connection.'),
    'EPRT': ('Data setup', 'Endpoint argument', 'Supply the address family and client endpoint for the data connection.'),
    'TYPE': ('Transfer settings', 'Transfer type', 'Select the representation used for transfer data.'),
    'MODE': ('Transfer settings', 'Transfer mode', 'Select how transfer data is framed.'),
    'STRU': ('Transfer settings', 'File structure', 'Select the structure of the transferred file.'),
    'FEAT': ('Server information', None, 'Ask which FTP extensions the server supports.'),
    'SYST': ('Server information', None, 'Ask for the server system type.'),
    'STAT': ('Server information', 'Status argument', 'Request server or file status.'),
    'HELP': ('Server information', 'Help argument', 'Request server help.'),
    'SITE': ('Server information', 'Site command', 'Send a server-specific command.'),
    'OPTS': ('Transfer settings', 'Options', 'Supply options for an FTP command.'),
    'NOOP': ('Session control', None, ''),
    'QUIT': ('Session control', None, 'Request logout and control connection closure.'),
    'ABOR': ('Session control', None, 'Ask the server to stop the current transfer.'),
}

BOOKMARK_COMMANDS = frozenset(('USER', 'PASS', 'AUTH', 'RETR', 'STOR', 'STOU', 'PASV', 'EPSV', 'PORT', 'EPRT', 'QUIT', 'ABOR'))
REPLY_CLASSES = {'1': 'Preliminary reply', '2': 'Completion reply', '3': 'Intermediate reply',
                 '4': 'Transient negative reply', '5': 'Permanent negative reply'}
REPLY_NOTES = {
    '125': 'The data connection is already open and the requested transfer is starting.',
    '150': 'The server is preparing the data connection for this request.',
    '220': 'The service reports that it is ready for a new session.',
    '221': 'The service reports that it is closing the control connection.',
    '225': 'The data connection has no transfer in progress.',
    '226': 'Read the preceding command and replies to distinguish transfer completion from abort acknowledgement.',
    '227': 'The server reports its passive data endpoint.',
    '229': 'The server reports the extended passive data port.',
    '230': 'The server reports that login succeeded.',
    '234': 'The server accepted AUTH. Subsequent negotiation determines whether protection is established.',
    '331': 'The server requests a password for the selected account.',
    '426': 'The server reports that the transfer was aborted.',
}
BOOKMARK_REPLIES = frozenset(REPLY_NOTES) - {'225'}
ENDPOINT_LABELS = {
    'ftp.active.cip': 'Active address', 'ftp.active.port': 'Active port',
    'ftp.eprt.af': 'Address family', 'ftp.eprt.ip': 'Active address',
    'ftp.eprt.ipv6': 'Active address', 'ftp.eprt.port': 'Active port',
    'ftp.passive.ip': 'Passive address', 'ftp.passive.port': 'Passive port',
    'ftp.epsv.port': 'Passive port', 'ftp.current-working-directory': 'Working directory',
}
COMMAND_FIELDS = ['ftp.request.arg', 'ftp.active.cip', 'ftp.active.port',
                  'ftp.eprt.af', 'ftp.eprt.ip', 'ftp.eprt.ipv6', 'ftp.eprt.port']
REPLY_FIELDS = ['ftp.response.arg', 'ftp.passive.ip', 'ftp.passive.port',
                'ftp.epsv.port', 'ftp.current-working-directory']


def present_ftp_match(match, projection, node_ids):
    field = match.opcode.get('name')
    value = match.opcode.get('show', '')
    if field == COMMAND:
        category, argument, note = COMMANDS.get(value, ('FTP command', None, ''))
        projection['bookmark'] = value in BOOKMARK_COMMANDS
    elif field == REPLY:
        prefix = value[:1]
        category, argument, note = REPLY_CLASSES.get(prefix, 'FTP reply'), None, REPLY_NOTES.get(value)
        projection['bookmark'] = value in BOOKMARK_REPLIES or prefix in ('4', '5')
    else:
        return
    projection['category'] = category
    if note:
        projection['remarks'].append({'text': note, 'fieldIds': [projection['fieldId']]})
    parameters = []
    for text, nodes in match.parameters:
        node, = nodes
        name = node.get('name')
        label = argument if name == 'ftp.request.arg' else ENDPOINT_LABELS.get(name)
        if name == 'ftp.response.arg':
            label = 'Reply text'
        if label:
            if raw := node.get('show'):
                parameters.append({'text': f'{label}: {raw[:4096]}', 'fieldIds': [node_ids[node]]})
        elif name.startswith('tcp.'):
            parameters.append({'text': text, 'fieldIds': [node_ids[node]]})
    projection['parameters'] = parameters

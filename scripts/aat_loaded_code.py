"""Observe actual Linux process mappings for an independently identified run.

This is not a retrospective reconstruction from ldd or a claim about heap state.
"""
import hashlib
import os
from pathlib import Path
import time


def executable_mappings(text):
    result = {}
    for line in text.splitlines():
        columns = line.split(maxsplit=5)
        if len(columns) != 6 or 'x' not in columns[1] or not columns[5].startswith('/'):
            continue
        path = columns[5]
        if path.endswith(' (deleted)'):
            raise ValueError('An executable mapping has been deleted: ' + path)
        # procfs escapes whitespace/backslashes in filenames using octal sequences.
        import re
        path = re.sub(r'\\([0-7]{3})', lambda m: chr(int(m[1], 8)), path)
        identity = {'device': columns[3], 'inode': int(columns[4])}
        if path in result and result[path] != identity:
            raise ValueError('Conflicting mapped file identities')
        result[path] = identity
    if not result:
        raise ValueError('No file-backed executable mapping was observed')
    return result


def _identity(proc):
    # comm can contain spaces and parentheses. Fields after its closing ')' start at state (3).
    fields = (proc / 'stat').read_text().rsplit(')', 1)[1].split()
    return {'pid': int(proc.name), 'start_time_ticks': int(fields[19]),
            'executable': str((proc / 'exe').resolve(strict=True))}


def snapshot_process(pid, expected_binary, cache=None, proc_root=Path('/proc')):
    proc = proc_root / str(pid)
    before = _identity(proc)
    expected = Path(expected_binary)
    if before['executable'] != str(expected.resolve(strict=True)):
        raise ValueError('Running executable differs from selected runtime')
    mapping_text = (proc / 'maps').read_text()
    mappings = executable_mappings(mapping_text)
    cache = {} if cache is None else cache
    files = []
    for name, identity in sorted(mappings.items()):
        path = Path(name)
        with path.open('rb') as stream:
            start = os.fstat(stream.fileno())
            actual_device = f'{os.major(start.st_dev):x}:{os.minor(start.st_dev):x}'
            normalize = lambda value: tuple(int(v, 16) for v in value.split(':'))
            if (start.st_ino != identity['inode']
                    or normalize(actual_device) != normalize(identity['device'])):
                raise ValueError('Mapped inode differs from file on disk: ' + name)
            signature = (start.st_dev, start.st_ino, start.st_size, start.st_mtime_ns, start.st_ctime_ns)
            if signature not in cache:
                cache[signature] = hashlib.file_digest(stream, 'sha256').hexdigest()
            finish = os.fstat(stream.fileno())
            if signature != (finish.st_dev, finish.st_ino, finish.st_size, finish.st_mtime_ns, finish.st_ctime_ns):
                raise ValueError('Loaded file changed while hashing: ' + name)
        files.append({'path': name, **identity, 'sha256': cache[signature], 'size': start.st_size})
    if before != _identity(proc) or mappings != executable_mappings((proc / 'maps').read_text()):
        raise ValueError('Process or executable mappings changed during observation')
    return {**before, 'files': files}


def snapshot_services(pids, binaries, expected_libraries=None):
    if set(pids) != set(binaries):
        raise ValueError('Runtime services and observed process set differ')
    cache = {}
    result = {'observed_at': time.time(),
              'boot_id': Path('/proc/sys/kernel/random/boot_id').read_text().strip(), 'services': {}}
    for service, binary in sorted(binaries.items()):
        item = snapshot_process(pids[service], binary['path'], cache)
        executable = next((f for f in item['files'] if f['path'] == item['executable']), None)
        if not executable or executable['sha256'] != binary['sha256']:
            raise ValueError('Mapped executable fingerprint differs from runtime receipt')
        if not any(Path(f['path']).name.startswith('libogssbi.so.') for f in item['files']):
            raise ValueError('Actual SBI library mapping is missing')
        if expected_libraries is not None:
            for file in item['files']:
                if Path(file['path']).name.startswith('libogs'):
                    if expected_libraries.get(file['path']) != file['sha256']:
                        raise ValueError('Loaded Open5GS library differs from diagnostic build receipt')
        result['services'][service] = item
    return result


def verify_unchanged(before, after):
    if before['boot_id'] != after['boot_id'] or before['services'] != after['services']:
        raise ValueError('Process identity or loaded executable/library content changed')
    return True

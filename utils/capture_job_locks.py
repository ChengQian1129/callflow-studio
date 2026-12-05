"""Local file locks for capture workers and owner-scoped job metadata."""
from contextlib import contextmanager
import errno
import os
import time


def try_lock(path):
    handle = path.open('a+b')
    try:
        if os.name == 'nt':
            import msvcrt
            handle.seek(0)
            msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
        else:
            import fcntl
            fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError as error:
        handle.close()
        if error.errno not in (errno.EACCES, errno.EAGAIN, errno.EDEADLK):
            raise
        return None
    return handle


@contextmanager
def job_lock(directory):
    deadline = time.monotonic() + 15
    handle = try_lock(directory / 'job.lock')
    while handle is None:
        if time.monotonic() >= deadline:
            raise TimeoutError('The capture job is busy.')
        time.sleep(.025)
        handle = try_lock(directory / 'job.lock')
    with handle:
        yield

import errno
import hashlib
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from utils import capture_import as capture


class CaptureStorageTest(unittest.TestCase):
    def test_output_failure_preserves_original_and_retries_auto_decode(self):
        for failure in ('candidate', 'projection', 'projection-and-state'):
            with self.subTest(failure=failure), tempfile.TemporaryDirectory() as root:
                self.check_retry(root, failure)

    def check_retry(self, root, failure):
        store = capture.CaptureImportStore(Path(root), 'tshark')
        identity = 'a' * 32
        directory = store.directory(1, identity)
        directory.mkdir(parents=True)
        raw = bytes.fromhex('d4c3b2a1020004000000000000000000ffff00000100000000')
        original = directory / 'original'
        original.write_bytes(raw)
        settings = {'decoder': 'TShark test', 'decoderProfile': 'auto', 'decoderPreferences': []}
        job = {**settings, 'id': identity, 'state': 'queued', 'attempt': 'b' * 32,
               'sha256': hashlib.sha256(raw).hexdigest(), 'size': len(raw), 'format': 'pcap'}
        capture._json_write(directory / 'job.json', job)
        write_json = capture._json_write
        fault = failure
        failed_writes = []

        def write_state(path, data, *args, **kwargs):
            if path.name == 'job.json' and data['state'] == 'failed':
                if fault == 'projection-and-state':
                    failed_writes.append(path)
                    raise OSError(errno.ENOSPC, 'terminal state could not be written')
                if any(directory.glob('decoded-*')):
                    raise OSError(errno.ENOSPC, 'out of space until partial decode is removed')
            return write_json(path, data, *args, **kwargs)

        def run_tshark(args, *, stdout, **kwargs):
            candidate = '-X' in args
            stdout.write(b'<pdml><packet><proto name="frame">'
                         b'<field name="frame.number" show="1"/>'
                         b'</proto></packet></pdml>')
            code = 16 if candidate and fault == 'candidate' else 0
            return SimpleNamespace(returncode=code, poll=lambda: code)

        def project(*args, **kwargs):
            if fault in ('projection', 'projection-and-state'):
                raise OSError(errno.ENOSPC, 'capture details could not be written')
            return {'messageCount': 1}

        def probe(*args, confirmed_frames=None, **kwargs):
            if confirmed_frames is not None:
                confirmed_frames.add(1)
            return {capture.RLS_PROFILE: [1, 1]}

        with store.workers, patch.object(capture, '_json_write', side_effect=write_state), \
                patch.object(capture.subprocess, 'Popen', side_effect=run_tshark), \
                patch.object(capture, 'decode_pdml', side_effect=project), \
                patch.object(capture, '_auto_decoder_probe', side_effect=probe), \
                patch.object(store, 'preflight', return_value={'profiles': [capture.RLS_PROFILE]}), \
                patch.object(store, '_decoder_settings', return_value=settings):
            store._run(1, identity, job['attempt'])
            failed = store.public_job(1, identity)
            self.assertEqual(failed['state'], 'failed')
            self.assertIn('Free up disk space', failed['error'])
            self.assertEqual(original.read_bytes(), raw)
            self.assertEqual(list(directory.glob('decoded-*')), [])
            self.assertFalse((directory / 'decode-storage-failure.json').exists())
            self.assertEqual(len(failed_writes), int(failure == 'projection-and-state'))

            fault = None
            store.retry(1, identity, 'auto')
            store.workers.shutdown()
            ready = store.public_job(1, identity)
            self.assertEqual(ready['state'], 'ready')
            self.assertEqual(ready['decoderProfile'], capture.RLS_PROFILE)
            self.assertEqual(ready['sha256'], failed['sha256'])
            self.assertTrue((store.result_directory(1, identity) / 'decoded.pdml.gz').is_file())

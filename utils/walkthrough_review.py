"""Attach a reviewed guide to the exact common Case projection it describes."""
import hashlib
import json
from pathlib import Path
import re

from flask import current_app, g


def _text(value):
    return isinstance(value, str) and bool(value.strip())


def _valid_target(target):
    if not isinstance(target, dict):
        return False
    kind = target.get('kind')
    if kind == 'note':
        return set(target) == {'kind', 'noteId'} and _text(target['noteId'])
    if kind not in ('message', 'field', 'group'):
        return False
    keys = {'kind', 'captureId', 'stepId'}
    if kind == 'field':
        keys.add('path')
        path = target.get('path')
        if not isinstance(path, list) or not path or not all(_text(part) for part in path):
            return False
    return set(target) == keys and _text(target['captureId']) and _text(target['stepId'])


def _valid_step(step):
    from utils.content_access import public_operation_text_is_safe
    if not isinstance(step, dict) or set(step) - {'id', 'title', 'text', 'focus', 'related'}:
        return False
    related = step.get('related', [])
    return (_text(step.get('id')) and _text(step.get('title')) and public_operation_text_is_safe(step['title'])
            and public_operation_text_is_safe(step.get('text', '')) and _valid_target(step.get('focus'))
            and isinstance(related, list) and all(_valid_target(ref) for ref in related))


def _valid_guide(guide):
    from utils.content_access import public_operation_text_is_safe
    if not isinstance(guide, dict) or set(guide) - {'version', 'id', 'title', 'recordingId', 'steps'}:
        return False
    if (type(guide.get('version')) is not int or guide['version'] != 1
            or not _text(guide.get('id')) or not _text(guide.get('title'))
            or not public_operation_text_is_safe(guide['title'])
            or ('recordingId' in guide and not _text(guide['recordingId']))):
        return False
    steps = guide.get('steps')
    return (isinstance(steps, list) and bool(steps) and all(_valid_step(step) for step in steps)
            and len({step['id'] for step in steps}) == len(steps))


def install_walkthrough_reviews(app, path, expected_sha, *, loopback=False):
    from utils.content_access import public_value_text_is_safe
    raw = Path(path).read_bytes()
    if hashlib.sha256(raw).hexdigest() != expected_sha:
        raise ValueError('Walkthrough review checksum differs from its approved digest')
    value = json.loads(raw)
    rows = value.get('cases') if isinstance(value, dict) and value.get('schemaVersion') == 1 else None
    if not isinstance(rows, list) or not public_value_text_is_safe(rows):
        raise ValueError('Invalid walkthrough review')
    approved = {}
    for row in rows:
        if (not isinstance(row, dict) or set(row) != {'caseId', 'caseSha256', 'guides'}
                or not _text(row['caseId']) or row['caseId'] in approved
                or not isinstance(row['caseSha256'], str) or not re.fullmatch('[0-9a-f]{64}', row['caseSha256'])
                or not isinstance(row['guides'], list) or not all(_valid_guide(guide) for guide in row['guides'])
                or len({guide['id'] for guide in row['guides']}) != len(row['guides'])):
            raise ValueError('Invalid walkthrough review entry')
        approved[row['caseId']] = row
    app.extensions['walkthrough_reviews'] = (approved, loopback)


def with_walkthrough_reviews(item):
    from utils.content_access import _shared_digest
    from utils.visio_source_cases import is_loopback_review_request
    if not item or 'kind' in item:
        return item
    approved, loopback = current_app.extensions.get('walkthrough_reviews', ({}, False))
    row = approved.get(item['id'])
    if not row or (loopback and not is_loopback_review_request()) or _shared_digest(item) != row['caseSha256']:
        return item
    if loopback:
        g.protected_content = True
    return {**item, 'walkthroughs': {'revision': _shared_digest(row), 'guides': row['guides']}}

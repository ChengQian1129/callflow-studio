"""Reviewed, append-only Case versions; never serves an internal candidate.

One snapshot binds common content, source aliases and protected operations.
The base release remains the canonical identity and global revocation switch.
"""
from datetime import datetime
import hashlib
import json
import re
from pathlib import Path

from database import db, PublicCaseRelease, PublicCaseRevision, PublicCaseOperationDetail, ProtectedCaseAlias


def digest(value):
    return hashlib.sha256(json.dumps(value, ensure_ascii=False, sort_keys=True,
                                    separators=(',', ':')).encode('utf-8')).hexdigest()


def latest_revision(public_id):
    return PublicCaseRevision.query.filter_by(public_case_id=public_id).order_by(
        PublicCaseRevision.id.desc()).first()


def validate_capture_sources(captures, content, aliases):
    if not isinstance(captures, list):
        raise ValueError('capture_sources must be an array')
    if not captures:
        return
    identities = {(a['source_object_id'], a['source_member_sha256']) for a in aliases}
    observed = {}
    for step in content['steps']:
        capture = step.get('capture')
        if isinstance(capture, dict):
            observed.setdefault(capture['captureId'], []).append(capture)
    seen = set()
    for source in captures:
        common = {'public_capture_id', 'capture_id', 'pcap_sha256', 'report_ref', 'report_sha256', 'frames'}
        if not isinstance(source, dict):
            raise ValueError('Invalid capture source binding')
        if set(source) == common | {'source_object_id', 'source_member_sha256'}:
            if (source['source_object_id'], source['source_member_sha256']) not in identities:
                raise ValueError('Capture source must match the exact retained fields, frames and source identity')
            independent = False
        elif set(source) == common | {'review_kind'} and source['review_kind'] == 'ims_sip_error_origin':
            independent = True
        else:
            raise ValueError('Invalid capture source binding')
        public_id = source['public_capture_id']
        ref = source['report_ref']
        if (not isinstance(public_id, str) or public_id in seen or public_id not in observed
                or not isinstance(source['capture_id'], str)
                or not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_-]{1,159}', source['capture_id'])
                or not all(isinstance(source[key], str) and re.fullmatch(r'[a-f0-9]{64}', source[key])
                           for key in ('pcap_sha256', 'report_sha256'))
                or not isinstance(ref, str) or Path(ref).is_absolute() or '..' in Path(ref).parts
                or not isinstance(source['frames'], list) or not source['frames']
                or any(type(f) is not int or f <= 0 for f in source['frames'])
                or len(set(source['frames'])) != len(source['frames'])
                or set(source['frames']) != {frame for capture in observed[public_id] for frame in capture['frames']}):
            raise ValueError('Capture source must match the exact retained fields, frames and source identity')
        if independent and (any(capture['pcapSha256'] != source['pcap_sha256'] for capture in observed[public_id])
                            or sum('sipDiagnostic' in capture for capture in observed[public_id]) != 1):
            raise ValueError('Independent SIP capture must bind its original digest and reviewed error occurrence')
        seen.add(public_id)
    if seen != set(observed):
        raise ValueError('Capture sources must cover every retained capture')


def _date(value):
    return value.isoformat() if isinstance(value, datetime) else value


def base_snapshot(release):
    """Pin the legacy release and its actual overlays, including revocations."""
    aliases = ProtectedCaseAlias.query.filter_by(public_case_id=release.public_id).order_by(
        ProtectedCaseAlias.id).all()
    operations = PublicCaseOperationDetail.query.filter_by(public_case_id=release.public_id).order_by(
        PublicCaseOperationDetail.public_action_id).all()
    fields = ('public_id', 'title', 'content', 'content_sha256', 'provenance_reference',
              'release_basis', 'approved_by', 'approved_at', 'revoked_at')
    return {'release': {key: _date(getattr(release, key)) for key in fields},
            'aliases': [{key: _date(getattr(row, key)) for key in
                         ('source_name', 'source_object_id', 'source_member_sha256', 'package_scope', 'revoked_at')}
                        for row in aliases],
            'operations': [{key: _date(getattr(row, key)) for key in
                            ('public_action_id', 'source_object_id', 'source_step_number',
                             'source_member_sha256', 'package_scope', 'content', 'content_sha256', 'revoked_at')}
                           for row in operations]}


def current_token(public_id):
    release = db.session.get(PublicCaseRelease, public_id)
    if release is None or release.revoked_at:
        raise ValueError('An active canonical release is required')
    revision = latest_revision(public_id)
    return revision.snapshot_sha256 if revision else digest(base_snapshot(release))


def read_revision(revision):
    """Verify the entire selected snapshot, including protected source bindings."""
    from scripts.manage_shared_case import validate_artifact
    from utils.content_access import package_scope
    if revision is None or revision.revoked_at:
        return None
    try:
        snapshot = json.loads(revision.snapshot)
        if (not isinstance(snapshot, dict) or set(snapshot) != {'artifact', 'package_scope', 'parent_sha256'}
                or digest(snapshot) != revision.snapshot_sha256
                or snapshot['package_scope'] != package_scope()
                or snapshot['parent_sha256'] != revision.parent_sha256
                or not re.fullmatch(r'[a-f0-9]{64}', revision.parent_sha256)):
            return None
        value = validate_artifact(snapshot['artifact'])
        return value if value['public_id'] == revision.public_case_id else None
    except (ValueError, TypeError, KeyError, AttributeError):
        return None


def _source_identities(value):
    return {(row['source_object_id'], row['source_member_sha256'])
            for row in value['aliases'] + value['details']}


def append_revision(value, expected_current):
    """Stage one reviewed version in the caller's serialized transaction.

    Callers must begin a SQLite IMMEDIATE transaction before reading tokens;
    row locks serialize supported server databases. Commit is the activation.
    """
    from utils.content_access import package_scope
    release = PublicCaseRelease.query.filter_by(public_id=value['public_id']).with_for_update().first()
    if release is None or release.revoked_at:
        raise ValueError('An active canonical release is required')
    if not re.fullmatch(r'[a-f0-9]{64}', str(expected_current)) or current_token(release.public_id) != expected_current:
        raise ValueError('Current Case version changed; review the selected version before retrying')
    previous = latest_revision(release.public_id)
    if previous:
        existing = read_revision(previous)
        if existing is None:
            raise ValueError('The selected revision is invalid or revoked')
    else:
        existing = {'aliases': [{'source_name': r.source_name, 'source_object_id': r.source_object_id, 'source_member_sha256': r.source_member_sha256}
                               for r in ProtectedCaseAlias.query.filter_by(public_case_id=release.public_id).all()],
                    'details': [{'source_object_id': r.source_object_id, 'source_member_sha256': r.source_member_sha256}
                               for r in PublicCaseOperationDetail.query.filter_by(public_case_id=release.public_id).all()]}
    if _source_identities(value) != _source_identities(existing):
        raise ValueError('A revision must preserve the canonical source identities and member hashes')
    alias_keys = lambda aliases: {(r['source_name'], r['source_object_id'], r['source_member_sha256']) for r in aliases}
    if alias_keys(value['aliases']) != alias_keys(existing['aliases']):
        raise ValueError('A revision must preserve exact source-name aliases')
    artifact = {'public_id': value['public_id'], 'title': value['title'], 'content': value['content'],
                'approved_by': value['approved_by'], 'approved_at': value['approved_at'].isoformat() + 'Z',
                'provenance_reference': value['provenance_reference'], 'release_basis': value['release_basis'],
                'source_aliases': value['aliases'], 'operation_details': value['details']}
    if value.get('captures'):
        artifact['capture_sources'] = value['captures']
    snapshot = {'artifact': artifact, 'package_scope': package_scope(), 'parent_sha256': expected_current}
    row = PublicCaseRevision(public_case_id=release.public_id, parent_sha256=expected_current,
                             snapshot=json.dumps(snapshot, ensure_ascii=False), snapshot_sha256=digest(snapshot))
    if read_revision(row) is None:
        raise ValueError('The reviewed revision failed snapshot validation')
    db.session.add(row)
    db.session.flush()
    return row


def project_revision(release, revision, *, summary=False):
    from utils.content_access import _with_operation_detail_refs
    if release.revoked_at:
        return None
    value = read_revision(revision)
    if value is None:
        return None
    item = {'id': release.public_id, 'title': value['title']}
    if summary:
        return item
    item['content'] = value['content']
    original_ids = {source['public_capture_id'] for source in value['captures']
                    if source.get('review_kind') == 'ims_sip_error_origin'}
    for step in item['content']['steps']:
        capture = step.get('capture') or {}
        if capture.get('captureId') in original_ids:
            capture['sourcePcapScope'] = 'original'
    return _with_operation_detail_refs(item, {row['public_action_id'] for row in value['details']})


def released_aliases(release):
    from utils.content_access import package_scope
    revision = latest_revision(release.public_id)
    if revision:
        value = read_revision(revision)
        return value['aliases'] if value is not None and not release.revoked_at else []
    return [{'source_name': row.source_name, 'source_object_id': row.source_object_id,
             'source_member_sha256': row.source_member_sha256}
            for row in ProtectedCaseAlias.query.filter_by(public_case_id=release.public_id,
                        package_scope=package_scope(), revoked_at=None).all()]


def revision_operation(release, revision, action_id):
    if release.revoked_at:
        return None
    value = read_revision(revision)
    if value is None:
        return None
    detail = next((row for row in value['details'] if row['public_action_id'] == action_id), None)
    if detail is None:
        return None
    return {'id': action_id, 'source_step': detail['source_step_number'],
            'source_object_id': detail['source_object_id'], 'source_member_sha256': detail['source_member_sha256'],
            'detail': detail['detail']}


def revision_pcap(release, revision, capture_id, *, frame_map=False):
    if release.revoked_at:
        return None
    value = read_revision(revision)
    if value is None:
        return None
    source = next((s for s in value['captures'] if s['public_capture_id'] == capture_id), None)
    if source is None:
        return None
    return bound_capture_pcap(source, value['content'], frame_map=frame_map)


def bound_capture_pcap(source, content, *, frame_map=False):
    from utils.content_access import ROOT
    from utils.pcap_records import select_pcap_frames, selected_pcap_frame_map

    independent = source.get('review_kind') == 'ims_sip_error_origin'
    try:
        storage = (ROOT / 'lab-data' / ('shared-case-originals' if independent else 'captures')).resolve()
        path = (storage / source['capture_id'] / 'signaling.pcap').resolve()
        report_path = (ROOT / source['report_ref']).resolve()
        if not path.is_relative_to(storage) or not report_path.is_relative_to(ROOT.resolve()):
            return None
        report_raw = report_path.read_bytes()
        if hashlib.sha256(report_raw).hexdigest() != source['report_sha256']:
            return None
        report = json.loads(report_raw)
        if independent:
            captures = (step.get('capture') or {} for step in content['steps'])
            [error] = [capture['sipDiagnostic'] for capture in captures
                       if capture.get('captureId') == source['public_capture_id'] and 'sipDiagnostic' in capture]
            if (report.get('run') != source['capture_id']
                    or report.get('inputs', {}).get('cscf-sip.pcap') != source['pcap_sha256']
                    or report.get('originFrame') != error['frame']
                    or any(report.get(key) != error[key] for key in ('code', 'function', 'side'))):
                return None
        elif (any(report.get(key) != source[key] for key in
                ('source_object_id', 'source_member_sha256', 'pcap_sha256'))
                or report.get('run_id') != source['capture_id']
                or report.get('audit', {}).get('passed') is not True):
            return None
        raw = path.read_bytes()
        if hashlib.sha256(raw).hexdigest() != source['pcap_sha256']:
            return None
        if independent:
            return raw if not frame_map and select_pcap_frames(raw, set(source['frames'])) == raw else None
        selector = selected_pcap_frame_map if frame_map else select_pcap_frames
        return selector(raw, set(source['frames']))
    except (OSError, ValueError, TypeError, KeyError, AttributeError):
        return None

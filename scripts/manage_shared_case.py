"""Publish or revoke an immutable shared Case and its protected operation layer.

The input file is an operator-controlled artifact. Never place it under public/,
src/, dist/, or another browser-served directory. Publishing requires explicit
review metadata; this command does not create user grants or infer approval.
"""
import argparse
from datetime import datetime, timezone
import hashlib
import json
from pathlib import Path
import re
import sys

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from flask import Flask
from database import db, PublicCaseRelease, PublicCaseOperationDetail, ProtectedCaseAlias
from utils.content_access import (package_scope, now, valid_public_content, reviewed_public_projection,
                                  public_text_is_safe, public_value_text_is_safe)


def canonical_digest(value):
    return hashlib.sha256(json.dumps(value, ensure_ascii=False, sort_keys=True,
                                     separators=(',', ':')).encode('utf-8')).hexdigest()


def iso_time(value, label):
    if not isinstance(value, str):
        raise ValueError(label + ' must be an ISO-8601 timestamp with timezone')
    parsed = datetime.fromisoformat(value.replace('Z', '+00:00'))
    if parsed.tzinfo is None:
        raise ValueError(label + ' must include timezone')
    return parsed.astimezone(timezone.utc).replace(tzinfo=None)


def require_text(value, label, limit=5000):
    if not isinstance(value, str) or not value.strip() or len(value) > limit:
        raise ValueError(label + ' is missing or invalid')
    return value.strip()


def public_text_values(value):
    """Yield only text that could be delivered by the public projection."""
    if isinstance(value, str):
        yield value
    elif isinstance(value, list):
        for item in value:
            yield from public_text_values(item)
    elif isinstance(value, dict):
        for item in value.values():
            yield from public_text_values(item)


def reject_protected_identity_in_public_content(content, protected_values):
    identities = [value.casefold() for value in protected_values
                  if isinstance(value, str) and value.strip()]
    if not identities:
        return
    for text in public_text_values(content):
        folded = text.casefold()
        if any(identity in folded for identity in identities):
            raise ValueError('Public Case content contains protected source identity')


def publish(path):
    try:
        artifact = json.loads(Path(path).read_text(encoding='utf-8'))
    except (OSError, ValueError) as error:
        raise ValueError('Cannot read publication artifact') from error
    value = validate_artifact(artifact)
    from utils.shared_case_revisions import bound_capture_pcap
    for source in value['captures']:
        if source.get('review_kind') and bound_capture_pcap(source, value['content']) is None:
            raise ValueError('Independent SIP capture or same-run review failed verification')
    return value


def validate_artifact(artifact):
    allowed = {'public_id', 'title', 'content', 'approved_by', 'approved_at',
               'provenance_reference', 'release_basis', 'source_aliases', 'operation_details', 'capture_sources'}
    if not isinstance(artifact, dict) or set(artifact) - allowed:
        raise ValueError('Publication artifact has unsupported top-level fields')
    public_id = require_text(artifact.get('public_id'), 'public_id', 80)
    if not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_-]{0,79}', public_id):
        raise ValueError('public_id must be a public identifier, not a source object ID')
    title = require_text(artifact.get('title'), 'title', 255)
    if not public_text_is_safe(title):
        raise ValueError('Public Case title contains protected operation text')
    content = artifact.get('content')
    if not valid_public_content(content):
        raise ValueError('Public Case content does not match the shared reader schema')
    if not public_value_text_is_safe({'title': title, 'content': content}):
        raise ValueError('Public Case contains protected operation text')
    approved_by = require_text(artifact.get('approved_by'), 'approved_by', 160)
    approved_at = iso_time(artifact.get('approved_at'), 'approved_at')
    if approved_at > now():
        raise ValueError('approved_at cannot be in the future')
    provenance = require_text(artifact.get('provenance_reference'), 'provenance_reference')
    release_basis = require_text(artifact.get('release_basis'), 'release_basis')
    details = artifact.get('operation_details', [])
    aliases = artifact.get('source_aliases', [])
    if not isinstance(details, list) or not isinstance(aliases, list):
        raise ValueError('operation_details and source_aliases must be arrays')
    public_action_ids = {entry['id'] for entry in content.get('operations', [])}
    seen_details = set()
    active_scope = package_scope()
    for row in details:
        if not isinstance(row, dict) or set(row) != {'public_action_id', 'source_object_id',
                'source_step_number', 'source_member_sha256', 'detail'}:
            raise ValueError('Invalid protected operation detail record')
        action_id = require_text(row['public_action_id'], 'public_action_id', 80)
        source_id = require_text(row['source_object_id'], 'source_object_id', 160)
        source_digest = row['source_member_sha256']
        if (action_id not in public_action_ids or action_id in seen_details
                or not re.fullmatch(r'TestCase\.[A-Za-z0-9-]{1,120}', source_id)
                or type(row['source_step_number']) is not int or row['source_step_number'] < 1
                or not isinstance(source_digest, str) or not re.fullmatch(r'[a-f0-9]{64}', source_digest)
                or not isinstance(row['detail'], dict)):
            raise ValueError('Protected operation detail does not bind to a shared action and source digest')
        seen_details.add(action_id)
    seen_aliases = set()
    for row in aliases:
        if not isinstance(row, dict) or set(row) != {'source_name', 'source_object_id', 'source_member_sha256'}:
            raise ValueError('Invalid protected source-name alias')
        # This value stays in ProtectedCaseAlias and is used only for lookup;
        # API responses return the canonical public card, never the alias.
        source_name = require_text(row['source_name'], 'source_name', 1000)
        source_id = require_text(row['source_object_id'], 'source_object_id', 160)
        source_digest = row['source_member_sha256']
        if (source_name.casefold() in seen_aliases
                or not re.fullmatch(r'TestCase\.[A-Za-z0-9-]{1,120}', source_id)
                or not isinstance(source_digest, str) or not re.fullmatch(r'[a-f0-9]{64}', source_digest)):
            raise ValueError('Invalid source alias identity')
        seen_aliases.add(source_name.casefold())
    reject_protected_identity_in_public_content(
        {'title': title, 'content': content},
        [row['source_object_id'] for row in details]
        + [row['source_object_id'] for row in aliases]
        + [row['source_name'] for row in aliases],
    )
    from utils.shared_case_revisions import validate_capture_sources
    captures = artifact.get('capture_sources', [])
    validate_capture_sources(captures, content, aliases)
    return {'public_id': public_id, 'title': title, 'content': content,
            'approved_by': approved_by, 'approved_at': approved_at,
            'provenance_reference': provenance, 'release_basis': release_basis,
            'details': details, 'aliases': aliases, 'captures': captures, 'scope': active_scope}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--database-url', required=True)
    commands = parser.add_subparsers(dest='action', required=True)
    add = commands.add_parser('publish')
    add.add_argument('--artifact', required=True)
    revise = commands.add_parser('revise', help='Append a reviewed version without replacing history or identity')
    revise.add_argument('--artifact', required=True)
    revise.add_argument('--expected-current-sha256', required=True)
    inspect_release = commands.add_parser('current', help='Print the current version token without changing content')
    inspect_release.add_argument('--public-id', required=True)
    revoke = commands.add_parser('revoke')
    revoke.add_argument('--public-id', required=True)
    revoke.add_argument('--revoked-by', required=True)
    args = parser.parse_args()
    app = Flask(__name__)
    app.config['SQLALCHEMY_DATABASE_URI'] = args.database_url
    db.init_app(app)
    with app.app_context():
        db.create_all()
        if args.action in ('current', 'revise'):
            from utils.shared_case_revisions import current_token, append_revision
            if args.action == 'current':
                print(current_token(args.public_id))
                return
            # Serialize local SQLite writers before reading the version token.
            # Other engines lock the canonical base row in append_revision.
            if db.engine.dialect.name == 'sqlite':
                db.session.execute(db.text('BEGIN IMMEDIATE'))
            revision = append_revision(publish(args.artifact), args.expected_current_sha256)
            db.session.commit()
            print('Revised ' + revision.public_case_id + ' at ' + revision.snapshot_sha256)
            return
        if args.action == 'publish':
            value = publish(args.artifact)
            if db.session.get(PublicCaseRelease, value['public_id']):
                parser.error('public_id already exists; published records are immutable')
            release = PublicCaseRelease(public_id=value['public_id'], title=value['title'],
                content=json.dumps(value['content'], ensure_ascii=False, separators=(',', ':')),
                content_sha256=canonical_digest({'title': value['title'], 'content': value['content']}),
                provenance_reference=value['provenance_reference'], release_basis=value['release_basis'],
                approved_by=value['approved_by'], approved_at=value['approved_at'])
            db.session.add(release)
            for row in value['details']:
                db.session.add(PublicCaseOperationDetail(public_action_id=row['public_action_id'],
                    public_case_id=value['public_id'], package_scope=value['scope'],
                    source_object_id=row['source_object_id'], source_step_number=row['source_step_number'],
                    source_member_sha256=row['source_member_sha256'],
                    content=json.dumps(row['detail'], ensure_ascii=False, separators=(',', ':')),
                    content_sha256=canonical_digest(row['detail'])))
            for row in value['aliases']:
                db.session.add(ProtectedCaseAlias(public_case_id=value['public_id'],
                    package_scope=value['scope'], source_object_id=row['source_object_id'],
                    source_name=row['source_name'], source_member_sha256=row['source_member_sha256']))
            if value['captures']:
                # Captured releases need the same sealed packet-source binding
                # as subsequent revisions; keep the initial base untouched.
                from utils.shared_case_revisions import append_revision, current_token
                db.session.flush()
                append_revision(value, current_token(value['public_id']))
            db.session.commit()
            if reviewed_public_projection(release) is None:
                raise ValueError('Published artifact failed its reader digest check')
            print('Published ' + value['public_id'] + ' with '
                  + str(len(value['details'])) + ' protected operation detail(s)')
            return
        row = db.session.get(PublicCaseRelease, args.public_id)
        if not row or row.revoked_at or not args.revoked_by.strip():
            parser.error('active public Case and revoking authority are required')
        row.revoked_at = now()
        for detail in PublicCaseOperationDetail.query.filter_by(public_case_id=row.public_id, revoked_at=None):
            detail.revoked_at = now()
        for alias in ProtectedCaseAlias.query.filter_by(public_case_id=row.public_id, revoked_at=None):
            alias.revoked_at = now()
        db.session.commit()
        print('Revoked ' + row.public_id + ' by ' + args.revoked_by.strip())


if __name__ == '__main__':
    main()

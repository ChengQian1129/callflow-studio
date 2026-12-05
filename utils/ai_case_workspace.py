"""Persistent, read-only case evidence workspace for signaling agents."""
from __future__ import annotations

from collections import Counter
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
from typing import Any, Callable

from utils.ai_pcap import copy_verified_pcap, inspect_verified_pcap


_CAPTURE_ID = re.compile(r'[A-Za-z0-9_-]{1,160}\Z')
_SHA256 = re.compile(r'[a-fA-F0-9]{64}\Z')
_MAX_TOOL_PAGE = 100
_MAX_TOOL_LINES = 40
_MAX_SEARCH_RESULTS = 20
_MAX_SNAPSHOT_BYTES = 16_000_000
_MAX_TEXT_SPEC_BYTES = 2_000_000
_MAX_BINARY_SPEC_BYTES = 64_000_000
_TEXT_SPEC_SUFFIXES = frozenset({'.json', '.md', '.txt', '.yaml', '.yml'})
_BINARY_SPEC_SUFFIXES = frozenset({
    '.7z', '.bz2', '.gz', '.pdf', '.rar', '.tar', '.tar.bz2', '.tar.gz',
    '.tar.xz', '.tar.zst', '.tgz', '.xz', '.zip', '.zst',
})
_SUPPORTED_SPEC_SUFFIXES = _TEXT_SPEC_SUFFIXES | _BINARY_SPEC_SUFFIXES


def _source_suffix(source: str) -> str:
    folded = source.casefold()
    return next((suffix for suffix in sorted(_SUPPORTED_SPEC_SUFFIXES, key=len, reverse=True)
                 if folded.endswith(suffix)), Path(source).suffix.lower())


def case_snapshot_access_allowed(user_id: Any, owner_id: Any, is_public: Any) -> bool:
    return str(user_id) == str(owner_id) or is_public is True


def case_workspace_storage_root(root: Path, user_id: Any, case_id: Any) -> Path:
    """Return a stable, opaque, per-user/per-case storage path."""
    owner = str(user_id or '').strip()
    case = str(case_id or '').strip()
    if not owner or len(owner) > 256 or not case or len(case) > 256:
        raise ValueError('invalid_workspace_identity')
    owner_key = hashlib.sha256(owner.encode('utf-8')).hexdigest()[:24]
    case_key = hashlib.sha256(case.encode('utf-8')).hexdigest()[:24]
    return Path(root).expanduser().resolve() / owner_key / case_key


def codex_conversation_storage_root(root: Path, user_id: Any, conversation_id: Any) -> Path:
    """Private server-side Codex state root, independent of readable case files."""
    owner = str(user_id or '').strip()
    conversation = str(conversation_id or '').strip()
    if not owner or len(owner) > 256 or not conversation or len(conversation) > 256:
        raise ValueError('invalid_workspace_identity')
    owner_key = hashlib.sha256(owner.encode('utf-8')).hexdigest()[:24]
    conversation_key = hashlib.sha256(conversation.encode('utf-8')).hexdigest()[:32]
    return Path(root).expanduser().resolve() / owner_key / 'conversations' / conversation_key


def codex_session_directory(root: Path, user_id: Any, conversation_id: Any,
                             case_id: Any, revision: Any) -> Path:
    conversation_root = codex_conversation_storage_root(root, user_id, conversation_id)
    case_revision = json.dumps([str(case_id), str(revision)], ensure_ascii=True, separators=(',', ':'))
    scope_key = hashlib.sha256(case_revision.encode('utf-8')).hexdigest()[:32]
    return conversation_root / scope_key


def _mkdir_private(path: Path) -> None:
    path.mkdir(parents=True, exist_ok=True, mode=0o700)
    if os.name != 'nt':
        path.chmod(0o700)


def _atomic_write(path: Path, content: bytes) -> None:
    _mkdir_private(path.parent)
    temporary = path.with_name(f'.tmp-{secrets.token_hex(12)}')
    try:
        descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(descriptor, 'wb') as stream:
            stream.write(content)
        os.replace(temporary, path)
    finally:
        try:
            temporary.unlink()
        except FileNotFoundError:
            pass


def _atomic_create(path: Path, content: bytes) -> bool:
    """Create an immutable file without replacing a concurrently-created value."""
    _mkdir_private(path.parent)
    temporary = path.with_name(f'.tmp-{secrets.token_hex(12)}')
    try:
        descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(descriptor, 'wb') as stream:
            stream.write(content)
        try:
            os.link(temporary, path)
            return True
        except FileExistsError:
            return False
    finally:
        try:
            temporary.unlink()
        except FileNotFoundError:
            pass


def _write_json(path: Path, value: Any) -> None:
    _atomic_write(path, json.dumps(value, ensure_ascii=False, separators=(',', ':')).encode('utf-8'))


def truth_definition_provenance(truth: dict | None) -> dict:
    """Describe evidence origin without treating a library link as certification.

    Computed on read, including for existing immutable snapshots. A generation
    receipt proves generation, not independent verification against a standard.
    """
    if not truth:
        return {'kind': 'unavailable', 'note': 'No linked library definition is available.'}
    generation = truth.get('demo_generation')
    generation = generation if isinstance(generation, dict) else {}
    generated = truth.get('source') == 'ai' or bool(generation)
    observed_structure = generation.get('tree_source') == 'observed_pcap_fields'
    kind = ('ai_explanation_of_observed_structure' if observed_structure else
            'ai_generated_definition' if generated else 'library_definition')
    note = 'Library definition; not an observed captured value. A library link alone does not establish normative verification.'
    if generated or observed_structure:
        note += ' Descriptions are AI-generated; validate normative claims against specification source text.'
    if observed_structure:
        note += ' The IE tree is derived from observed PCAP fields; it is not a complete normative message schema.'
    issues = []
    reference = truth.get('primary_ref')
    reference = reference if isinstance(reference, dict) else {}
    release = re.fullmatch(r'Rel-(\d+)', str(truth.get('release') or ''), re.IGNORECASE)
    version = re.fullmatch(r'(\d+)\.\d+\.\d+', str(reference.get('version') or ''))
    if release and version and int(release[1]) >= 15 and release[1] != version[1]:
        issues.append({'kind': 'release_version_mismatch', 'release': truth['release'],
                       'reference_version': reference['version']})
        note += ' Declared release and reference version disagree; do not silently select either as authoritative.'
    return {'kind': kind, 'source': truth.get('source'),
            'structure_source': generation.get('tree_source'),
            'normative_verification': 'not_established_by_library_link',
            'metadata_issues': issues, 'note': note}


class CaseWorkspace:
    def __init__(self, directory: Path, payload: dict, *, captures: Path,
                 truth_lookup: Callable[[str], dict | None] = lambda _id: None,
                 specifications: Path | None = None, revision_directory: bool = False):
        steps = payload.get('steps')
        if not isinstance(steps, list) or len(steps) > 20000:
            raise ValueError('invalid_case_workspace')
        encoded = json.dumps(payload, ensure_ascii=False, sort_keys=True)
        if len(encoded.encode('utf-8')) > 16_000_000:
            raise ValueError('case_workspace_too_large')
        description = payload.get('description')
        if description is None:
            description = ''
        if not isinstance(description, str) or len(description) > 20_000:
            raise ValueError('invalid_case_description')
        title = payload.get('title')
        if not isinstance(title, str):
            title = ''
        case_id = payload.get('caseId')
        if not isinstance(case_id, (str, int)) or isinstance(case_id, bool):
            case_id = None
        self.revision = hashlib.sha256(encoded.encode()).hexdigest()
        self.payload = payload
        self.case_info = {'case_id': case_id, 'title': title[:500],
                          'description': description, 'revision': self.revision}
        case_root = Path(directory).resolve()
        if revision_directory:
            self.directory = case_root / 'revisions' / self.revision[:24]
        else:
            self.directory = case_root
        self.captures, self.truth_lookup = captures.resolve(), truth_lookup
        self.steps = [s for s in steps if isinstance(s, dict) and s.get('type') == 'message']
        ids = [s.get('id') for s in self.steps]
        if any(not isinstance(i, str) or not i for i in ids) or len(set(ids)) != len(ids):
            raise ValueError('invalid_message_identity')
        self.by_id = dict(zip(ids, self.steps))
        self.ordinals = {identifier: n for n, identifier in enumerate(ids, 1)}
        self.details: dict[str, dict] = {}
        self.truths: dict[str, dict | None] = {}
        self.truth_hashes: dict[str, str] = {}
        self.specifications = specifications.resolve() if specifications else None
        self.spec_sources: dict[str, set[str]] = {}
        self.spec_texts: dict[str, dict] = {}
        self.capture_bindings = self._collect_capture_bindings()
        for step in self.steps:
            for ref in (step.get('primary_ref'), (step.get('truthContext') or {}).get('primary_ref')):
                if (isinstance(ref, dict) and isinstance(ref.get('source_file'), str)
                        and isinstance(ref.get('source_sha256'), str)
                        and _SHA256.fullmatch(ref['source_sha256'])):
                    self.spec_sources.setdefault(ref['source_file'], set()).add(ref['source_sha256'].lower())
        if revision_directory:
            _mkdir_private(case_root.parent)
            _mkdir_private(case_root)
            _mkdir_private(case_root / 'revisions')
        _mkdir_private(self.directory)
        self.manifest = {
            'revision': self.revision, 'case_id': case_id, 'title': self.case_info['title'],
            'message_count': len(self.steps), 'protocols': dict(Counter(s.get('protocol', '') for s in self.steps)),
            'source': 'active_GUI_case_snapshot',
            'coverage': 'Full message index; decoded fields and linked Truth are loaded on demand and snapshotted.',
            'ordering': 'Step N is the 1-based message position in the AI List / Swimlane, not a packet frame.',
            'spec_sources': sorted(self.spec_sources),
            'spec_coverage': 'Only files explicitly bound by source_file and SHA-256 in this case; not the whole standards corpus.',
            'capture_count': len(self.capture_bindings),
            'truth_coverage': 'Linked definitions may be AI-generated. Inspect source and demo_generation in Truth snapshots; observed_pcap_fields describes captured structure, not normative completeness. A generation receipt is not specification verification.',
            'workspace': 'Persistent, isolated by authenticated user and case; case evidence is read-only.',
        }
        _write_json(self.directory / 'manifest.json', self.manifest)
        _write_json(self.directory / 'case-info.json', self.case_info)
        _atomic_write(self.directory / 'flow.json', encoded.encode('utf-8'))
        self._write_capture_index()

    def summary(self, step: dict) -> dict:
        capture = step.get('capture') or {}
        return {'step': self.ordinals[step['id']], 'id': step['id'],
                **{key: step.get(key) for key in ('messageName', 'protocol', 'source', 'target')},
                'frames': capture.get('frames'), 'capture_id': capture.get('captureId'),
                'pcap_sha256': capture.get('pcapSha256')}

    def resolve(self, value: Any) -> dict:
        # Never treat a definition ID as an occurrence or silently choose among matches.
        if isinstance(value, str) and value in self.by_id:
            return self.by_id[value]
        if isinstance(value, int) and not isinstance(value, bool) and 1 <= value <= len(self.steps):
            return self.steps[value - 1]
        raise ValueError('message_not_found: use an exact occurrence id or a 1-based Step number')

    def detail(self, step: dict) -> dict:
        if step['id'] in self.details:
            return self.details[step['id']]
        capture = step.get('capture') or {}
        result = {'message': self.summary(step), 'fields': capture.get('fields') or [],
                  'field_status': 'available' if capture.get('fields') else 'not_available'}
        url = capture.get('detailUrl') or ''
        match = re.fullmatch(r'/api/lab/captures/([A-Za-z0-9_-]+)/messages/(m\d+)', url)
        if match:
            folder, message_id = match.groups()
            directory = (self.captures / folder).resolve()
            if directory.parent != self.captures:
                raise ValueError('invalid_capture_path')
            try:
                metadata_path = directory / 'capture.json'
                if metadata_path.is_symlink() or metadata_path.resolve().parent != directory:
                    raise ValueError('invalid_capture_path')
                metadata = json.loads(metadata_path.read_text(encoding='utf-8'))
                if metadata.get('pcap_sha256') != capture.get('pcapSha256'):
                    result['field_status'] = 'revision_mismatch'
                    result['fields'] = []
                else:
                    message_path = directory / 'messages' / f'{message_id}.json'
                    if (message_path.is_symlink()
                            or message_path.resolve().parent != (directory / 'messages').resolve()):
                        raise ValueError('invalid_capture_path')
                    raw = json.loads(message_path.read_text(encoding='utf-8'))
                    if raw.get('id') != message_id or raw.get('frames') != capture.get('frames'):
                        raise ValueError('capture_message_identity_mismatch')
                    result.update(fields=raw.get('fields') or [], field_status='available')
            except FileNotFoundError:
                result['field_status'] = 'source_unavailable'
        # Persist exactly what this turn read, rather than retaining mutable source paths as evidence.
        filename = hashlib.sha256(step['id'].encode()).hexdigest() + '.json'
        evidence = self.directory / 'messages'
        _write_json(evidence / filename, result)
        self.details[step['id']] = result
        return result

    @staticmethod
    def field_rows(nodes: list, prefix: str = ''):
        for node in nodes:
            path = f"{prefix}/{node.get('id', '')}"
            # Preserve normative constraints, field types and provenance too;
            # omit only the nested tree, which is emitted as separate rows.
            yield {**{k: value for k, value in node.items() if k != 'children'}, 'path': path}
            yield from CaseWorkspace.field_rows(node.get('children') or [], path)

    def call(self, name: str, arguments: dict) -> dict:
        if not isinstance(arguments, dict):
            raise ValueError('arguments must be an object')
        if name == 'get_flow_overview':
            return self.manifest
        if name == 'list_workspace_files':
            offset, limit = self._page(arguments, default_limit=50, maximum=_MAX_TOOL_PAGE)
            files = self._workspace_files()
            return {'revision': self.revision, 'files': files[offset:offset + limit],
                    'total_files': len(files),
                    'next_offset': offset + limit if offset + limit < len(files) else None}
        if name == 'read_workspace_file':
            relpath = arguments.get('path')
            if not isinstance(relpath, str):
                raise ValueError('workspace_file_not_found')
            source = self._workspace_text_file(relpath)
            offset, limit = self._page(arguments, default_limit=40, maximum=_MAX_TOOL_LINES)
            lines = source.splitlines()
            provenance = ({'provenance': truth_definition_provenance(json.loads(source))}
                          if re.fullmatch(r'truth/[a-f0-9]{64}\.json', relpath.replace('\\', '/')) else {})
            return {'revision': self.revision, 'path': relpath, 'total_lines': len(lines), **provenance,
                    'lines': [{'line': n + 1, 'text': line[:1200], 'line_truncated': len(line) > 1200}
                              for n, line in enumerate(lines) if offset <= n < offset + limit],
                    'next_offset': offset + limit if offset + limit < len(lines) else None}
        if name == 'search_workspace_files':
            query = str(arguments.get('query') or '').strip().casefold()
            if not query or len(query) > 200:
                raise ValueError('a workspace search query of 1 to 200 characters is required')
            offset, limit = self._page(arguments, default_limit=20, maximum=_MAX_SEARCH_RESULTS)
            matches, skipped_large_files, skipped_binary_sources = self._search_workspace(query)
            return {'revision': self.revision, 'matches': matches[offset:offset + limit],
                    'total_matches': len(matches),
                    'next_offset': offset + limit if offset + limit < len(matches) else None,
                    'skipped_large_files': skipped_large_files,
                    'skipped_binary_sources': skipped_binary_sources,
                    'scope': 'Case metadata, current flow, previously read decoded messages and linked Truth snapshots, plus text from hash-bound case specifications. Hash-bound binary references and PCAP files are available to the read-only workspace shell.'}
        if name == 'inspect_pcap_frames':
            step = self.resolve(arguments.get('message'))
            capture = step.get('capture') or {}
            prepare_shell_copy = arguments.get('prepare_shell_copy', False)
            if not isinstance(prepare_shell_copy, bool):
                raise ValueError('prepare_shell_copy must be a boolean')
            offset, limit = self._page(arguments, default_limit=10, maximum=10)
            raw_frames = capture.get('frames')
            if not isinstance(raw_frames, list):
                raise ValueError('pcap_frames_unavailable')
            frames = [frame for frame in raw_frames
                      if isinstance(frame, int) and not isinstance(frame, bool) and frame > 0]
            selected = frames[offset:offset + limit]
            if not selected:
                raise ValueError('pcap_frame_not_found')
            capture_id = capture.get('captureId')
            capture_dir = (self.captures / capture_id).resolve()
            if capture_dir.parent != self.captures:
                raise ValueError('invalid_capture_path')
            metadata_path = capture_dir / 'capture.json'
            if metadata_path.is_symlink() or metadata_path.resolve().parent != capture_dir:
                raise ValueError('invalid_capture_path')
            try:
                metadata = json.loads(metadata_path.read_text(encoding='utf-8'))
            except FileNotFoundError as exc:
                raise ValueError('pcap_unavailable') from exc
            digest = str(capture.get('pcapSha256') or '').lower()
            if str(metadata.get('pcap_sha256') or '').lower() != digest:
                raise ValueError('pcap_revision_mismatch')
            pcap, decoded = inspect_verified_pcap(capture_dir, digest, selected)
            result = {'revision': self.revision, 'message': self.summary(step),
                      'pcap': {'file': pcap.name, 'sha256': capture.get('pcapSha256'),
                               'verified': True, 'size_bytes': pcap.stat().st_size},
                      'frames': decoded, 'total_frames_for_message': len(frames),
                      'next_offset': offset + len(selected) if offset + len(selected) < len(frames) else None,
                      'note': 'Packet headers are read from the SHA-256-verified PCAP. Payload bytes and IE values are not exposed here; use get_message for decoded fields.'}
            if prepare_shell_copy:
                result['shell_access'] = self._materialize_capture_for_shell(step)
            return result
        if name == 'read_spec_source':
            source = self._spec_source(arguments.get('source'))
            offset = self._offset(arguments)
            return {k: v for k, v in source.items() if k != 'lines'} | {
                'revision': self.revision,
                'lines': [{'line': n + 1, 'text': text[:1200], 'line_truncated': len(text) > 1200}
                          for n, text in enumerate(source.get('lines', [])) if offset <= n < offset + 30],
                'next_offset': offset + 30 if offset + 30 < len(source.get('lines', [])) else None}
        if name == 'search_spec_sources':
            query = str(arguments.get('query') or '').strip().casefold()
            if not query:
                raise ValueError('a nonempty specification query is required')
            offset = self._offset(arguments)
            results, unavailable, binary_sources = [], [], []
            for path in self.spec_sources:
                source = self._spec_source(path)
                if source['status'] != 'available':
                    unavailable.append({'source': path, 'status': source['status']})
                    continue
                if 'lines' not in source:
                    binary_sources.append({key: source[key] for key in ('source', 'workspace_path', 'format', 'sha256', 'size_bytes')})
                    continue
                for n, line in enumerate(source['lines'], 1):
                    if query in line.casefold():
                        results.append({'source': path, 'line': n, 'text': line[:1200],
                                        'line_truncated': len(line) > 1200, 'sha256': source['sha256']})
            return {'revision': self.revision, 'matches': results[offset:offset + 20], 'total_matches': len(results),
                    'next_offset': offset + 20 if offset + 20 < len(results) else None,
                    'checked_sources': len(self.spec_sources) - len(unavailable) - len(binary_sources),
                    'unavailable_sources': unavailable, 'binary_sources': binary_sources,
                    'coverage': self.manifest['spec_coverage']}
        if name == 'search_messages':
            query = str(arguments.get('query') or '').casefold()
            offset = self._offset(arguments)
            matches = [self.summary(s) for s in self.steps if query in ' '.join(
                str(s.get(k) or '') for k in ('id', 'messageName', 'protocol', 'source', 'target')).casefold()]
            return {'revision': self.revision, 'total': len(matches), 'messages': matches[offset:offset + 20],
                    'next_offset': offset + 20 if offset + 20 < len(matches) else None}
        if name in ('get_message', 'get_truth'):
            step = self.resolve(arguments.get('message'))
            if name == 'get_truth':
                identifier = step.get('truthReferenceId') or step.get('messageId')
                if not isinstance(identifier, str) or not identifier:
                    identifier = None
                if identifier and identifier not in self.truths:
                    truth, digest = self._read_truth_snapshot(identifier)
                    if truth is None:
                        truth = self.truth_lookup(identifier)
                        if not isinstance(truth, dict):
                            truth = None
                        else:
                            truth, digest = self._save_truth_snapshot(identifier, truth)
                    self.truths[identifier] = truth
                    if digest:
                        self.truth_hashes[identifier] = digest
                truth = self.truths.get(identifier)
                query = str(arguments.get('field_query') or '').casefold()
                offset = self._offset(arguments)
                rows = [f for f in self.field_rows((truth or {}).get('ie_tree') or [])
                        if query in json.dumps(f, ensure_ascii=False).casefold()]
                # ie_dict duplicates the tree as a large lookup index. Including it
                # here defeats tree pagination even for a narrow field query.
                definition = {k: v for k, v in (truth or {}).items() if k not in ('ie_tree', 'ie_dict')}
                digest = self.truth_hashes.get(identifier) if identifier else None
                provenance = truth_definition_provenance(truth)
                return {'revision': self.revision, 'message': self.summary(step),
                        'status': 'linked' if truth else 'not_linked', 'truth': definition if truth else None,
                        'provenance': provenance,
                        'definition_sha256': digest,
                        'snapshot_path': f'truth/{digest}.json' if digest else None,
                        'fields': rows[offset:offset + 40], 'total_fields': len(rows),
                        'next_offset': offset + 40 if offset + 40 < len(rows) else None,
                        'note': provenance['note']}
            result = self.detail(step)
            query = str(arguments.get('field_query') or '').casefold()
            rows = [f for f in self.field_rows(result['fields']) if query in json.dumps(f, ensure_ascii=False).casefold()]
            offset = self._offset(arguments)
            return {'revision': self.revision, 'message': result['message'], 'field_status': result['field_status'],
                    'fields': rows[offset:offset + 40], 'total_fields': len(rows),
                    'next_offset': offset + 40 if offset + 40 < len(rows) else None}
        if name == 'search_fields':
            query = str(arguments.get('query') or '').strip().casefold()
            if not query:
                raise ValueError('a nonempty field query is required')
            offset = self._offset(arguments)
            checked, unavailable, matches = 0, 0, []
            # Bounded pages cover the entire flow, including messages never opened by the browser.
            for step in self.steps[offset:offset + 25]:
                detail = self.detail(step)
                checked += 1
                if detail['field_status'] != 'available':
                    unavailable += 1
                    continue
                for field in self.field_rows(detail['fields']):
                    if query in json.dumps(field, ensure_ascii=False).casefold():
                        matches.append({'message': self.summary(step), 'field': field})
            return {'revision': self.revision, 'matches': matches[:40], 'match_count_in_page': len(matches),
                    'results_truncated': len(matches) > 40, 'checked_messages': checked,
                    'unavailable_messages': unavailable, 'total_messages': len(self.steps),
                    'next_offset': offset + checked if offset + checked < len(self.steps) else None,
                    'note': 'Text matches only; equal labels/values do not establish a semantic or session relationship.'}
        raise ValueError('unknown_tool')

    def _collect_capture_bindings(self) -> dict[str, dict]:
        bindings: dict[str, dict] = {}
        for step in self.steps:
            capture = step.get('capture') or {}
            capture_id, digest = capture.get('captureId'), capture.get('pcapSha256')
            if (not isinstance(capture_id, str) or not _CAPTURE_ID.fullmatch(capture_id)
                    or not isinstance(digest, str) or not _SHA256.fullmatch(digest)):
                continue
            item = bindings.setdefault(capture_id, {'sha256': digest.lower(), 'frames': set(),
                                                       'message_ids': set(), 'status': 'bound'})
            if item['sha256'] != digest.lower():
                item['status'] = 'conflicting_hashes'
                continue
            frames = capture.get('frames')
            if isinstance(frames, list):
                item['frames'].update(frame for frame in frames
                                      if isinstance(frame, int) and not isinstance(frame, bool) and frame > 0)
            item['message_ids'].add(step['id'])
        for item in bindings.values():
            item['frames'] = sorted(item['frames'])
            item['message_ids'] = sorted(item['message_ids'])
        return bindings

    def _write_capture_index(self) -> None:
        entries = []
        for capture_id, binding in sorted(self.capture_bindings.items()):
            capture_dir = (self.captures / capture_id).resolve()
            if capture_dir.parent != self.captures:
                continue
            candidates = []
            if capture_dir.is_dir():
                for path in sorted(capture_dir.iterdir(), key=lambda value: value.name.casefold()):
                    if (path.suffix.lower() in ('.pcap', '.pcapng') and path.is_file()
                            and not path.is_symlink() and path.resolve().parent == capture_dir):
                        candidates.append({'name': path.name, 'size_bytes': path.stat().st_size})
            entry = {
                'capture_id': capture_id, 'pcap_sha256': binding['sha256'],
                'status': binding['status'], 'frames': binding['frames'],
                'message_count': len(binding['message_ids']), 'candidate_files': candidates,
                'verification': 'The selected artifact SHA-256 is checked when inspect_pcap_frames opens it.',
            }
            entries.append(entry)
            _write_json(self.directory / 'captures' / capture_id / 'pcap-reference.json', entry)
        _write_json(self.directory / 'captures' / 'index.json', {'revision': self.revision, 'captures': entries})

    def _materialize_capture_for_shell(self, step: dict) -> dict:
        capture = step.get('capture') or {}
        capture_id = capture.get('captureId')
        digest = str(capture.get('pcapSha256') or '').lower()
        binding = self.capture_bindings.get(capture_id)
        if not binding or binding['status'] != 'bound' or binding['sha256'] != digest:
            raise ValueError('pcap_revision_mismatch')
        index_path = self.directory / 'captures' / 'index.json'
        index = json.loads(index_path.read_text(encoding='utf-8'))
        entries = index.get('captures') if isinstance(index, dict) else None
        entry = next((value for value in entries or []
                      if isinstance(value, dict) and value.get('capture_id') == capture_id), None)
        if not isinstance(entry, dict):
            raise ValueError('pcap_unavailable')
        capture_dir = (self.captures / capture_id).resolve()
        if capture_dir.parent != self.captures or not capture_dir.is_dir():
            raise ValueError('pcap_unavailable')
        metadata_path = capture_dir / 'capture.json'
        if metadata_path.is_symlink() or metadata_path.resolve().parent != capture_dir:
            raise ValueError('invalid_capture_path')
        metadata = json.loads(metadata_path.read_text(encoding='utf-8'))
        if str(metadata.get('pcap_sha256') or '').lower() != digest:
            raise ValueError('pcap_revision_mismatch')
        relative = f'captures/{capture_id}/capture.pcap'
        destination = self.directory / relative
        artifact = copy_verified_pcap(capture_dir, digest, destination)
        access = {'status': 'available', 'workspace_path': relative, 'sha256': digest,
                  'verified': True, 'size_bytes': artifact.stat().st_size}
        entry['shell_access'] = access
        _write_json(self.directory / 'captures' / capture_id / 'pcap-reference.json', entry)
        _write_json(index_path, index)
        return access

    def _workspace_files(self) -> list[dict]:
        files = [
            {'path': 'manifest.json', 'kind': 'case_manifest', 'size_bytes': (self.directory / 'manifest.json').stat().st_size},
            {'path': 'case-info.json', 'kind': 'case_metadata', 'size_bytes': (self.directory / 'case-info.json').stat().st_size},
            {'path': 'flow.json', 'kind': 'case_flow', 'size_bytes': (self.directory / 'flow.json').stat().st_size},
            {'path': 'captures/index.json', 'kind': 'capture_index',
             'size_bytes': (self.directory / 'captures' / 'index.json').stat().st_size},
        ]
        for folder, kind in (('messages', 'decoded_message'), ('references', 'case_reference')):
            directory = self.directory / folder
            if directory.is_dir():
                for path in sorted(directory.iterdir(), key=lambda value: value.name.casefold()):
                    if path.is_file() and not path.is_symlink():
                        files.append({'path': f'{folder}/{path.name}', 'kind': kind,
                                      'size_bytes': path.stat().st_size})
        truth_directory = self.directory / 'truth'
        if truth_directory.is_dir():
            for path in sorted(truth_directory.glob('*.json'), key=lambda value: value.name.casefold()):
                if path.is_file() and not path.is_symlink():
                    files.append({'path': f'truth/{path.name}', 'kind': 'truth_definition',
                                  'sha256': path.stem, 'size_bytes': path.stat().st_size})
            links_directory = truth_directory / 'links'
            if links_directory.is_dir():
                for path in sorted(links_directory.glob('*.json'), key=lambda value: value.name.casefold()):
                    if path.is_file() and not path.is_symlink():
                        files.append({'path': f'truth/links/{path.name}', 'kind': 'truth_binding',
                                      'size_bytes': path.stat().st_size})
        listed = {entry['path'] for entry in files}
        for source, digests in sorted(self.spec_sources.items()):
            for digest in sorted(digests):
                if not _SHA256.fullmatch(digest):
                    continue
                relpath = f'references/{digest}{_source_suffix(source)}'
                existing = next((entry for entry in files if entry['path'] == relpath), None)
                if existing:
                    existing.update(kind='case_specification', sha256=digest.lower(), source=source,
                                    availability='verified')
                    continue
                files.append({'path': relpath, 'kind': 'case_specification',
                              'sha256': digest.lower(), 'source': source,
                              'availability': 'verified_on_read'})
                listed.add(relpath)
        for capture_id in sorted(self.capture_bindings):
            reference_path = self.directory / 'captures' / capture_id / 'pcap-reference.json'
            if reference_path.is_file() and not reference_path.is_symlink():
                files.append({'path': f'captures/{capture_id}/pcap-reference.json',
                              'kind': 'pcap_reference', 'size_bytes': reference_path.stat().st_size})
                try:
                    reference = json.loads(reference_path.read_text(encoding='utf-8'))
                except (OSError, UnicodeError, ValueError):
                    reference = {}
                artifact = reference.get('shell_access') if isinstance(reference, dict) else None
                if isinstance(artifact, dict) and artifact.get('status') == 'available':
                    raw_path = artifact.get('workspace_path')
                    if isinstance(raw_path, str):
                        path = self.directory / raw_path
                        if (path.is_file() and not path.is_symlink()
                                and path.resolve().parent == path.parent.resolve()):
                            files.append({'path': raw_path, 'kind': 'verified_capture',
                                          'sha256': artifact.get('sha256'),
                                          'size_bytes': path.stat().st_size, 'read_only': True})
        return sorted(files, key=lambda entry: entry['path'].casefold())

    def _workspace_text_file(self, relpath: str) -> str:
        normalized = relpath.replace('\\', '/')
        if normalized.startswith('/') or any(part in ('', '.', '..') for part in normalized.split('/')):
            raise ValueError('workspace_file_not_found')
        if normalized in ('manifest.json', 'case-info.json', 'flow.json'):
            path = self.directory / normalized
        elif normalized == 'captures/index.json':
            path = self.directory / 'captures' / 'index.json'
        elif normalized.startswith('captures/'):
            match = re.fullmatch(r'captures/([A-Za-z0-9_-]{1,160})/pcap-reference\.json', normalized)
            if not match or match.group(1) not in self.capture_bindings:
                raise ValueError('workspace_file_not_found')
            path = self.directory / 'captures' / match.group(1) / 'pcap-reference.json'
        elif normalized.startswith('messages/'):
            name = normalized.removeprefix('messages/')
            if not re.fullmatch(r'[a-f0-9]{64}\.json', name):
                raise ValueError('workspace_file_not_found')
            path = self.directory / 'messages' / name
        elif normalized.startswith('truth/'):
            name = normalized.removeprefix('truth/')
            if re.fullmatch(r'[a-f0-9]{64}\.json', name):
                path = self.directory / 'truth' / name
            elif re.fullmatch(r'links/[a-f0-9]{64}\.json', name):
                path = self.directory / 'truth' / name
            else:
                raise ValueError('workspace_file_not_found')
        elif normalized.startswith('references/'):
            name = normalized.removeprefix('references/')
            match = re.fullmatch(r'([a-f0-9]{64})(\.[A-Za-z0-9.]{1,16})', name)
            if not match:
                raise ValueError('workspace_file_not_found')
            path = self.directory / 'references' / name
            digest, suffix = match.groups()
            if _source_suffix(suffix).casefold() in _BINARY_SPEC_SUFFIXES:
                raise ValueError('binary_workspace_file_requires_shell_tool')
            if not path.is_file():
                sources = [source for source, hashes in self.spec_sources.items()
                           if digest in {value.lower() for value in hashes}
                           and _source_suffix(source).casefold() == suffix.casefold()]
                if not sources:
                    raise ValueError('workspace_file_not_found')
                result = self._spec_source(sorted(sources)[0])
                if result.get('status') != 'available' or result.get('sha256') != digest:
                    raise ValueError('workspace_file_not_available')
        else:
            raise ValueError('workspace_file_not_found')
        if path.is_symlink() or not path.is_file() or path.resolve().parent != path.parent.resolve():
            raise ValueError('workspace_file_not_found')
        if path.stat().st_size > 16_000_000:
            raise ValueError('workspace_file_too_large')
        data = path.read_bytes()
        truth_file = re.fullmatch(r'truth/([a-f0-9]{64})\.json', normalized)
        if truth_file and hashlib.sha256(data).hexdigest() != truth_file.group(1):
            raise ValueError('truth_snapshot_invalid')
        if path.suffix.lower() == '.json':
            try:
                return json.dumps(json.loads(data.decode('utf-8-sig')), ensure_ascii=False, indent=2)
            except (UnicodeError, ValueError):
                pass
        try:
            return data.decode('utf-8-sig')
        except UnicodeError as exc:
            raise ValueError('unsupported_workspace_file_encoding') from exc

    def _search_workspace(self, query: str) -> tuple[list[dict], list[str], list[dict]]:
        matches = []
        skipped_large_files = []
        skipped_binary_sources = []
        folded = query.casefold()
        for index, step in enumerate(self.payload.get('steps') or []):
            text = json.dumps(step, ensure_ascii=False)
            position = text.casefold().find(folded)
            if position >= 0:
                matches.append({'path': 'flow.json', 'step': index + 1,
                                'text': text[max(0, position - 160):position + 500],
                                'text_truncated': len(text) > 660})
        for path in sorted((self.directory / 'messages').glob('*.json')):
            if not path.is_file() or path.is_symlink():
                continue
            if path.stat().st_size > 2_000_000:
                skipped_large_files.append(f'messages/{path.name}')
                continue
            text = path.read_text(encoding='utf-8')
            position = text.casefold().find(folded)
            if position >= 0:
                matches.append({'path': f'messages/{path.name}',
                                'text': text[max(0, position - 160):position + 500],
                                'text_truncated': len(text) > 660})
        case_info_path = self.directory / 'case-info.json'
        if case_info_path.is_file() and not case_info_path.is_symlink():
            text = case_info_path.read_text(encoding='utf-8')
            position = text.casefold().find(folded)
            if position >= 0:
                matches.append({'path': 'case-info.json',
                                'text': text[max(0, position - 160):position + 500],
                                'text_truncated': len(text) > 660})
        for path in sorted((self.directory / 'truth').glob('*.json')):
            if not path.is_file() or path.is_symlink():
                continue
            if path.stat().st_size > 2_000_000:
                skipped_large_files.append(f'truth/{path.name}')
                continue
            text = path.read_text(encoding='utf-8')
            position = text.casefold().find(folded)
            if position >= 0:
                matches.append({'path': f'truth/{path.name}',
                                'text': text[max(0, position - 160):position + 500],
                                'text_truncated': len(text) > 660})
        for source in sorted(self.spec_sources):
            result = self._spec_source(source)
            if result['status'] != 'available':
                continue
            if 'lines' not in result:
                skipped_binary_sources.append({'source': source, 'workspace_path': result['workspace_path'],
                                               'format': result['format'], 'sha256': result['sha256']})
                continue
            basename = result['sha256'] + _source_suffix(source)
            for line_number, line in enumerate(result['lines'], 1):
                if folded in line.casefold():
                    matches.append({'path': f'references/{basename}', 'line': line_number,
                                    'text': line[:660], 'text_truncated': len(line) > 660})
        return matches, skipped_large_files, skipped_binary_sources

    def _truth_link_path(self, identifier: str) -> Path:
        key = hashlib.sha256(identifier.encode('utf-8')).hexdigest()
        return self.directory / 'truth' / 'links' / f'{key}.json'

    def _read_truth_snapshot(self, identifier: str) -> tuple[dict | None, str | None]:
        link_path = self._truth_link_path(identifier)
        if not link_path.exists():
            return None, None
        if (link_path.is_symlink() or not link_path.is_file()
                or link_path.resolve().parent != link_path.parent.resolve()):
            raise ValueError('truth_snapshot_invalid')
        try:
            binding = json.loads(link_path.read_text(encoding='utf-8'))
        except (OSError, UnicodeError, ValueError) as exc:
            raise ValueError('truth_snapshot_invalid') from exc
        if not isinstance(binding, dict):
            raise ValueError('truth_snapshot_invalid')
        digest = binding.get('definition_sha256')
        if binding.get('reference_id') != identifier or not isinstance(digest, str) or not _SHA256.fullmatch(digest):
            raise ValueError('truth_snapshot_invalid')
        definition_path = self.directory / 'truth' / f'{digest}.json'
        if (definition_path.is_symlink() or not definition_path.is_file()
                or definition_path.resolve().parent != definition_path.parent.resolve()
                or definition_path.stat().st_size > _MAX_SNAPSHOT_BYTES):
            raise ValueError('truth_snapshot_invalid')
        data = definition_path.read_bytes()
        if hashlib.sha256(data).hexdigest() != digest:
            raise ValueError('truth_snapshot_invalid')
        try:
            truth = json.loads(data.decode('utf-8'))
        except (UnicodeError, ValueError) as exc:
            raise ValueError('truth_snapshot_invalid') from exc
        if not isinstance(truth, dict):
            raise ValueError('truth_snapshot_invalid')
        return truth, digest

    def _save_truth_snapshot(self, identifier: str, truth: dict) -> tuple[dict, str]:
        data = json.dumps(truth, ensure_ascii=False, sort_keys=True).encode('utf-8')
        if len(data) > _MAX_SNAPSHOT_BYTES:
            raise ValueError('truth_snapshot_too_large')
        digest = hashlib.sha256(data).hexdigest()
        _atomic_write(self.directory / 'truth' / f'{digest}.json', data)
        binding = json.dumps({
            'reference_id': identifier, 'definition_sha256': digest,
        }, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
        if _atomic_create(self._truth_link_path(identifier), binding):
            return truth, digest
        existing_truth, existing_digest = self._read_truth_snapshot(identifier)
        if existing_truth is None or existing_digest is None:
            raise ValueError('truth_snapshot_invalid')
        return existing_truth, existing_digest

    def _spec_source(self, source: Any) -> dict:
        if not isinstance(source, str) or source not in self.spec_sources:
            raise ValueError('spec_source_not_bound_to_case')
        if source in self.spec_texts:
            return self.spec_texts[source]
        result = {'source': source, 'status': 'source_unavailable'}
        if self.specifications:
            path = (self.specifications.parent / source).resolve()
            if not path.is_relative_to(self.specifications):
                raise ValueError('invalid_spec_source_path')
            suffix = _source_suffix(source)
            if suffix not in _SUPPORTED_SPEC_SUFFIXES:
                result['status'] = 'unsupported_source_format'
            elif path.is_file() and path.stat().st_size > (
                    _MAX_TEXT_SPEC_BYTES if suffix in _TEXT_SPEC_SUFFIXES else _MAX_BINARY_SPEC_BYTES):
                result['status'] = 'source_too_large'
            elif path.is_file():
                data = path.read_bytes()
                digest = hashlib.sha256(data).hexdigest()
                if self.spec_sources[source] != {digest}:
                    result['status'] = 'revision_mismatch'
                elif suffix in _BINARY_SPEC_SUFFIXES:
                    relative = f'references/{digest}{suffix}'
                    destination = self.directory / relative
                    _atomic_write(destination, data)
                    if os.name != 'nt':
                        destination.chmod(0o400)
                    result.update(status='available', sha256=digest, format=suffix.lstrip('.'),
                                  size_bytes=len(data), workspace_path=relative)
                else:
                    try:
                        lines = data.decode('utf-8-sig').splitlines()
                    except UnicodeError:
                        result['status'] = 'unsupported_encoding'
                    else:
                        result.update(status='available', sha256=digest, lines=lines, total_lines=len(lines))
                        folder = self.directory / 'references'
                        destination = folder / (digest + suffix)
                        _atomic_write(destination, data)
                        if os.name != 'nt':
                            destination.chmod(0o400)
        self.spec_texts[source] = result
        return result

    @staticmethod
    def _offset(arguments: dict) -> int:
        value = arguments.get('offset', 0)
        if not isinstance(value, int) or isinstance(value, bool) or value < 0:
            raise ValueError('offset must be a nonnegative integer')
        return value

    @staticmethod
    def _page(arguments: dict, *, default_limit: int, maximum: int) -> tuple[int, int]:
        offset = CaseWorkspace._offset(arguments)
        limit = arguments.get('limit', default_limit)
        if not isinstance(limit, int) or isinstance(limit, bool) or not 1 <= limit <= maximum:
            raise ValueError(f'limit must be between 1 and {maximum}')
        return offset, limit


def tool_specs() -> list[dict]:
    def tool(name, description, properties, required=()):
        return {'type': 'function', 'name': name, 'description': description,
                'inputSchema': {'type': 'object', 'properties': properties,
                                'required': list(required), 'additionalProperties': False}}
    text = {'type': 'string'}
    offset = {'type': 'integer', 'minimum': 0}
    def page_limit(maximum):
        return {'type': 'integer', 'minimum': 1, 'maximum': maximum}
    message = {'anyOf': [{'type': 'string'}, {'type': 'integer', 'minimum': 1}]}
    return [
        tool('get_flow_overview', 'Read the bound case manifest and query coverage.', {}),
        tool('list_workspace_files', 'List the persistent, read-only case workspace: case metadata, flow snapshot, decoded evidence, hash-bound Truth/specification snapshots, and PCAP reference files. Paginated.',
             {'offset': offset, 'limit': page_limit(_MAX_TOOL_PAGE)}),
        tool('search_workspace_files', 'Search case metadata, flow content, decoded messages already read, linked Truth snapshots and case-bound specifications. PCAP packet headers use inspect_pcap_frames.',
             {'query': text, 'offset': offset, 'limit': page_limit(_MAX_SEARCH_RESULTS)}, ('query',)),
        tool('read_workspace_file', 'Read a named text file from the case workspace in bounded line pages. PCAP bytes are read only through inspect_pcap_frames.',
             {'path': text, 'offset': offset, 'limit': page_limit(_MAX_TOOL_LINES)}, ('path',)),
        tool('search_messages', 'Search the full ordered message index by literal name, protocol, endpoint or occurrence ID. Paginated.',
             {'query': text, 'offset': offset}, ('query',)),
        tool('get_message', 'Read a captured message and decoded IE fields. Use a Step number or exact occurrence ID; fields are paginated.',
             {'message': message, 'field_query': text, 'offset': offset}, ('message',)),
        tool('get_truth', 'Read the linked Truth definition for an occurrence. Never substitutes a definition for observed values.',
             {'message': message, 'field_query': text, 'offset': offset}, ('message',)),
        tool('search_fields', 'Search decoded capture fields, 25 messages per page, including unopened messages. Report coverage; not semantic tracing.',
             {'query': text, 'offset': offset}, ('query',)),
        tool('search_spec_sources', 'Search hash-verified text specifications bound to this case and list its bound binary references for workspace-shell analysis. Not a search of all standards.',
             {'query': text, 'offset': offset}, ('query',)),
        tool('read_spec_source', 'Read 30 numbered lines of a case-bound text specification. For bound PDFs and archives, returns the verified workspace path for shell analysis.',
             {'source': text, 'offset': offset}, ('source',)),
        tool('inspect_pcap_frames', 'Inspect up to 10 packet headers bound to one flow message. Set prepare_shell_copy=true only when full capture analysis is needed in the read-only workspace shell.',
             {'message': message, 'offset': offset, 'limit': page_limit(10),
              'prepare_shell_copy': {'type': 'boolean'}}, ('message',)),
    ]

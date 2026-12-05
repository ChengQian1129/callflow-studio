"""Recover literal, previously clipped OpenAPI descriptions for display only.

Published truth files and their provenance are never written. A recovery needs
the hash-bound source, exact operation and property path, and the original
100-character prefix. Ambiguous or unavailable sources leave the record alone.
"""
from __future__ import annotations

import copy
import hashlib
import json
import re
from functools import lru_cache
from pathlib import Path
from typing import Any

import yaml

ROOT = Path(__file__).resolve().parents[1]
METHODS = ('get', 'post', 'put', 'patch', 'delete', 'options', 'head')


@lru_cache(maxsize=96)
def _read(path: str, modified: int, size: int) -> tuple[dict, str]:
    raw = Path(path).read_bytes()
    document = yaml.safe_load(raw)
    return (document if isinstance(document, dict) else {}, hashlib.sha256(raw).hexdigest())


def _document(path: Path) -> tuple[dict, str]:
    stat = path.stat()
    return _read(str(path), stat.st_mtime_ns, stat.st_size)


def _inside(path: Path, source_root: Path) -> Path:
    path = path.resolve()
    path.relative_to(source_root.resolve())
    return path


def _pointer(document: dict, pointer: str) -> Any:
    current: Any = document
    for segment in pointer.lstrip('/').split('/') if pointer else []:
        if re.search(r'~(?![01])', segment):
            return None
        part = segment.replace('~1', '/').replace('~0', '~')
        if not isinstance(current, dict):
            return None
        current = current.get(part)
    return current


def _deref(schema: dict, path: Path, source_root: Path, seen=()) -> tuple[dict, Path]:
    ref = schema.get('$ref')
    if not isinstance(ref, str):
        return schema, path
    if '#' not in ref or '://' in ref or len(seen) >= 24:
        return {}, path
    filename, pointer = ref.split('#', 1)
    target = _inside(path.parent / filename, source_root) if filename else path
    identity = (str(target), pointer)
    if identity in seen:
        return {}, path
    document, _ = _document(target)
    value = _pointer(document, pointer)
    return _deref(value, target, source_root, (*seen, identity)) if isinstance(value, dict) else ({}, target)


def _properties(schema: dict, path: Path, name: str, source_root: Path, depth=0) -> list[tuple[dict, Path]]:
    if depth > 24:
        return []
    schema, path = _deref(schema, path, source_root)
    if schema.get('type') == 'array' and isinstance(schema.get('items'), dict):
        return _properties(schema['items'], path, name, source_root, depth + 1)
    result = []
    prop = (schema.get('properties') or {}).get(name)
    if isinstance(prop, dict):
        result.append((prop, path))
    for keyword in ('allOf', 'oneOf', 'anyOf'):
        for branch in schema.get(keyword, []) or []:
            if isinstance(branch, dict):
                result.extend(_properties(branch, path, name, source_root, depth + 1))
    return result


def _descriptions(schema: dict, path: Path, source_root: Path, depth=0) -> set[str]:
    if depth > 24:
        return set()
    if isinstance(schema.get('description'), str) and schema['description'].strip():
        return {schema['description']}
    resolved, resolved_path = _deref(schema, path, source_root)
    if isinstance(resolved.get('description'), str) and resolved['description'].strip():
        return {resolved['description']}
    # The historical extractor also used an array item's description.
    if resolved.get('type') == 'array' and isinstance(resolved.get('items'), dict):
        return _descriptions(resolved['items'], resolved_path, source_root, depth + 1)
    return set()


def _operation(document: dict, method: str, uri: str, operation_id: str) -> dict | None:
    candidates = []
    for path, item in (document.get('paths') or {}).items():
        if not isinstance(item, dict):
            continue
        op = item.get(method)
        if path == uri and isinstance(op, dict) and op.get('operationId') == operation_id:
            candidates.append(op)
        for verb in METHODS:
            parent = item.get(verb)
            if not isinstance(parent, dict):
                continue
            for callback in (parent.get('callbacks') or {}).values():
                if not isinstance(callback, dict):
                    continue
                callback_item = callback.get(uri)
                callback_op = callback_item.get(method) if isinstance(callback_item, dict) else None
                if isinstance(callback_op, dict) and callback_op.get('operationId') == operation_id:
                    candidates.append(callback_op)
    return candidates[0] if len(candidates) == 1 else None


def _is_clipped(old: Any, full: str) -> bool:
    return isinstance(old, str) and len(full) > 100 and old == full[:100].strip() and len(old) >= 90


def restore_sbi_descriptions(record: dict, root: Path = ROOT) -> dict:
    """Return an independent presentation copy when exact source recovery succeeds."""
    if record.get('protocol') not in ('HTTP/SBI', 'HTTP-SBI'):
        return record
    primary = record.get('primary_ref') or {}
    key = record.get('message_key') or {}
    http = record.get('http') or key.get('http') or {}
    source_root = (root / 'specs' / 'HTTP-SBI').resolve()
    try:
        source = _inside(root / str(primary.get('source_file') or ''), source_root)
        document, digest = _document(source)
        if not re.fullmatch(r'[a-f0-9]{64}', str(primary.get('source_sha256') or '')) or digest != primary['source_sha256']:
            return record
        operation = _operation(document, str(http.get('method') or '').lower(), str(http.get('uri_template') or ''), str(key.get('operation') or record.get('operation') or ''))
        if operation is None:
            return record
        status = str(http.get('status') or '')
        if not status and str(key.get('type') or record.get('type') or '').lower() in ('response', 'failure'):
            return record
        body = (operation.get('responses') or {}).get(status) if status else operation.get('requestBody')
        if not isinstance(body, dict):
            return record
        body, body_source = _deref(body, source, source_root)
        schemas = [(entry['schema'], body_source) for entry in (body.get('content') or {}).values() if isinstance(entry, dict) and isinstance(entry.get('schema'), dict)]
        if not schemas:
            return record
        updates: dict[tuple[int, ...], str] = {}
        by_ref: dict[str, set[str]] = {}
        ref_counts: dict[str, int] = {}
        recovered_ref_counts: dict[str, int] = {}

        def count_refs(nodes):
            for node in nodes:
                if not isinstance(node, dict):
                    continue
                if isinstance(node.get('$ref'), str):
                    ref = node['$ref']
                    ref_counts[ref] = ref_counts.get(ref, 0) + 1
                if isinstance(node.get('children'), list):
                    count_refs(node['children'])

        count_refs(record.get('ie_tree') or [])

        def walk(nodes: list, parents: list[tuple[dict, Path]], indexes=()):
            for index, node in enumerate(nodes):
                if not isinstance(node, dict) or not isinstance(node.get('name'), str):
                    continue
                candidates = [item for schema, path in parents for item in _properties(schema, path, node['name'], source_root)]
                descriptions = {text for schema, path in candidates for text in _descriptions(schema, path, source_root)}
                matching = {full for full in descriptions if _is_clipped(node.get('description'), full)}
                if len(matching) == 1 and len(descriptions) == 1:
                    full = matching.pop()
                    updates[(*indexes, index)] = full
                    if isinstance(node.get('$ref'), str):
                        by_ref.setdefault(node['$ref'], set()).add(full)
                        recovered_ref_counts[node['$ref']] = recovered_ref_counts.get(node['$ref'], 0) + 1
                if isinstance(node.get('children'), list) and candidates:
                    walk(node['children'], candidates, (*indexes, index))

        walk(record.get('ie_tree') or [], schemas)
        if not updates:
            return record
        result = copy.deepcopy(record)
        for indexes, full in updates.items():
            nodes = result['ie_tree']
            for index in indexes[:-1]:
                nodes = nodes[index]['children']
            node = nodes[indexes[-1]]
            node['description'] = full
            node['description_display_source'] = {'kind': 'local_openapi_unclipped_description', 'operation_source_file': primary['source_file'], 'operation_source_sha256': digest}
        for ref, descriptions in by_ref.items():
            if len(descriptions) != 1 or recovered_ref_counts.get(ref) != ref_counts.get(ref):
                continue
            full = next(iter(descriptions))
            entry = (result.get('ie_dict') or {}).get(ref)
            if not isinstance(entry, dict):
                continue
            for owner, field in ((entry.get('doc'), 'summary_en'), (entry.get('explain'), 'why')):
                if isinstance(owner, dict) and _is_clipped(owner.get(field), full):
                    owner[field] = full
        return result
    except (OSError, ValueError, TypeError, KeyError, AttributeError, yaml.YAMLError):
        return record


def description_representation_digest(record: Any) -> str:
    """Bind the HTTP validator to the exact returned display representation."""
    return hashlib.sha256(json.dumps(record, ensure_ascii=False, sort_keys=True).encode('utf-8')).hexdigest()[:16]

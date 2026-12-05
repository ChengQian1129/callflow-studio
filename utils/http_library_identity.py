"""Small, source-bound HTTP operation identities for the reader library index."""
from __future__ import annotations

from functools import lru_cache
import hashlib
from pathlib import Path
import re

import yaml

from utils.openapi_path_items import OpenApiPathItemError, resolve_path_item


@lru_cache(maxsize=128)
def _source_document(filename: str, expected_sha256: str, signature: tuple):
    try:
        raw = Path(filename).read_bytes()
        if hashlib.sha256(raw).hexdigest() != expected_sha256:
            return None
        value = yaml.load(raw, Loader=getattr(yaml, 'CSafeLoader', yaml.SafeLoader))
        return value if isinstance(value, dict) else None
    except (OSError, ValueError, yaml.YAMLError):
        return None


def http_library_identity(record: dict, root: Path) -> dict:
    """Keep typed metadata; qualify paths only from the bound OpenAPI source.

    No Case titles, socket addresses, operation-name guesses or mutable source
    files supply an API base path. Unbound fragments/callbacks remain unmatched.
    """
    key = record.get('message_key') or record.get('messageKey') or {}
    http = record.get('http') if 'http' in record else key.get('http') if isinstance(key, dict) else None
    if not isinstance(http, dict):
        return {}
    result = {name: http[name] for name in ('method', 'status', 'uri_template')
              if isinstance(http.get(name), (str, int)) and not isinstance(http.get(name), bool)}
    method = str(result.get('method') or '')
    template = result.get('uri_template')
    if (method not in ('GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'TRACE', 'CONNECT')
            or not isinstance(template, str) or not template.startswith('/')):
        return result
    reference = record.get('primary_ref') or {}
    if not isinstance(reference, dict):
        return result
    name, expected = reference.get('source_file'), reference.get('source_sha256')
    if not isinstance(name, str) or not isinstance(expected, str) or not re.fullmatch(r'[a-f0-9]{64}', expected):
        return result
    source = Path(name)
    if source.is_absolute() or '..' in source.parts:
        return result
    source = (root / source).resolve()
    if not source.is_relative_to((root / 'specs').resolve()):
        return result
    try:
        stat = source.stat()
    except OSError:
        return result
    document = _source_document(str(source), expected, (stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns))
    if not document:
        return result
    # Every external Path Item must be declared by the record's source binding.
    # Merely finding another YAML on disk cannot authorize a resource template.
    bound_sources = {source: expected}
    dependencies = reference.get('source_dependencies', [])
    if not isinstance(dependencies, list):
        return result
    for dependency in dependencies:
        if not isinstance(dependency, dict):
            return result
        filename, digest = dependency.get('source_file'), dependency.get('source_sha256')
        if (not isinstance(filename, str) or not isinstance(digest, str)
                or not re.fullmatch(r'[a-f0-9]{64}', digest)):
            return result
        relative = Path(filename)
        if relative.is_absolute() or '..' in relative.parts:
            return result
        target = (root / relative).resolve()
        if not target.is_relative_to((root / 'specs').resolve()) or target in bound_sources:
            return result
        bound_sources[target] = digest

    def load_bound(target):
        digest = bound_sources.get(target)
        if not digest:
            return None
        try:
            metadata = target.stat()
        except OSError:
            return None
        return _source_document(str(target), digest,
                                (metadata.st_size, metadata.st_mtime_ns, metadata.st_ctime_ns))

    paths = document.get('paths') or {}
    item = paths.get(template) if isinstance(paths, dict) else None
    if not isinstance(item, dict):
        return result
    if '$ref' in item:
        try:
            item, _, _ = resolve_path_item(item, source, root / 'specs', load_bound)
        except (OpenApiPathItemError, ValueError, OSError):
            return result
    operation = item.get(method.lower()) if isinstance(item, dict) else None
    if not isinstance(operation, dict):
        return result
    status = result.get('status')
    if status is not None:
        responses = operation.get('responses') or {}
        if not isinstance(responses, dict) or str(status) not in {str(code) for code in responses}:
            return result
    servers = (operation['servers'] if 'servers' in operation else
               item['servers'] if 'servers' in item else document.get('servers'))
    if not isinstance(servers, list):
        return result
    qualified = set()
    for server in servers:
        url = server.get('url') if isinstance(server, dict) else None
        if not isinstance(url, str):
            continue
        match = re.fullmatch(r'\{apiRoot\}(/[^{}?#\s]*)?', url)
        if not match:
            continue
        value = (match[1] or '').rstrip('/') + template
        if not re.fullmatch(r'/(?!/)[^?#\s]+', value) or any(part in ('.', '..') for part in value.split('/')):
            continue
        qualified.add(value)
    if qualified:
        result['resource_templates'] = sorted(qualified)
    return result

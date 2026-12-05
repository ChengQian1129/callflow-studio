"""Resolve local OpenAPI Path Item references without guessing or merging them."""
from __future__ import annotations

from pathlib import Path
import re
from typing import Callable
from urllib.parse import unquote, urlsplit


class OpenApiPathItemError(ValueError):
    pass


def resolve_path_item(item: dict, source: Path, source_root: Path,
                      load_document: Callable[[Path], dict | None]) -> tuple[dict, Path, tuple[Path, ...]]:
    """Return the item, its schema base file and the exact reference chain.

    The caller controls which documents are trusted. A reader can supply only
    hash-bound dependencies; an extractor can pin the files it actually used.
    Path Item $ref siblings have undefined merge behavior in OpenAPI 3.0, so
    conflicting local methods/servers are rejected instead of choosing a side.
    """
    current, boundary = source.resolve(), source_root.resolve()
    chain = [current]
    seen: set[tuple[Path, str]] = set()
    while isinstance(item, dict) and '$ref' in item:
        if len(chain) > 24 or set(item) != {'$ref'}:
            raise OpenApiPathItemError('ambiguous_or_recursive_path_item')
        reference = item['$ref']
        if not isinstance(reference, str) or not reference or re.search(r'[\s\\\x00]', reference):
            raise OpenApiPathItemError('invalid_path_item_reference')
        parsed = urlsplit(reference)
        if parsed.scheme or parsed.netloc or parsed.query or not parsed.fragment:
            raise OpenApiPathItemError('nonlocal_path_item_reference')
        filename, pointer = unquote(parsed.path), unquote(parsed.fragment)
        if re.search(r'[\\:\x00]', filename) or Path(filename).is_absolute() or not pointer.startswith('/'):
            raise OpenApiPathItemError('invalid_path_item_reference')
        target = (current.parent / filename).resolve() if filename else current
        if not target.is_relative_to(boundary):
            raise OpenApiPathItemError('path_item_outside_source_root')
        identity = (target, pointer)
        if identity in seen:
            raise OpenApiPathItemError('recursive_path_item')
        seen.add(identity)
        document = load_document(target)
        value = document
        for part in pointer[1:].split('/'):
            if re.search(r'~(?![01])', part) or not isinstance(value, dict):
                raise OpenApiPathItemError('invalid_path_item_pointer')
            value = value.get(part.replace('~1', '/').replace('~0', '~'))
        if not isinstance(value, dict):
            raise OpenApiPathItemError('unresolved_path_item')
        item, current = value, target
        chain.append(current)
    if not isinstance(item, dict):
        raise OpenApiPathItemError('invalid_path_item')
    return item, current, tuple(dict.fromkeys(chain))

#!/usr/bin/env python3
"""Copy-on-read public projection for published message truth.

Published truth remains the immutable source of record.  This module creates
response-only copies for callers that must not render the currently unproved
HTTP/SBI generated ``param_origin`` prose.  It deliberately does not write a
sidecar, alter a source JSONL, or make any L0-credit decision.

The projection has two layers:

* exact quarantined fields are selected only through the verified HTTP/SBI
  quarantine context and its bounded lookup session;
* a canonical generated sentence that cannot be matched exactly is also
  withheld.  This is a fail-closed presentation rule for source drift and for
  a root JSONL mirror that no longer contains an exact quarantined occurrence.

Everything outside an HTTP/SBI ``ie_tree`` node's ``param_origin`` key is
copied unchanged.  In particular, ``spec`` sentinels, noncanonical prose,
``ie_dict`` values, and non-HTTP records are not projection targets.
"""
from __future__ import annotations

import copy
import hashlib
import json
import re
import threading
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
from types import MappingProxyType
from typing import Any, Iterator, Mapping, Sequence

from http_sbi_param_origin_quarantine import (
    DEFAULT_TRUTH_PATH as DEFAULT_HTTP_SBI_TRUTH_PATH,
    HttpSbiParamOriginQuarantineContext,
    HttpSbiParamOriginQuarantineError,
    build_verified_http_sbi_param_origin_quarantine_context,
    discover_http_sbi_param_origin_quarantine,
    frozen_http_sbi_param_origin_quarantine_lookup_session,
    quarantined_node_pointers_for_record_in_session,
)
from source_snapshot import SourceSnapshotChangedError


ROOT = Path(__file__).resolve().parents[2]
HTTP_SBI_PROTOCOL = "HTTP/SBI"
PUBLIC_TRUTH_PROJECTION_REVISION = "public_truth_projection/v1"
PUBLIC_TRUTH_PROJECTION_KIND = "public_truth_projection"

# ``messages.jsonl`` and ``messages_truth.jsonl`` are supported as source
# paths when a consumer reads the root mirror rather than a protocol artifact.
# They require no special path-dependent behavior: the same source-bound
# quarantine is rebuilt against the exact mirror bytes.
ROOT_TRUTH_MIRROR_PATHS = (
    ROOT / "messages.jsonl",
    ROOT / "messages_truth.jsonl",
)

_TS_RE = re.compile(r"[0-9]{2}\.[0-9]{3}")
_MISSING = object()
_CONTEXT_SEAL = object()
_CACHE_LOCK = threading.RLock()
_CONTEXT_BUILD_LOCK = threading.Lock()
_CONTEXT_CACHE: dict[tuple[str, str], "PublicTruthProjectionContext"] = {}


class PublicTruthProjectionError(RuntimeError):
    """Raised when a source-bound public projection cannot be established."""


@dataclass(frozen=True)
class PublicTruthProjectionContext:
    """Verified immutable projection state for one exact truth JSONL file.

    Instances are created by :func:`get_public_truth_projection_context` or
    :func:`build_public_truth_projection_context`.  The nested quarantine
    context verifies source bytes again at each batch-session boundary.
    """

    truth_file: str
    truth_artifact: Mapping[str, str]
    quarantine_context: HttpSbiParamOriginQuarantineContext
    projection_revision: str
    fingerprint: str
    _seal: object


@dataclass(frozen=True)
class PublicTruthProjectionSession:
    """A bounded projection session backed by a verified quarantine session."""

    context: PublicTruthProjectionContext
    quarantine_session: Any
    _seal: object


_SESSION_SEAL = object()


def _canonical_json(value: Any) -> str:
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=True, allow_nan=False)


def _sha256_text(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def _path_label(path: Path) -> str:
    resolved = path.resolve()
    try:
        return resolved.relative_to(ROOT.resolve()).as_posix()
    except ValueError:
        return str(resolved)


def _fresh_truth_artifact(path: Path) -> dict[str, str]:
    """Hash fresh source bytes rather than relying on a stale snapshot cache."""
    resolved = path.resolve()
    try:
        payload = resolved.read_bytes()
    except OSError as exc:
        raise PublicTruthProjectionError("public_truth_projection_truth_unreadable") from exc
    return {"file": _path_label(resolved), "sha256": hashlib.sha256(payload).hexdigest()}


def _resolved_truth_path(truth_path: Path | str | None) -> Path:
    return Path(truth_path) if truth_path is not None else DEFAULT_HTTP_SBI_TRUTH_PATH


def _fingerprint(*, truth_artifact: Mapping[str, str], quarantine_context: HttpSbiParamOriginQuarantineContext) -> str:
    payload = {
        "kind": PUBLIC_TRUTH_PROJECTION_KIND,
        "revision": PUBLIC_TRUTH_PROJECTION_REVISION,
        "truth_artifact": dict(truth_artifact),
        "quarantine_context_id": quarantine_context.context_id,
        "quarantine_sha256": quarantine_context.sidecar_sha256,
    }
    return "public-truth-projection:" + _sha256_text(_canonical_json(payload))


def _require_context(context: PublicTruthProjectionContext) -> None:
    if not isinstance(context, PublicTruthProjectionContext) or context._seal is not _CONTEXT_SEAL:
        raise PublicTruthProjectionError("public_truth_projection_context_invalid")
    truth_artifact = context.truth_artifact
    quarantine_context = context.quarantine_context
    if (
        not isinstance(context.truth_file, str)
        or not isinstance(truth_artifact, Mapping)
        or set(truth_artifact) != {"file", "sha256"}
        or not isinstance(truth_artifact.get("file"), str)
        or not isinstance(truth_artifact.get("sha256"), str)
        or re.fullmatch(r"[0-9a-f]{64}", str(truth_artifact.get("sha256"))) is None
        or context.projection_revision != PUBLIC_TRUTH_PROJECTION_REVISION
        or not isinstance(quarantine_context, HttpSbiParamOriginQuarantineContext)
        or dict(quarantine_context.truth_artifact) != dict(truth_artifact)
        or str(Path(context.truth_file).resolve()) != str(Path(quarantine_context.truth_file).resolve())
        or context.fingerprint
        != _fingerprint(truth_artifact=truth_artifact, quarantine_context=quarantine_context)
    ):
        raise PublicTruthProjectionError("public_truth_projection_context_invalid")


def _require_session(session: PublicTruthProjectionSession) -> None:
    if not isinstance(session, PublicTruthProjectionSession) or session._seal is not _SESSION_SEAL:
        raise PublicTruthProjectionError("public_truth_projection_session_invalid")
    _require_context(session.context)


def _build_context_for_snapshot(
    *,
    resolved_truth_path: Path,
    expected_truth_artifact: Mapping[str, str],
) -> PublicTruthProjectionContext:
    """Build the source-bound quarantine context and reject a changed source."""
    try:
        sidecar = discover_http_sbi_param_origin_quarantine(truth_path=resolved_truth_path)
        quarantine_context = build_verified_http_sbi_param_origin_quarantine_context(
            sidecar,
            truth_path=resolved_truth_path,
        )
    except (HttpSbiParamOriginQuarantineError, SourceSnapshotChangedError, OSError) as exc:
        raise PublicTruthProjectionError("public_truth_projection_quarantine_unavailable") from exc

    truth_artifact = dict(quarantine_context.truth_artifact)
    if truth_artifact != dict(expected_truth_artifact):
        raise PublicTruthProjectionError("public_truth_projection_truth_source_drift")
    frozen_truth_artifact = MappingProxyType(dict(truth_artifact))
    return PublicTruthProjectionContext(
        truth_file=quarantine_context.truth_file,
        truth_artifact=frozen_truth_artifact,
        quarantine_context=quarantine_context,
        projection_revision=PUBLIC_TRUTH_PROJECTION_REVISION,
        fingerprint=_fingerprint(truth_artifact=frozen_truth_artifact, quarantine_context=quarantine_context),
        _seal=_CONTEXT_SEAL,
    )


def get_public_truth_projection_context(
    *,
    truth_path: Path | str | None = None,
) -> PublicTruthProjectionContext:
    """Serialize acquisition so concurrent cold reads share one verified build."""
    with _CONTEXT_BUILD_LOCK:
        return _get_public_truth_projection_context(truth_path=truth_path)


def _get_public_truth_projection_context(
    *,
    truth_path: Path | str | None = None,
) -> PublicTruthProjectionContext:
    """Get a verified cached context keyed by the current full truth hash.

    The hash is read before every acquisition.  A cached context is reused only
    for byte-identical source content; a changed JSONL receives a fresh sidecar
    and quarantine context.  The nested session still validates the source at
    its opening and closing boundaries, covering changes after this function
    returns.
    """
    resolved_truth_path = _resolved_truth_path(truth_path).resolve()
    # A bounded retry absorbs a source edit between the pre-build digest and
    # the quarantine module's own frozen snapshot run.
    for _attempt in range(3):
        expected_truth_artifact = _fresh_truth_artifact(resolved_truth_path)
        cache_key = (str(resolved_truth_path), expected_truth_artifact["sha256"])
        with _CACHE_LOCK:
            cached = _CONTEXT_CACHE.get(cache_key)
        if cached is not None:
            _require_context(cached)
            return cached

        try:
            built = _build_context_for_snapshot(
                resolved_truth_path=resolved_truth_path,
                expected_truth_artifact=expected_truth_artifact,
            )
        except PublicTruthProjectionError as exc:
            current = _fresh_truth_artifact(resolved_truth_path)
            if current != expected_truth_artifact:
                continue
            raise exc

        # Do not cache a context if a source edit occurred immediately after
        # the quarantine builder completed.
        if _fresh_truth_artifact(resolved_truth_path) != expected_truth_artifact:
            continue
        with _CACHE_LOCK:
            existing = _CONTEXT_CACHE.get(cache_key)
            if existing is not None:
                _require_context(existing)
                return existing
            # Keep only the current content version for a given source path.
            stale_keys = [key for key in _CONTEXT_CACHE if key[0] == str(resolved_truth_path) and key != cache_key]
            for stale_key in stale_keys:
                del _CONTEXT_CACHE[stale_key]
            _CONTEXT_CACHE[cache_key] = built
        return built
    raise PublicTruthProjectionError("public_truth_projection_truth_source_changing")


def build_public_truth_projection_context(
    *,
    truth_path: Path | str | None = None,
) -> PublicTruthProjectionContext:
    """Build or retrieve a verified context for an exact truth artifact."""
    return get_public_truth_projection_context(truth_path=truth_path)


def clear_public_truth_projection_context_cache() -> None:
    """Clear process-local cache entries; useful for controlled application reloads."""
    with _CACHE_LOCK:
        _CONTEXT_CACHE.clear()


def public_truth_projection_metadata(
    *,
    truth_path: Path | str | None = None,
) -> dict[str, str]:
    """Return stable response metadata, including an API-ETag-safe fingerprint."""
    context = get_public_truth_projection_context(truth_path=truth_path)
    return {
        "revision": context.projection_revision,
        "fingerprint": context.fingerprint,
        "etag": context.fingerprint,
        "truth_file": str(context.truth_artifact["file"]),
        "truth_sha256": str(context.truth_artifact["sha256"]),
        "quarantine_context_id": context.quarantine_context.context_id,
        "quarantine_sha256": context.quarantine_context.sidecar_sha256,
    }


def public_truth_projection_fingerprint(
    *,
    truth_path: Path | str | None = None,
) -> str:
    """Return the unquoted projection fingerprint suitable for an HTTP ETag."""
    return get_public_truth_projection_context(truth_path=truth_path).fingerprint


@contextmanager
def frozen_public_truth_projection_session(
    context: PublicTruthProjectionContext,
) -> Iterator[PublicTruthProjectionSession]:
    """Open one checked quarantine session for a response batch.

    Do not publish projected values until this context exits successfully.  The
    nested quarantine helper rejects source drift at both batch boundaries.
    """
    _require_context(context)
    try:
        with frozen_http_sbi_param_origin_quarantine_lookup_session(context.quarantine_context) as quarantine_session:
            yield PublicTruthProjectionSession(
                context=context,
                quarantine_session=quarantine_session,
                _seal=_SESSION_SEAL,
            )
    except HttpSbiParamOriginQuarantineError as exc:
        raise PublicTruthProjectionError("public_truth_projection_truth_source_drift") from exc


def _iter_ie_tree_nodes(record: Mapping[str, Any]) -> Iterator[tuple[str, dict[str, Any]]]:
    """Yield only representable ``ie_tree`` dictionaries without normalizing data."""
    root = record.get("ie_tree")
    if not isinstance(root, list):
        return
    stack: list[tuple[list[Any], str]] = [(root, "/ie_tree")]
    while stack:
        nodes, parent_pointer = stack.pop()
        for index, raw_node in enumerate(nodes):
            pointer = f"{parent_pointer}/{index}"
            if not isinstance(raw_node, dict):
                continue
            yield pointer, raw_node
            children = raw_node.get("children")
            if isinstance(children, list):
                stack.append((children, f"{pointer}/children"))


def _is_canonical_generated_param_origin(record: Mapping[str, Any], node: Mapping[str, Any], origin: Any) -> bool:
    """Mirror the target roster's syntax check without selecting any source.

    A sentence is canonical only when its sender and field tokens match the
    local record/node fields.  Near-matches therefore remain noncanonical
    presentation data and are not removed.
    """
    if not isinstance(origin, str):
        return False
    sender = record.get("from")
    message_key = record.get("message_key")
    field_name = node.get("name")
    if (
        not isinstance(sender, str)
        or not sender
        or sender != sender.strip()
        or not isinstance(message_key, dict)
        or message_key.get("from") != sender
        or not isinstance(field_name, str)
        or not field_name
        or field_name != field_name.strip()
    ):
        return False
    prefix = f"Provided by {sender} according to TS "
    suffix = f" field {field_name}."
    if not origin.startswith(prefix) or not origin.endswith(suffix):
        return False
    middle = origin[len(prefix):len(origin) - len(suffix)]
    separator = " \u00a7"
    if middle.count(separator) != 1:
        return False
    ts, section = middle.split(separator, 1)
    return _TS_RE.fullmatch(ts) is not None and bool(section) and section == section.strip()


def _suppressed_node_pointers(
    session: PublicTruthProjectionSession,
    record: Mapping[str, Any],
) -> frozenset[str]:
    """Combine exact quarantine matches with fail-closed canonical syntax.

    The exact set is intentionally obtained through the quarantine module's
    batch helper.  A canonical generated sentence absent from that exact set is
    still unsafe to render, because it could be a stale mirror or otherwise
    untracked generated assertion.
    """
    _require_session(session)
    if record.get("protocol") != HTTP_SBI_PROTOCOL:
        return frozenset()
    exact = quarantined_node_pointers_for_record_in_session(session.quarantine_session, dict(record))
    suppressed = set(exact)
    for pointer, node in _iter_ie_tree_nodes(record):
        if _is_canonical_generated_param_origin(record, node, node.get("param_origin", _MISSING)):
            suppressed.add(pointer)
    return frozenset(suppressed)


def _project_record_in_session(record: Any, session: PublicTruthProjectionSession) -> Any:
    """Project one value while preserving the caller-owned source object."""
    _require_session(session)
    if not isinstance(record, dict) or record.get("protocol") != HTTP_SBI_PROTOCOL:
        return copy.deepcopy(record)

    suppressed = _suppressed_node_pointers(session, record)
    projected = copy.deepcopy(record)
    if not suppressed:
        return projected
    for pointer, node in _iter_ie_tree_nodes(projected):
        if pointer in suppressed:
            node.pop("param_origin", None)
    return projected


def project_public_truth_record_in_session(
    record: Any,
    session: PublicTruthProjectionSession,
) -> Any:
    """Project one record within a caller-owned checked batch session."""
    return _project_record_in_session(record, session)


def project_public_truth_record(
    record: Any,
    *,
    truth_path: Path | str | None = None,
) -> Any:
    """Return a non-mutating public projection of one truth record."""
    context = get_public_truth_projection_context(truth_path=truth_path)
    with frozen_public_truth_projection_session(context) as session:
        projected = _project_record_in_session(record, session)
    return projected


def project_public_truth_records(
    records: Sequence[Any],
    *,
    truth_path: Path | str | None = None,
) -> list[Any]:
    """Return copy-on-read public projections using one verified batch session."""
    context = get_public_truth_projection_context(truth_path=truth_path)
    with frozen_public_truth_projection_session(context) as session:
        projected = [_project_record_in_session(record, session) for record in records]
    return projected


# Short aliases make the module convenient for route-level callers while
# retaining the explicit public-truth names above for auditing and tests.
project_record = project_public_truth_record
project_records = project_public_truth_records
projection_fingerprint = public_truth_projection_fingerprint

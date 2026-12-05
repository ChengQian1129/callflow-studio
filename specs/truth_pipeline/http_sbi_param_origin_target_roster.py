#!/usr/bin/env python3
"""Frozen target-side census for published HTTP/SBI ``param_origin`` claims.

This module intentionally reads only the published truth JSONL.  It does not
load OpenAPI, sections, configuration, or any claim-evidence resolver.  The
result is therefore a complete target denominator and an explicit residual
ledger for later source-first work, not evidence and not a source selector.

``primary_ref`` is retained as opaque target data for a future drift comparison.
It is never consulted while classifying a target or choosing a source.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import re
from collections import Counter
from pathlib import Path
from typing import Any, Iterator

from source_snapshot import FileSnapshot, capture_file, frozen_source_snapshots


ROOT = Path(__file__).resolve().parents[2]
SPECS = ROOT / "specs"
HTTP_SBI_PROTOCOL = "HTTP/SBI"
SCHEMA_VERSION = 1
ROSTER_KIND = "l0_http_sbi_param_origin_target_roster"
ROSTER_CONTRACT_ID = "http_sbi_param_origin_target_roster/v1"
SCOPE_ID = "http_sbi_published_param_origin_target/v1"
TARGET_FAMILY = "param_origin"

CANDIDATE_NO_CREDIT = "candidate_no_credit"
SPEC_SENTINEL = "spec_sentinel"
NONCANONICAL = "noncanonical"
MALFORMED = "malformed"
OUT_OF_SCOPE = "out_of_scope"
_DISPOSITIONS = frozenset(
    {
        CANDIDATE_NO_CREDIT,
        SPEC_SENTINEL,
        NONCANONICAL,
        MALFORMED,
        OUT_OF_SCOPE,
    }
)
_PARSE_STATUSES = (
    "blank",
    "duplicate_json_key",
    "invalid_json",
    "invalid_json_constant",
    "numeric_out_of_range",
    "invalid_utf8",
    "non_object",
    "object",
)
_RECORD_SCOPE_STATUSES = ("in_scope", "malformed", "out_of_scope")
_TS_RE = re.compile(r"[0-9]{2}\.[0-9]{3}")
_SECTION_SIGN = "\u00a7"
_MISSING = object()
_HTTP_METHODS = frozenset({"GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "HEAD", "TRACE"})

EXACT_TOP_LEVEL_TRANSPORT = "exact_top_level_transport"
NON_TOP_LEVEL_TRANSPORT = "non_top_level_transport"
INCOMPLETE_TRANSPORT = "incomplete_transport"
MALFORMED_TRANSPORT = "malformed_transport"
_TRANSPORT_STATUSES = (
    EXACT_TOP_LEVEL_TRANSPORT,
    INCOMPLETE_TRANSPORT,
    MALFORMED_TRANSPORT,
    NON_TOP_LEVEL_TRANSPORT,
)


class HttpSbiParamOriginTargetRosterError(ValueError):
    """Raised when the frozen target roster cannot be built or replayed."""


class _DuplicateJsonKey(ValueError):
    pass


class _InvalidJsonConstant(ValueError):
    pass


class _JsonNumberOutOfRange(ValueError):
    pass


def _strict_object(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    result: dict[str, Any] = {}
    for key, value in pairs:
        if key in result:
            raise _DuplicateJsonKey(key)
        result[key] = value
    return result


def _reject_nonstandard_json_constant(value: str) -> None:
    raise _InvalidJsonConstant(value)


def _finite_json_float(value: str) -> float:
    parsed = float(value)
    if not math.isfinite(parsed):
        raise _JsonNumberOutOfRange(value)
    return parsed


def _strict_json_loads(value: str) -> Any:
    return json.loads(
        value,
        object_pairs_hook=_strict_object,
        parse_constant=_reject_nonstandard_json_constant,
        parse_float=_finite_json_float,
    )


def _canonical_json(value: Any) -> str:
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=True, allow_nan=False)


def _sha256_text(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def _sha256_bytes(value: bytes) -> str:
    return hashlib.sha256(value).hexdigest()


def _object_sha256(value: Any) -> str:
    return _sha256_text(_canonical_json(value))


def _path_label(path: Path) -> str:
    resolved = path.resolve()
    try:
        return resolved.relative_to(ROOT.resolve()).as_posix()
    except ValueError:
        return str(resolved)


def _snapshot_descriptor(snapshot: FileSnapshot) -> dict[str, str]:
    return {"file": _path_label(snapshot.path), "sha256": snapshot.sha256}


def _id(prefix: str, payload: dict[str, Any]) -> str:
    return f"{prefix}:{_object_sha256({'contract_id': ROSTER_CONTRACT_ID, **payload})}"


def _json_value_type(value: Any) -> str:
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "boolean"
    if isinstance(value, str):
        return "string"
    if isinstance(value, (int, float)):
        return "number"
    if isinstance(value, list):
        return "array"
    if isinstance(value, dict):
        return "object"
    raise HttpSbiParamOriginTargetRosterError("http_sbi_param_origin_target_value_type_unknown")


def _value_receipt(value: Any = _MISSING) -> dict[str, Any]:
    """Preserve an exact JSON value, including the distinction from absence."""
    present = value is not _MISSING
    payload = {"present": present, "value": value if present else None}
    return {
        "present": present,
        "value_type": _json_value_type(value) if present else "absent",
        "value_sha256": _object_sha256(payload),
        "value": value if present else None,
    }


def _record_slot_id(*, truth_sha256: str, truth_line: int, raw_line_sha256: str) -> str:
    return _id(
        "http-sbi-param-origin-record-slot",
        {
            "truth_sha256": truth_sha256,
            "truth_line": truth_line,
            "raw_line_sha256": raw_line_sha256,
        },
    )


def _target_id(
    *,
    truth_sha256: str,
    truth_line: int,
    raw_line_sha256: str,
    record_sha256: str,
    record_id: Any,
    node_pointer: str,
    claim_pointer: str,
    raw_origin_sha256: str,
) -> str:
    """Bind a target to physical JSONL bytes and its exact target occurrence."""
    return _id(
        "http-sbi-param-origin-target",
        {
            "truth_sha256": truth_sha256,
            "truth_line": truth_line,
            "raw_line_sha256": raw_line_sha256,
            "record_sha256": record_sha256,
            "record_id": record_id,
            "node_pointer": node_pointer,
            "claim_pointer": claim_pointer,
            "raw_origin_sha256": raw_origin_sha256,
        },
    )


def _residual(kind: str, subject: dict[str, Any], reason_codes: list[str]) -> dict[str, Any]:
    payload = {"kind": kind, "subject": subject}
    return {
        "residual_id": _id("http-sbi-param-origin-residual", payload),
        **payload,
        "reason_codes": sorted(set(reason_codes)),
    }


def _read_truth_slots(snapshot: FileSnapshot) -> list[dict[str, Any]]:
    """Materialize slots only for callers that need the full collection."""
    return list(_iter_truth_slots(snapshot))


def _iter_snapshot_lines(data: bytes) -> Iterator[bytes]:
    """Match bytes.splitlines without retaining another complete source copy."""
    start = 0
    for boundary in re.finditer(rb"\r\n|[\r\n]", data):
        yield data[start:boundary.start()]
        start = boundary.end()
    if start < len(data):
        yield data[start:]


def _iter_truth_slots(snapshot: FileSnapshot) -> Iterator[dict[str, Any]]:
    """Parse every physical slot while retaining only one decoded record."""
    for line_number, raw_bytes in enumerate(_iter_snapshot_lines(snapshot.data), start=1):
        raw_line_sha256 = _sha256_bytes(raw_bytes)
        base = {
            "truth_line": line_number,
            "raw_line_sha256": raw_line_sha256,
            "record": None,
        }
        try:
            raw_line = raw_bytes.decode("utf-8")
        except UnicodeDecodeError:
            yield {**base, "parse_status": "invalid_utf8"}
            continue
        if not raw_line.strip():
            yield {**base, "parse_status": "blank"}
            continue
        try:
            parsed = _strict_json_loads(raw_line)
        except _DuplicateJsonKey:
            yield {**base, "parse_status": "duplicate_json_key"}
            continue
        except _InvalidJsonConstant:
            yield {**base, "parse_status": "invalid_json_constant"}
            continue
        except _JsonNumberOutOfRange:
            yield {**base, "parse_status": "numeric_out_of_range"}
            continue
        except json.JSONDecodeError:
            yield {**base, "parse_status": "invalid_json"}
            continue
        if not isinstance(parsed, dict):
            yield {**base, "parse_status": "non_object"}
            continue
        yield {**base, "parse_status": "object", "record": parsed}


def _transport_value(mapping: Any, key: str) -> Any:
    return mapping.get(key, _MISSING) if isinstance(mapping, dict) else _MISSING


def _target_transport_receipt(record: dict[str, Any]) -> dict[str, Any]:
    """Freeze target-declared transport fields without selecting a source.

    The receipt deliberately preserves both record and ``message_key`` values.
    Its local consistency status can constrain a future source-first binding,
    but no status means that an OpenAPI operation has been selected or proved.
    """
    raw_http = record.get("http", _MISSING)
    raw_message_key = record.get("message_key", _MISSING)
    raw_key_http = _transport_value(raw_message_key, "http")
    method = _transport_value(raw_http, "method")
    uri_template = _transport_value(raw_http, "uri_template")
    status = _transport_value(raw_http, "status")
    operation = record.get("operation", _MISSING)
    key_method = _transport_value(raw_key_http, "method")
    key_uri_template = _transport_value(raw_key_http, "uri_template")
    key_status = _transport_value(raw_key_http, "status")
    key_operation = _transport_value(raw_message_key, "operation")

    missing: list[str] = []
    malformed: list[str] = []
    if raw_http is _MISSING:
        missing.append("target_transport_record_http_missing")
    elif not isinstance(raw_http, dict):
        malformed.append("target_transport_record_http_not_object")
    if raw_message_key is _MISSING:
        malformed.append("target_transport_message_key_missing")
    elif not isinstance(raw_message_key, dict):
        malformed.append("target_transport_message_key_not_object")
    if raw_key_http is _MISSING:
        malformed.append("target_transport_message_key_http_missing")
    elif not isinstance(raw_key_http, dict):
        malformed.append("target_transport_message_key_http_not_object")

    if method is _MISSING or method is None or method == "":
        missing.append("target_transport_method_missing")
    elif not isinstance(method, str):
        malformed.append("target_transport_method_not_string")
    elif method != method.strip().upper() or method not in _HTTP_METHODS:
        malformed.append("target_transport_method_invalid")
    if uri_template is _MISSING or uri_template is None or uri_template == "":
        missing.append("target_transport_uri_template_missing")
    elif not isinstance(uri_template, str):
        malformed.append("target_transport_uri_template_not_string")
    elif uri_template != uri_template.strip():
        malformed.append("target_transport_uri_template_invalid")
    if operation is _MISSING or operation is None or operation == "":
        missing.append("target_transport_operation_missing")
    elif not isinstance(operation, str):
        malformed.append("target_transport_operation_not_string")
    elif operation != operation.strip():
        malformed.append("target_transport_operation_invalid")

    # A complete record transport must agree literally with message_key.  When
    # both fields are absent (for status-only responses), the record remains
    # incomplete rather than being misclassified as internally inconsistent.
    if isinstance(raw_http, dict) and isinstance(raw_key_http, dict):
        for field, record_value, key_value in (
            ("method", method, key_method),
            ("uri_template", uri_template, key_uri_template),
            ("status", status, key_status),
        ):
            if record_value is not _MISSING and key_value is not _MISSING and record_value != key_value:
                malformed.append(f"target_transport_message_key_{field}_mismatch")
            elif record_value is not _MISSING and key_value is _MISSING:
                malformed.append(f"target_transport_message_key_{field}_missing")
    if operation is not _MISSING:
        if key_operation is _MISSING or key_operation is None or key_operation == "":
            malformed.append("target_transport_message_key_operation_missing")
        elif key_operation != operation:
            malformed.append("target_transport_message_key_operation_mismatch")

    if malformed:
        transport_status = MALFORMED_TRANSPORT
        reasons = malformed + missing
        literal_identity = None
    elif missing:
        transport_status = INCOMPLETE_TRANSPORT
        reasons = missing
        literal_identity = None
    else:
        assert isinstance(method, str) and isinstance(uri_template, str) and isinstance(operation, str)
        literal_identity = {
            "method": method,
            "uri_template": uri_template,
            "operation_id": operation,
        }
        if uri_template.startswith("/"):
            transport_status = EXACT_TOP_LEVEL_TRANSPORT
            reasons = []
        else:
            transport_status = NON_TOP_LEVEL_TRANSPORT
            reasons = ["target_transport_uri_template_not_top_level_path"]

    return {
        "status": transport_status,
        "reason_codes": sorted(set(reasons)),
        "source_selection": "prohibited",
        "literal_identity": literal_identity,
        "record_http": _value_receipt(raw_http),
        "record_method": _value_receipt(method),
        "record_uri_template": _value_receipt(uri_template),
        "record_status": _value_receipt(status),
        "record_operation": _value_receipt(operation),
        "message_key_http": _value_receipt(raw_key_http),
        "message_key_method": _value_receipt(key_method),
        "message_key_uri_template": _value_receipt(key_uri_template),
        "message_key_status": _value_receipt(key_status),
        "message_key_operation": _value_receipt(key_operation),
    }


def _record_slot(
    *,
    raw: dict[str, Any],
    truth_sha256: str,
) -> dict[str, Any]:
    record = raw["record"]
    parse_status = str(raw["parse_status"])
    record_sha256 = _object_sha256(record) if isinstance(record, dict) else None
    record_id = record.get("id") if isinstance(record, dict) else None
    protocol = record.get("protocol") if isinstance(record, dict) else None
    slot = {
        "record_slot_id": _record_slot_id(
            truth_sha256=truth_sha256,
            truth_line=int(raw["truth_line"]),
            raw_line_sha256=str(raw["raw_line_sha256"]),
        ),
        "truth_line": raw["truth_line"],
        "raw_line_sha256": raw["raw_line_sha256"],
        "parse_status": parse_status,
        "record_sha256": record_sha256,
        "record_id": record_id,
        "protocol": protocol,
        "scope_status": "malformed",
        "reason_codes": [],
        "primary_ref_for_later_drift": _value_receipt(
            record.get("primary_ref", _MISSING) if isinstance(record, dict) else _MISSING
        ),
        "target_transport_receipt": None,
        "tree_node_slot_count": 0,
        "param_origin_target_count": 0,
        "unrepresentable_tree_node_slot_count": 0,
    }
    if parse_status != "object":
        slot["reason_codes"] = [f"truth_record_{parse_status}"]
    elif protocol != HTTP_SBI_PROTOCOL:
        slot["scope_status"] = "out_of_scope"
        slot["reason_codes"] = ["truth_record_protocol_outside_http_sbi_scope"]
    else:
        slot["scope_status"] = "in_scope"
        slot["target_transport_receipt"] = _target_transport_receipt(record)
    return slot


def _node_shape(node: dict[str, Any]) -> tuple[str, list[Any] | None]:
    children = node.get("children", _MISSING)
    if children is _MISSING:
        return "leaf", None
    if isinstance(children, list):
        return ("container", children) if children else ("leaf", children)
    return "malformed_children", None


def _canonical_generated_origin(
    *,
    record: dict[str, Any],
    node: dict[str, Any],
    origin: str,
) -> tuple[dict[str, str] | None, list[str]]:
    """Validate target-local generated syntax without consulting a source.

    The parsed TS and section are merely fields asserted by published prose.  In
    particular, they are not compared with ``primary_ref`` here: that would make
    target classification depend on a generated provenance field rather than a
    later source-first drift check.
    """
    sender = record.get("from")
    message_key = record.get("message_key")
    field_name = node.get("name")
    reasons: list[str] = []
    if not isinstance(sender, str) or not sender or sender != sender.strip():
        reasons.append("param_origin_record_sender_invalid")
    if not isinstance(message_key, dict):
        reasons.append("param_origin_message_key_not_object")
    elif message_key.get("from") != sender:
        reasons.append("param_origin_message_key_sender_mismatch")
    if not isinstance(field_name, str) or not field_name or field_name != field_name.strip():
        reasons.append("param_origin_node_name_invalid")
    if reasons:
        return None, reasons

    assert isinstance(sender, str) and isinstance(field_name, str)
    prefix = f"Provided by {sender} according to TS "
    suffix = f" field {field_name}."
    if not origin.startswith(prefix) or not origin.endswith(suffix):
        return None, ["param_origin_generated_sentence_template_mismatch"]
    middle = origin[len(prefix):len(origin) - len(suffix)]
    separator = f" {_SECTION_SIGN}"
    if middle.count(separator) != 1:
        return None, ["param_origin_generated_sentence_source_separator_invalid"]
    ts, section = middle.split(separator, 1)
    if _TS_RE.fullmatch(ts) is None:
        return None, ["param_origin_generated_sentence_ts_invalid"]
    if not section or section != section.strip():
        return None, ["param_origin_generated_sentence_section_invalid"]
    return {
        "sender": sender,
        "ts": ts,
        "section": section,
        "field_name": field_name,
    }, []


def _target_classification(
    *,
    record: dict[str, Any],
    node: dict[str, Any],
    node_shape: str,
    origin: Any,
    origin_present: bool,
) -> tuple[str, list[str], dict[str, str] | None]:
    if node_shape == "container":
        return OUT_OF_SCOPE, ["param_origin_internal_container_out_of_scope"], None
    if node_shape == "malformed_children":
        return MALFORMED, ["param_origin_node_children_not_list"], None
    if not origin_present:
        return MALFORMED, ["param_origin_value_missing"], None
    if not isinstance(origin, str):
        return MALFORMED, ["param_origin_value_not_string"], None
    if not origin:
        return MALFORMED, ["param_origin_value_empty"], None
    if origin == "spec":
        return SPEC_SENTINEL, ["param_origin_spec_sentinel_unresolved"], None
    assertion, reasons = _canonical_generated_origin(record=record, node=node, origin=origin)
    if assertion is None:
        return NONCANONICAL, reasons, None
    return CANDIDATE_NO_CREDIT, ["param_origin_source_binding_not_attempted"], assertion


def _target(
    *,
    record_slot: dict[str, Any],
    truth_sha256: str,
    record: dict[str, Any],
    node: dict[str, Any],
    node_pointer: str,
    node_shape: str,
) -> dict[str, Any]:
    origin_present = "param_origin" in node
    raw_origin = node.get("param_origin", _MISSING)
    origin_receipt = _value_receipt(raw_origin)
    claim_pointer = f"{node_pointer}/param_origin"
    disposition, reasons, assertion = _target_classification(
        record=record,
        node=node,
        node_shape=node_shape,
        origin=None if raw_origin is _MISSING else raw_origin,
        origin_present=origin_present,
    )
    record_sha256 = record_slot.get("record_sha256")
    if not isinstance(record_sha256, str):
        raise HttpSbiParamOriginTargetRosterError("http_sbi_param_origin_target_record_hash_missing")
    target_id = _target_id(
        truth_sha256=truth_sha256,
        truth_line=int(record_slot["truth_line"]),
        raw_line_sha256=str(record_slot["raw_line_sha256"]),
        record_sha256=record_sha256,
        record_id=record_slot.get("record_id"),
        node_pointer=node_pointer,
        claim_pointer=claim_pointer,
        raw_origin_sha256=str(origin_receipt["value_sha256"]),
    )
    return {
        "target_param_origin_id": target_id,
        "target_family": TARGET_FAMILY,
        "record_slot_id": record_slot["record_slot_id"],
        "truth_line": record_slot["truth_line"],
        "record_id": record_slot.get("record_id"),
        "record_sha256": record_sha256,
        "raw_record_sha256": record_slot["raw_line_sha256"],
        "node_pointer": node_pointer,
        "claim_pointer": claim_pointer,
        "node_snapshot_sha256": _object_sha256(node),
        "node_shape": node_shape,
        "node_name": node.get("name"),
        "node_ref": node.get("$ref"),
        "raw_origin_sha256": origin_receipt["value_sha256"],
        "raw_origin": origin_receipt,
        "assertion": assertion,
        "assertion_sha256": _object_sha256(assertion) if assertion is not None else None,
        "disposition": disposition,
        "reason_codes": sorted(set(reasons)),
        "credit_eligible": False,
    }


def _discover_in_scope_record(
    *,
    record_slot: dict[str, Any],
    record: dict[str, Any],
    truth_sha256: str,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    targets: list[dict[str, Any]] = []
    residuals: list[dict[str, Any]] = []
    root = record.get("ie_tree", _MISSING)
    if root is _MISSING:
        reason = "param_origin_ie_tree_missing"
        record_slot["reason_codes"] = [reason]
        residuals.append(_residual("param_origin_record_tree_open", {"record_slot_id": record_slot["record_slot_id"]}, [reason]))
        return targets, residuals
    if not isinstance(root, list):
        reason = "param_origin_ie_tree_not_list"
        record_slot["reason_codes"] = [reason]
        residuals.append(_residual("param_origin_record_tree_open", {"record_slot_id": record_slot["record_slot_id"]}, [reason]))
        return targets, residuals
    if not root:
        reason = "param_origin_ie_tree_empty"
        record_slot["reason_codes"] = [reason]
        residuals.append(_residual("param_origin_record_tree_open", {"record_slot_id": record_slot["record_slot_id"]}, [reason]))
        return targets, residuals

    stack: list[tuple[list[Any], str]] = [(root, "/ie_tree")]
    while stack:
        nodes, parent_pointer = stack.pop()
        for index, raw_node in enumerate(nodes):
            node_pointer = f"{parent_pointer}/{index}"
            record_slot["tree_node_slot_count"] += 1
            if not isinstance(raw_node, dict):
                record_slot["unrepresentable_tree_node_slot_count"] += 1
                residuals.append(
                    _residual(
                        "param_origin_node_slot_unrepresentable",
                        {
                            "record_slot_id": record_slot["record_slot_id"],
                            "node_pointer": node_pointer,
                        },
                        ["param_origin_ie_tree_node_not_object"],
                    )
                )
                continue
            shape, children = _node_shape(raw_node)
            target = _target(
                record_slot=record_slot,
                truth_sha256=truth_sha256,
                record=record,
                node=raw_node,
                node_pointer=node_pointer,
                node_shape=shape,
            )
            targets.append(target)
            record_slot["param_origin_target_count"] += 1
            if target["disposition"] != CANDIDATE_NO_CREDIT:
                residuals.append(
                    _residual(
                        "param_origin_target_open",
                        {
                            "target_param_origin_id": target["target_param_origin_id"],
                            "disposition": target["disposition"],
                        },
                        list(target["reason_codes"]) or [str(target["disposition"])],
                    )
                )
            if children:
                stack.append((children, f"{node_pointer}/children"))
    return targets, residuals


def _disposition_counts(items: list[dict[str, Any]]) -> dict[str, int]:
    values = Counter(str(item.get("disposition")) for item in items)
    if set(values) - _DISPOSITIONS:
        raise HttpSbiParamOriginTargetRosterError("http_sbi_param_origin_target_disposition_unknown")
    return {disposition: int(values.get(disposition, 0)) for disposition in sorted(_DISPOSITIONS)}


def _fixed_counter(items: list[dict[str, Any]], key: str, allowed: tuple[str, ...], error: str) -> dict[str, int]:
    values = Counter(str(item.get(key)) for item in items)
    if set(values) - set(allowed):
        raise HttpSbiParamOriginTargetRosterError(error)
    return {value: int(values.get(value, 0)) for value in allowed}


def _transport_status_counts(receipts: list[dict[str, Any]]) -> dict[str, int]:
    values = Counter(str(receipt.get("status")) for receipt in receipts)
    if set(values) - set(_TRANSPORT_STATUSES):
        raise HttpSbiParamOriginTargetRosterError("http_sbi_param_origin_target_transport_status_unknown")
    return {status: int(values.get(status, 0)) for status in _TRANSPORT_STATUSES}


def _validate_roster_conservation(roster: dict[str, Any]) -> None:
    record_slots = roster.get("record_slots")
    targets = roster.get("param_origin_target_dispositions")
    residuals = roster.get("residuals")
    counts = roster.get("counts")
    truth_artifact = roster.get("truth_artifact")
    if not isinstance(record_slots, list) or not isinstance(targets, list) or not isinstance(residuals, list) or not isinstance(counts, dict):
        raise HttpSbiParamOriginTargetRosterError("http_sbi_param_origin_target_roster_lists_invalid")
    if counts.get("truth_record_slot_count") != len(record_slots):
        raise HttpSbiParamOriginTargetRosterError("http_sbi_param_origin_target_record_slot_conservation_failed")
    if counts.get("param_origin_target_count") != len(targets):
        raise HttpSbiParamOriginTargetRosterError("http_sbi_param_origin_target_count_conservation_failed")
    if counts.get("param_origin_target_disposition_count") != len(targets):
        raise HttpSbiParamOriginTargetRosterError("http_sbi_param_origin_target_disposition_conservation_failed")
    if counts.get("residual_count") != len(residuals):
        raise HttpSbiParamOriginTargetRosterError("http_sbi_param_origin_target_residual_conservation_failed")
    if counts.get("record_parse_status_counts") != _fixed_counter(
        record_slots,
        "parse_status",
        _PARSE_STATUSES,
        "http_sbi_param_origin_target_parse_status_unknown",
    ):
        raise HttpSbiParamOriginTargetRosterError("http_sbi_param_origin_target_parse_status_conservation_failed")
    if counts.get("record_scope_status_counts") != _fixed_counter(
        record_slots,
        "scope_status",
        _RECORD_SCOPE_STATUSES,
        "http_sbi_param_origin_target_scope_status_unknown",
    ):
        raise HttpSbiParamOriginTargetRosterError("http_sbi_param_origin_target_scope_status_conservation_failed")
    if counts.get("param_origin_target_disposition_counts") != _disposition_counts(targets):
        raise HttpSbiParamOriginTargetRosterError("http_sbi_param_origin_target_partition_failed")
    if sum(int(value) for value in counts["param_origin_target_disposition_counts"].values()) != len(targets):
        raise HttpSbiParamOriginTargetRosterError("http_sbi_param_origin_target_partition_sum_failed")

    record_ids = [item.get("record_slot_id") for item in record_slots]
    target_ids = [item.get("target_param_origin_id") for item in targets]
    residual_ids = [item.get("residual_id") for item in residuals]
    if (
        any(not isinstance(value, str) or not value for value in record_ids)
        or len(record_ids) != len(set(record_ids))
        or any(not isinstance(value, str) or not value for value in target_ids)
        or len(target_ids) != len(set(target_ids))
        or any(not isinstance(value, str) or not value for value in residual_ids)
        or len(residual_ids) != len(set(residual_ids))
    ):
        raise HttpSbiParamOriginTargetRosterError("http_sbi_param_origin_target_identity_not_unique")
    in_scope_record_ids = {
        item["record_slot_id"]
        for item in record_slots
        if item.get("scope_status") == "in_scope"
    }
    records_by_slot_id = {str(item["record_slot_id"]): item for item in record_slots}
    truth_sha256 = truth_artifact.get("sha256") if isinstance(truth_artifact, dict) else None
    if not isinstance(truth_sha256, str) or len(truth_sha256) != 64:
        raise HttpSbiParamOriginTargetRosterError("http_sbi_param_origin_target_truth_identity_invalid")
    if any(item.get("record_slot_id") not in in_scope_record_ids for item in targets):
        raise HttpSbiParamOriginTargetRosterError("http_sbi_param_origin_target_record_link_invalid")
    if any(
        item.get("claim_pointer") != f"{item.get('node_pointer')}/param_origin"
        or item.get("target_family") != TARGET_FAMILY
        or item.get("credit_eligible") is not False
        for item in targets
    ):
        raise HttpSbiParamOriginTargetRosterError("http_sbi_param_origin_target_shape_invalid")
    if any(item.get("credit_eligible") is not False for item in targets):
        raise HttpSbiParamOriginTargetRosterError("http_sbi_param_origin_target_credit_flag_invalid")
    for target in targets:
        record_slot = records_by_slot_id.get(str(target.get("record_slot_id")))
        raw_origin = target.get("raw_origin")
        if (
            record_slot is None
            or target.get("record_sha256") != record_slot.get("record_sha256")
            or target.get("raw_record_sha256") != record_slot.get("raw_line_sha256")
            or not isinstance(raw_origin, dict)
            or target.get("raw_origin_sha256") != raw_origin.get("value_sha256")
        ):
            raise HttpSbiParamOriginTargetRosterError("http_sbi_param_origin_target_binding_fields_invalid")
        expected_id = _target_id(
            truth_sha256=truth_sha256,
            truth_line=int(record_slot["truth_line"]),
            raw_line_sha256=str(record_slot["raw_line_sha256"]),
            record_sha256=str(record_slot["record_sha256"]),
            record_id=record_slot.get("record_id"),
            node_pointer=str(target.get("node_pointer")),
            claim_pointer=str(target.get("claim_pointer")),
            raw_origin_sha256=str(target.get("raw_origin_sha256")),
        )
        if target.get("target_param_origin_id") != expected_id:
            raise HttpSbiParamOriginTargetRosterError("http_sbi_param_origin_target_identity_binding_invalid")
    if counts.get("http_sbi_tree_node_slot_count") != sum(
        int(item.get("tree_node_slot_count", -1)) for item in record_slots
    ):
        raise HttpSbiParamOriginTargetRosterError("http_sbi_param_origin_target_tree_slot_conservation_failed")
    if counts.get("unrepresentable_tree_node_slot_count") != sum(
        int(item.get("unrepresentable_tree_node_slot_count", -1)) for item in record_slots
    ):
        raise HttpSbiParamOriginTargetRosterError("http_sbi_param_origin_target_unrepresentable_slot_conservation_failed")
    if counts.get("param_origin_target_count") != sum(
        int(item.get("param_origin_target_count", -1)) for item in record_slots
    ):
        raise HttpSbiParamOriginTargetRosterError("http_sbi_param_origin_target_record_target_conservation_failed")
    if counts["http_sbi_tree_node_slot_count"] != (
        counts["param_origin_target_count"] + counts["unrepresentable_tree_node_slot_count"]
    ):
        raise HttpSbiParamOriginTargetRosterError("http_sbi_param_origin_target_node_partition_failed")
    if counts.get("in_scope_http_record_count") != len(in_scope_record_ids):
        raise HttpSbiParamOriginTargetRosterError("http_sbi_param_origin_target_in_scope_record_conservation_failed")
    transport_receipts = [
        item.get("target_transport_receipt")
        for item in record_slots
        if item.get("scope_status") == "in_scope"
    ]
    if any(not isinstance(receipt, dict) for receipt in transport_receipts):
        raise HttpSbiParamOriginTargetRosterError("http_sbi_param_origin_target_transport_receipt_missing")
    typed_receipts = [receipt for receipt in transport_receipts if isinstance(receipt, dict)]
    if counts.get("target_transport_receipt_count") != len(typed_receipts):
        raise HttpSbiParamOriginTargetRosterError("http_sbi_param_origin_target_transport_receipt_conservation_failed")
    if counts.get("target_transport_status_counts") != _transport_status_counts(typed_receipts):
        raise HttpSbiParamOriginTargetRosterError("http_sbi_param_origin_target_transport_status_conservation_failed")
    for receipt in typed_receipts:
        status = receipt.get("status")
        identity = receipt.get("literal_identity")
        if receipt.get("source_selection") != "prohibited":
            raise HttpSbiParamOriginTargetRosterError("http_sbi_param_origin_target_transport_selection_flag_invalid")
        if status in {EXACT_TOP_LEVEL_TRANSPORT, NON_TOP_LEVEL_TRANSPORT}:
            if (
                not isinstance(identity, dict)
                or identity.get("method") != receipt.get("record_method", {}).get("value")
                or identity.get("uri_template") != receipt.get("record_uri_template", {}).get("value")
                or identity.get("operation_id") != receipt.get("record_operation", {}).get("value")
            ):
                raise HttpSbiParamOriginTargetRosterError("http_sbi_param_origin_target_transport_identity_invalid")
        elif identity is not None:
            raise HttpSbiParamOriginTargetRosterError("http_sbi_param_origin_target_transport_incomplete_identity_present")


def discover_http_sbi_param_origin_target_roster(*, truth_path: Path | None = None) -> dict[str, Any]:
    """Build every HTTP/SBI target-side ``param_origin`` disposition.

    This function has no config argument by design.  A source inventory and a
    source-to-target binding are separate artifacts; accepting source input here
    would blur that boundary.
    """
    resolved_truth_path = (
        Path(truth_path)
        if truth_path is not None
        else SPECS / "output" / "HTTP-SBI" / "messages_truth.jsonl"
    )
    with frozen_source_snapshots():
        try:
            truth_snapshot = capture_file(resolved_truth_path)
        except OSError as exc:
            raise HttpSbiParamOriginTargetRosterError("http_sbi_param_origin_target_truth_unreadable") from exc
        module_snapshot = capture_file(Path(__file__))
        raw_slots = _iter_truth_slots(truth_snapshot)
        record_slots: list[dict[str, Any]] = []
        targets: list[dict[str, Any]] = []
        residuals: list[dict[str, Any]] = []

        for raw in raw_slots:
            record_slot = _record_slot(raw=raw, truth_sha256=truth_snapshot.sha256)
            record_slots.append(record_slot)
            record = raw.get("record")
            if record_slot["scope_status"] != "in_scope":
                residuals.append(
                    _residual(
                        "param_origin_record_slot_open",
                        {"record_slot_id": record_slot["record_slot_id"]},
                        list(record_slot["reason_codes"]),
                    )
                )
                continue
            if not isinstance(record, dict):
                raise HttpSbiParamOriginTargetRosterError("http_sbi_param_origin_target_in_scope_record_not_object")
            record_targets, record_residuals = _discover_in_scope_record(
                record_slot=record_slot,
                record=record,
                truth_sha256=truth_snapshot.sha256,
            )
            targets.extend(record_targets)
            residuals.extend(record_residuals)

        record_slots.sort(key=lambda item: int(item["truth_line"]))
        targets.sort(key=lambda item: str(item["target_param_origin_id"]))
        residuals.sort(key=lambda item: str(item["residual_id"]))
        parse_counts = _fixed_counter(
            record_slots,
            "parse_status",
            _PARSE_STATUSES,
            "http_sbi_param_origin_target_parse_status_unknown",
        )
        scope_counts = _fixed_counter(
            record_slots,
            "scope_status",
            _RECORD_SCOPE_STATUSES,
            "http_sbi_param_origin_target_scope_status_unknown",
        )
        disposition_counts = _disposition_counts(targets)
        transport_receipts = [
            item["target_transport_receipt"]
            for item in record_slots
            if item["scope_status"] == "in_scope" and isinstance(item["target_transport_receipt"], dict)
        ]
        transport_status_counts = _transport_status_counts(transport_receipts)
        counts = {
            "truth_record_slot_count": len(record_slots),
            "record_parse_status_counts": parse_counts,
            "record_scope_status_counts": scope_counts,
            "in_scope_http_record_count": scope_counts["in_scope"],
            "target_transport_receipt_count": len(transport_receipts),
            "target_transport_status_counts": transport_status_counts,
            "http_sbi_tree_node_slot_count": sum(int(item["tree_node_slot_count"]) for item in record_slots),
            "unrepresentable_tree_node_slot_count": sum(
                int(item["unrepresentable_tree_node_slot_count"]) for item in record_slots
            ),
            "param_origin_target_count": len(targets),
            "param_origin_target_disposition_count": len(targets),
            "param_origin_target_disposition_counts": disposition_counts,
            "candidate_no_credit_target_count": disposition_counts[CANDIDATE_NO_CREDIT],
            "spec_sentinel_target_count": disposition_counts[SPEC_SENTINEL],
            "noncanonical_target_count": disposition_counts[NONCANONICAL],
            "malformed_target_count": disposition_counts[MALFORMED],
            "out_of_scope_target_count": disposition_counts[OUT_OF_SCOPE],
            "residual_count": len(residuals),
        }
        roster = {
            "schema_version": SCHEMA_VERSION,
            "kind": ROSTER_KIND,
            "contract_id": ROSTER_CONTRACT_ID,
            "protocol": HTTP_SBI_PROTOCOL,
            "status": "diagnostic_noncredit",
            "semantic_proof_credit": False,
            "global_l0_completion_eligible": False,
            "scope": {
                "scope_id": SCOPE_ID,
                "coverage_status": "complete_published_target_census_only",
                "target_family": TARGET_FAMILY,
                "source_selection": "prohibited",
                "primary_ref_handling": "opaque_target_data_for_later_drift_comparison_only",
                "included": ["raw_jsonl_record_slots", "ie_tree_param_origin_slots"],
                "excluded": ["ie_description", "source_inventory", "source_target_binding", "ledger_credit"],
            },
            "truth_artifact": _snapshot_descriptor(truth_snapshot),
            "registry_contract": {"module": _snapshot_descriptor(module_snapshot)},
            "record_slots": record_slots,
            "param_origin_target_dispositions": targets,
            "residuals": residuals,
            "counts": counts,
        }
        _validate_roster_conservation(roster)
        return roster


def verify_http_sbi_param_origin_target_roster(
    roster: dict[str, Any],
    *,
    truth_path: Path | None = None,
) -> dict[str, Any]:
    """Rebuild the target roster from current frozen JSONL bytes exactly."""
    rebuilt = discover_http_sbi_param_origin_target_roster(truth_path=truth_path)
    if _canonical_json(roster) != _canonical_json(rebuilt):
        raise HttpSbiParamOriginTargetRosterError(
            "http_sbi_param_origin_target_roster_does_not_exactly_rebuild"
        )
    return {
        "status": "verified_diagnostic_noncredit",
        "roster_sha256": _object_sha256(rebuilt),
        "credit_eligible": False,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Build or verify HTTP/SBI param_origin target roster")
    parser.add_argument("--truth-path", type=Path)
    parser.add_argument("--verify", action="store_true")
    args = parser.parse_args()
    roster = discover_http_sbi_param_origin_target_roster(truth_path=args.truth_path)
    output: dict[str, Any] = roster
    if args.verify:
        output = verify_http_sbi_param_origin_target_roster(roster, truth_path=args.truth_path)
    print(json.dumps(output, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

#!/usr/bin/env python3
"""Frozen quarantine sidecar for generated HTTP/SBI ``param_origin`` claims.

This is deliberately a non-credit projection of the target roster.  It keeps
the generated-claim identities addressable while their actor/origin premise
remains unproven, but redacts rendered claim prose from persisted output.  The
sidecar never selects a source, does not alter published truth, and is valid
only for the exact current truth bytes from which it was rebuilt.
"""
from __future__ import annotations

import argparse
import copy
import hashlib
import json
import re
from collections import Counter
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
from types import MappingProxyType
from typing import Any, Iterator, Mapping

from http_sbi_param_origin_target_roster import (
    CANDIDATE_NO_CREDIT,
    ROSTER_CONTRACT_ID as TARGET_ROSTER_CONTRACT_ID,
    discover_http_sbi_param_origin_target_roster,
)
from source_snapshot import FileSnapshot, capture_file, frozen_source_snapshots


ROOT = Path(__file__).resolve().parents[2]
SPECS = ROOT / "specs"
HTTP_SBI_PROTOCOL = "HTTP/SBI"
SCHEMA_VERSION = 1
QUARANTINE_KIND = "l0_http_sbi_generated_param_origin_quarantine"
QUARANTINE_CONTRACT_ID = "http_sbi_generated_param_origin_quarantine/v1"
QUARANTINE_STATUS = "quarantined_unproven_generated_param_origin"
TARGET_DISPOSITION = CANDIDATE_NO_CREDIT
DEFAULT_TRUTH_PATH = SPECS / "output" / "HTTP-SBI" / "messages_truth.jsonl"
_QUARANTINE_REASON = "generated_param_origin_actor_or_production_premise_unproven"
_LIST_INDEX = re.compile(r"0|[1-9][0-9]*")
_MISSING = object()


class HttpSbiParamOriginQuarantineError(ValueError):
    """Raised when the non-credit quarantine sidecar is not current or sound."""


_CONTEXT_SEAL = object()
_LookupKey = tuple[str, str, str, str]
_LineLookupKey = tuple[str, str, str, str, int]


@dataclass(frozen=True)
class HttpSbiParamOriginQuarantineContext:
    """Verified immutable O(1) lookup index for one exact truth snapshot.

    Construct this only through ``build_verified_http_sbi_param_origin_quarantine_context``.
    Single lookups re-hash the current truth file and fail closed on drift.
    Bulk lookups use the verified session API, which checks at its frozen-run
    boundaries while every lookup remains O(1).
    """

    truth_file: str
    truth_artifact: Mapping[str, str]
    sidecar_sha256: str
    context_id: str
    lookup_index: Mapping[_LookupKey, Mapping[str, Any]]
    truth_line_lookup_index: Mapping[_LineLookupKey, Mapping[str, Any]]
    _seal: object


@dataclass
class _LookupSessionState:
    active: bool = True


@dataclass(frozen=True)
class HttpSbiParamOriginQuarantineLookupSession:
    """A bounded O(1) lookup session tied to one verified context."""

    context: HttpSbiParamOriginQuarantineContext
    truth_sha256: str
    _state: _LookupSessionState
    _seal: object


_SESSION_SEAL = object()


def _canonical_json(value: Any) -> str:
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=True, allow_nan=False)


def _sha256_text(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def _object_sha256(value: Any) -> str:
    return _sha256_text(_canonical_json(value))


def _is_sha256(value: Any) -> bool:
    return isinstance(value, str) and re.fullmatch(r"[0-9a-f]{64}", value) is not None


def _path_label(path: Path) -> str:
    resolved = path.resolve()
    try:
        return resolved.relative_to(ROOT.resolve()).as_posix()
    except ValueError:
        return str(resolved)


def _snapshot_descriptor(snapshot: FileSnapshot) -> dict[str, str]:
    return {"file": _path_label(snapshot.path), "sha256": snapshot.sha256}


def _id(prefix: str, payload: dict[str, Any]) -> str:
    return f"{prefix}:{_object_sha256({'contract_id': QUARANTINE_CONTRACT_ID, **payload})}"


def _resolved_truth_path(truth_path: Path | None) -> Path:
    return Path(truth_path) if truth_path is not None else DEFAULT_TRUTH_PATH


def _target_roster_receipt(roster: dict[str, Any]) -> dict[str, Any]:
    truth_artifact = roster.get("truth_artifact")
    counts = roster.get("counts")
    if not isinstance(truth_artifact, dict) or not isinstance(counts, dict):
        raise HttpSbiParamOriginQuarantineError("http_sbi_param_origin_quarantine_target_roster_shape_invalid")
    return {
        "kind": roster.get("kind"),
        "contract_id": roster.get("contract_id"),
        "sha256": _object_sha256(roster),
        "truth_artifact": copy.deepcopy(truth_artifact),
        "candidate_no_credit_target_count": counts.get("candidate_no_credit_target_count"),
    }


def _expected_target_id(*, truth_sha256: str, claim: dict[str, Any]) -> str:
    """Recompute the target identity carried forward from the target roster."""
    payload = {
        "truth_sha256": truth_sha256,
        "truth_line": claim.get("truth_line"),
        "raw_line_sha256": claim.get("raw_record_sha256"),
        "record_sha256": claim.get("record_sha256"),
        "record_id": claim.get("record_id"),
        "node_pointer": claim.get("node_pointer"),
        "claim_pointer": claim.get("claim_pointer"),
        "raw_origin_sha256": claim.get("raw_origin_sha256"),
    }
    return "http-sbi-param-origin-target:" + _object_sha256(
        {"contract_id": TARGET_ROSTER_CONTRACT_ID, **payload}
    )


def _quarantine_id(*, truth_sha256: str, claim: dict[str, Any]) -> str:
    """Bind a quarantine entry to current truth bytes and its target identity."""
    return _id(
        "http-sbi-param-origin-quarantine",
        {
            "truth_sha256": truth_sha256,
            "target_param_origin_id": claim.get("target_param_origin_id"),
            "record_slot_id": claim.get("record_slot_id"),
            "truth_line": claim.get("truth_line"),
            "raw_record_sha256": claim.get("raw_record_sha256"),
            "record_sha256": claim.get("record_sha256"),
            "node_pointer": claim.get("node_pointer"),
            "claim_pointer": claim.get("claim_pointer"),
            "raw_origin_sha256": claim.get("raw_origin_sha256"),
        },
    )


def _require_candidate_shape(target: dict[str, Any], *, truth_sha256: str) -> None:
    raw_origin = target.get("raw_origin")
    assertion = target.get("assertion")
    if (
        target.get("disposition") != TARGET_DISPOSITION
        or target.get("credit_eligible") is not False
        or not isinstance(target.get("target_param_origin_id"), str)
        or not isinstance(target.get("record_slot_id"), str)
        or not isinstance(target.get("truth_line"), int)
        or isinstance(target.get("truth_line"), bool)
        or int(target.get("truth_line", 0)) < 1
        or not _is_sha256(target.get("record_sha256"))
        or not _is_sha256(target.get("raw_record_sha256"))
        or not isinstance(target.get("node_pointer"), str)
        or target.get("claim_pointer") != f"{target.get('node_pointer')}/param_origin"
        or not _is_sha256(target.get("node_snapshot_sha256"))
        or not _is_sha256(target.get("raw_origin_sha256"))
        or not isinstance(raw_origin, dict)
        or raw_origin.get("present") is not True
        or raw_origin.get("value_type") != "string"
        or not isinstance(raw_origin.get("value"), str)
        or raw_origin.get("value_sha256") != target.get("raw_origin_sha256")
        or not isinstance(assertion, dict)
        or target.get("assertion_sha256") != _object_sha256(assertion)
        or target.get("target_param_origin_id") != _expected_target_id(truth_sha256=truth_sha256, claim=target)
    ):
        raise HttpSbiParamOriginQuarantineError("http_sbi_param_origin_quarantine_candidate_shape_invalid")


def _quarantine_claim(target: dict[str, Any], *, truth_sha256: str) -> dict[str, Any]:
    _require_candidate_shape(target, truth_sha256=truth_sha256)
    raw_origin = target["raw_origin"]
    claim = {
        "target_param_origin_id": target["target_param_origin_id"],
        "record_slot_id": target["record_slot_id"],
        "truth_line": target["truth_line"],
        "record_id": copy.deepcopy(target.get("record_id")),
        "record_sha256": target["record_sha256"],
        "raw_record_sha256": target["raw_record_sha256"],
        "node_pointer": target["node_pointer"],
        "claim_pointer": target["claim_pointer"],
        "node_snapshot_sha256": target["node_snapshot_sha256"],
        "raw_origin_sha256": target["raw_origin_sha256"],
        # Retain only hashes and type receipts.  The generated sentence and
        # its parsed actor/section assertion must not become presentation data.
        "raw_origin_receipt": {
            "present": raw_origin["present"],
            "value_type": raw_origin["value_type"],
            "value_sha256": raw_origin["value_sha256"],
        },
        "assertion_sha256": target["assertion_sha256"],
        "target_disposition": TARGET_DISPOSITION,
        "status": QUARANTINE_STATUS,
        "reason_codes": [_QUARANTINE_REASON],
        "credit_eligible": False,
    }
    claim["quarantine_id"] = _quarantine_id(truth_sha256=truth_sha256, claim=claim)
    return claim


def _fixed_disposition_counts(targets: list[dict[str, Any]]) -> dict[str, int]:
    values = Counter(str(target.get("disposition")) for target in targets)
    return {disposition: int(values[disposition]) for disposition in sorted(values)}


def _validate_quarantine_conservation(sidecar: dict[str, Any]) -> None:
    """Validate all local identities before an exact rebuild comparison."""
    if not isinstance(sidecar, dict):
        raise HttpSbiParamOriginQuarantineError("http_sbi_param_origin_quarantine_sidecar_not_object")
    claims = sidecar.get("quarantined_claims")
    counts = sidecar.get("counts")
    truth_artifact = sidecar.get("truth_artifact")
    roster_receipt = sidecar.get("target_roster_receipt")
    if not isinstance(claims, list) or not isinstance(counts, dict):
        raise HttpSbiParamOriginQuarantineError("http_sbi_param_origin_quarantine_lists_invalid")
    if not isinstance(truth_artifact, dict) or not isinstance(roster_receipt, dict):
        raise HttpSbiParamOriginQuarantineError("http_sbi_param_origin_quarantine_receipt_invalid")
    truth_sha256 = truth_artifact.get("sha256")
    if not _is_sha256(truth_sha256):
        raise HttpSbiParamOriginQuarantineError("http_sbi_param_origin_quarantine_truth_identity_invalid")
    if sidecar.get("schema_version") != SCHEMA_VERSION or sidecar.get("kind") != QUARANTINE_KIND:
        raise HttpSbiParamOriginQuarantineError("http_sbi_param_origin_quarantine_contract_invalid")
    if sidecar.get("contract_id") != QUARANTINE_CONTRACT_ID or sidecar.get("protocol") != HTTP_SBI_PROTOCOL:
        raise HttpSbiParamOriginQuarantineError("http_sbi_param_origin_quarantine_contract_invalid")
    if sidecar.get("status") != QUARANTINE_STATUS:
        raise HttpSbiParamOriginQuarantineError("http_sbi_param_origin_quarantine_status_invalid")
    if sidecar.get("semantic_proof_credit") is not False or sidecar.get("global_l0_completion_eligible") is not False:
        raise HttpSbiParamOriginQuarantineError("http_sbi_param_origin_quarantine_credit_flag_invalid")
    if roster_receipt.get("truth_artifact") != truth_artifact:
        raise HttpSbiParamOriginQuarantineError("http_sbi_param_origin_quarantine_target_truth_mismatch")
    if counts.get("quarantined_claim_count") != len(claims):
        raise HttpSbiParamOriginQuarantineError("http_sbi_param_origin_quarantine_claim_count_invalid")
    if counts.get("target_roster_candidate_no_credit_count") != len(claims):
        raise HttpSbiParamOriginQuarantineError("http_sbi_param_origin_quarantine_candidate_count_invalid")
    if roster_receipt.get("candidate_no_credit_target_count") != len(claims):
        raise HttpSbiParamOriginQuarantineError("http_sbi_param_origin_quarantine_roster_candidate_count_invalid")

    ids: list[str] = []
    target_ids: list[str] = []
    for claim in claims:
        if not isinstance(claim, dict):
            raise HttpSbiParamOriginQuarantineError("http_sbi_param_origin_quarantine_claim_not_object")
        raw_origin_receipt = claim.get("raw_origin_receipt")
        if (
            claim.get("target_disposition") != TARGET_DISPOSITION
            or claim.get("status") != QUARANTINE_STATUS
            or claim.get("credit_eligible") is not False
            or claim.get("reason_codes") != [_QUARANTINE_REASON]
            or not isinstance(claim.get("truth_line"), int)
            or isinstance(claim.get("truth_line"), bool)
            or int(claim.get("truth_line", 0)) < 1
            or claim.get("claim_pointer") != f"{claim.get('node_pointer')}/param_origin"
            or not isinstance(raw_origin_receipt, dict)
            or set(raw_origin_receipt) != {"present", "value_type", "value_sha256"}
            or raw_origin_receipt.get("present") is not True
            or raw_origin_receipt.get("value_type") != "string"
            or claim.get("raw_origin_sha256") != raw_origin_receipt.get("value_sha256")
            or not _is_sha256(claim.get("record_sha256"))
            or not _is_sha256(claim.get("raw_record_sha256"))
            or not _is_sha256(claim.get("node_snapshot_sha256"))
            or not _is_sha256(claim.get("raw_origin_sha256"))
            or not _is_sha256(claim.get("assertion_sha256"))
            or "raw_origin" in claim
            or "assertion" in claim
            or claim.get("target_param_origin_id") != _expected_target_id(truth_sha256=truth_sha256, claim=claim)
            or claim.get("quarantine_id") != _quarantine_id(truth_sha256=truth_sha256, claim=claim)
        ):
            raise HttpSbiParamOriginQuarantineError("http_sbi_param_origin_quarantine_claim_binding_invalid")
        quarantine_id = claim.get("quarantine_id")
        target_id = claim.get("target_param_origin_id")
        if not isinstance(quarantine_id, str) or not isinstance(target_id, str):
            raise HttpSbiParamOriginQuarantineError("http_sbi_param_origin_quarantine_identity_invalid")
        ids.append(quarantine_id)
        target_ids.append(target_id)
    if len(ids) != len(set(ids)) or len(target_ids) != len(set(target_ids)):
        raise HttpSbiParamOriginQuarantineError("http_sbi_param_origin_quarantine_identity_not_unique")
    if claims != sorted(claims, key=lambda item: str(item["quarantine_id"])):
        raise HttpSbiParamOriginQuarantineError("http_sbi_param_origin_quarantine_claim_order_invalid")


def discover_http_sbi_param_origin_quarantine(*, truth_path: Path | None = None) -> dict[str, Any]:
    """Build the complete non-destructive quarantine for current truth bytes."""
    resolved_truth_path = _resolved_truth_path(truth_path)
    with frozen_source_snapshots():
        try:
            truth_snapshot = capture_file(resolved_truth_path)
        except OSError as exc:
            raise HttpSbiParamOriginQuarantineError("http_sbi_param_origin_quarantine_truth_unreadable") from exc
        roster = discover_http_sbi_param_origin_target_roster(truth_path=resolved_truth_path)
        module_snapshot = capture_file(Path(__file__))
        truth_artifact = _snapshot_descriptor(truth_snapshot)
        if roster.get("truth_artifact") != truth_artifact:
            raise HttpSbiParamOriginQuarantineError("http_sbi_param_origin_quarantine_target_truth_mismatch")
        targets = roster.get("param_origin_target_dispositions")
        roster_counts = roster.get("counts")
        if not isinstance(targets, list) or not isinstance(roster_counts, dict):
            raise HttpSbiParamOriginQuarantineError("http_sbi_param_origin_quarantine_target_roster_shape_invalid")
        if roster.get("contract_id") != TARGET_ROSTER_CONTRACT_ID:
            raise HttpSbiParamOriginQuarantineError("http_sbi_param_origin_quarantine_target_roster_contract_invalid")
        candidates = [target for target in targets if isinstance(target, dict) and target.get("disposition") == TARGET_DISPOSITION]
        if len(candidates) != roster_counts.get("candidate_no_credit_target_count"):
            raise HttpSbiParamOriginQuarantineError("http_sbi_param_origin_quarantine_target_partition_invalid")
        if any(not isinstance(target, dict) for target in targets):
            raise HttpSbiParamOriginQuarantineError("http_sbi_param_origin_quarantine_target_roster_shape_invalid")
        claims = [_quarantine_claim(target, truth_sha256=truth_snapshot.sha256) for target in candidates]
        claims.sort(key=lambda item: str(item["quarantine_id"]))
        disposition_counts = _fixed_disposition_counts([target for target in targets if isinstance(target, dict)])
        candidate_count = len(claims)
        noncandidate_count = len(targets) - candidate_count
        sidecar = {
            "schema_version": SCHEMA_VERSION,
            "kind": QUARANTINE_KIND,
            "contract_id": QUARANTINE_CONTRACT_ID,
            "protocol": HTTP_SBI_PROTOCOL,
            "status": QUARANTINE_STATUS,
            "semantic_proof_credit": False,
            "global_l0_completion_eligible": False,
            "scope": {
                "source": "frozen_http_sbi_param_origin_target_roster",
                "selection": f"target_disposition == {TARGET_DISPOSITION}",
                "action": "quarantine_only",
                "included": ["canonical_generated_param_origin_claims"],
                "rendered_claim_text": "redacted_from_persisted_sidecar",
                "excluded": ["literal_spec_sentinel", "other_target_dispositions", "semantic_origin_proof", "credit"],
            },
            "truth_artifact": truth_artifact,
            "target_roster_receipt": _target_roster_receipt(roster),
            "registry_contract": {"module": _snapshot_descriptor(module_snapshot)},
            "quarantined_claims": claims,
            "counts": {
                "truth_record_slot_count": roster_counts.get("truth_record_slot_count"),
                "target_roster_param_origin_target_count": len(targets),
                "target_roster_disposition_counts": disposition_counts,
                "target_roster_candidate_no_credit_count": candidate_count,
                "quarantined_claim_count": candidate_count,
                "noncandidate_target_not_quarantined_count": noncandidate_count,
                "spec_sentinel_not_quarantined_count": int(disposition_counts.get("spec_sentinel", 0)),
                "other_disposition_not_quarantined_count": noncandidate_count - int(
                    disposition_counts.get("spec_sentinel", 0)
                ),
            },
        }
        _validate_quarantine_conservation(sidecar)
        return sidecar


def verify_http_sbi_param_origin_quarantine(
    sidecar: dict[str, Any],
    *,
    truth_path: Path | None = None,
) -> dict[str, Any]:
    """Reject a tampered or stale sidecar by rebuilding it from current bytes."""
    rebuilt = discover_http_sbi_param_origin_quarantine(truth_path=truth_path)
    provided_truth = sidecar.get("truth_artifact") if isinstance(sidecar, dict) else None
    if isinstance(provided_truth, dict) and provided_truth.get("sha256") != rebuilt["truth_artifact"]["sha256"]:
        raise HttpSbiParamOriginQuarantineError("http_sbi_param_origin_quarantine_truth_source_drift")
    try:
        exact_match = _canonical_json(sidecar) == _canonical_json(rebuilt)
    except (TypeError, ValueError):
        exact_match = False
    if not exact_match:
        raise HttpSbiParamOriginQuarantineError("http_sbi_param_origin_quarantine_does_not_exactly_rebuild")
    _validate_quarantine_conservation(sidecar)
    return {
        "status": "verified_quarantined_unproven_generated_param_origin",
        "quarantine_sha256": _object_sha256(rebuilt),
        "credit_eligible": False,
    }


def _pointer_tokens(pointer: str) -> list[str] | None:
    if not pointer.startswith("/"):
        return None
    tokens: list[str] = []
    for token in pointer[1:].split("/"):
        index = 0
        while index < len(token):
            if token[index] == "~":
                if index + 1 >= len(token) or token[index + 1] not in {"0", "1"}:
                    return None
                index += 2
            else:
                index += 1
        tokens.append(token.replace("~1", "/").replace("~0", "~"))
    return tokens


def _node_at_pointer(record: dict[str, Any], node_pointer: str) -> dict[str, Any] | None:
    tokens = _pointer_tokens(node_pointer)
    if tokens is None:
        return None
    current: Any = record
    for token in tokens:
        if isinstance(current, dict):
            if token not in current:
                return None
            current = current[token]
        elif isinstance(current, list):
            if _LIST_INDEX.fullmatch(token) is None:
                return None
            index = int(token)
            if index >= len(current):
                return None
            current = current[index]
        else:
            return None
    return current if isinstance(current, dict) else None


def _freeze_json(value: Any) -> Any:
    if isinstance(value, dict):
        return MappingProxyType({key: _freeze_json(item) for key, item in value.items()})
    if isinstance(value, list):
        return tuple(_freeze_json(item) for item in value)
    return value


def _thaw_json(value: Any) -> Any:
    if isinstance(value, Mapping):
        return {key: _thaw_json(item) for key, item in value.items()}
    if isinstance(value, tuple):
        return [_thaw_json(item) for item in value]
    return value


def _lookup_key(*, record_sha256: str, node_pointer: str, node_snapshot_sha256: str, raw_origin_sha256: str) -> _LookupKey:
    return (record_sha256, node_pointer, node_snapshot_sha256, raw_origin_sha256)


def _fresh_truth_snapshot(path: Path) -> FileSnapshot:
    """Read current bytes without reusing a run-scoped snapshot cache.

    Context lookups need a fresh digest even when they are called from an
    outer frozen source run whose cached snapshot predates a concurrent edit.
    """
    resolved = path.resolve()
    try:
        data = resolved.read_bytes()
    except OSError as exc:
        raise HttpSbiParamOriginQuarantineError("http_sbi_param_origin_quarantine_truth_unreadable") from exc
    return FileSnapshot(path=resolved, data=data, sha256=hashlib.sha256(data).hexdigest())


def _context_id(*, truth_artifact: Mapping[str, str], sidecar_sha256: str) -> str:
    return _id(
        "http-sbi-param-origin-quarantine-context",
        {
            "truth_file": truth_artifact.get("file"),
            "truth_sha256": truth_artifact.get("sha256"),
            "sidecar_sha256": sidecar_sha256,
        },
    )


def _require_context(context: HttpSbiParamOriginQuarantineContext) -> None:
    if not isinstance(context, HttpSbiParamOriginQuarantineContext) or context._seal is not _CONTEXT_SEAL:
        raise HttpSbiParamOriginQuarantineError("http_sbi_param_origin_quarantine_context_invalid")
    truth_artifact = context.truth_artifact
    if (
        not isinstance(context.truth_file, str)
        or not isinstance(truth_artifact, Mapping)
        or set(truth_artifact) != {"file", "sha256"}
        or not isinstance(truth_artifact.get("file"), str)
        or not _is_sha256(truth_artifact.get("sha256"))
        or not _is_sha256(context.sidecar_sha256)
        or context.context_id != _context_id(truth_artifact=truth_artifact, sidecar_sha256=context.sidecar_sha256)
        or not isinstance(context.lookup_index, Mapping)
        or not isinstance(context.truth_line_lookup_index, Mapping)
    ):
        raise HttpSbiParamOriginQuarantineError("http_sbi_param_origin_quarantine_context_invalid")


def _assert_context_truth_current(context: HttpSbiParamOriginQuarantineContext) -> None:
    _require_context(context)
    current = _fresh_truth_snapshot(Path(context.truth_file))
    if _snapshot_descriptor(current) != dict(context.truth_artifact):
        raise HttpSbiParamOriginQuarantineError("http_sbi_param_origin_quarantine_truth_source_drift")


def build_verified_http_sbi_param_origin_quarantine_context(
    sidecar: dict[str, Any],
    *,
    truth_path: Path | None = None,
) -> HttpSbiParamOriginQuarantineContext:
    """Verify once, then create an immutable hash index for repeated lookups."""
    resolved_truth_path = _resolved_truth_path(truth_path)
    with frozen_source_snapshots():
        verification = verify_http_sbi_param_origin_quarantine(sidecar, truth_path=resolved_truth_path)
        try:
            # Detach the index from caller-owned mutable sidecar structures.
            sidecar_snapshot = json.loads(_canonical_json(sidecar))
        except (TypeError, ValueError, json.JSONDecodeError) as exc:
            raise HttpSbiParamOriginQuarantineError(
                "http_sbi_param_origin_quarantine_context_sidecar_snapshot_invalid"
            ) from exc
        truth_snapshot = capture_file(resolved_truth_path)
        truth_artifact = _snapshot_descriptor(truth_snapshot)
        if sidecar_snapshot.get("truth_artifact") != truth_artifact:
            raise HttpSbiParamOriginQuarantineError("http_sbi_param_origin_quarantine_truth_source_drift")
        sidecar_sha256 = verification["quarantine_sha256"]
        if _object_sha256(sidecar_snapshot) != sidecar_sha256:
            raise HttpSbiParamOriginQuarantineError(
                "http_sbi_param_origin_quarantine_context_sidecar_snapshot_invalid"
            )
        lookup_index: dict[_LookupKey, Mapping[str, Any]] = {}
        truth_line_lookup_index: dict[_LineLookupKey, Mapping[str, Any]] = {}
        for claim in sidecar_snapshot["quarantined_claims"]:
            key = _lookup_key(
                record_sha256=claim["record_sha256"],
                node_pointer=claim["node_pointer"],
                node_snapshot_sha256=claim["node_snapshot_sha256"],
                raw_origin_sha256=claim["raw_origin_sha256"],
            )
            line_key = (*key, claim["truth_line"])
            frozen_claim = _freeze_json(claim)
            if line_key in truth_line_lookup_index:
                raise HttpSbiParamOriginQuarantineError("http_sbi_param_origin_quarantine_context_index_duplicate")
            truth_line_lookup_index[line_key] = frozen_claim
            # Sidecar claims are deterministically sorted by quarantine ID, so
            # this selects a stable current physical occurrence when no line is
            # supplied while retaining O(1) exact lookup with a truth line.
            lookup_index.setdefault(key, frozen_claim)
        frozen_truth_artifact = MappingProxyType(dict(truth_artifact))
        return HttpSbiParamOriginQuarantineContext(
            truth_file=str(truth_snapshot.path),
            truth_artifact=frozen_truth_artifact,
            sidecar_sha256=sidecar_sha256,
            context_id=_context_id(truth_artifact=frozen_truth_artifact, sidecar_sha256=sidecar_sha256),
            lookup_index=MappingProxyType(lookup_index),
            truth_line_lookup_index=MappingProxyType(truth_line_lookup_index),
            _seal=_CONTEXT_SEAL,
        )


def _require_lookup_session(session: HttpSbiParamOriginQuarantineLookupSession) -> None:
    if (
        not isinstance(session, HttpSbiParamOriginQuarantineLookupSession)
        or session._seal is not _SESSION_SEAL
        or not isinstance(session._state, _LookupSessionState)
        or not session._state.active
    ):
        raise HttpSbiParamOriginQuarantineError("http_sbi_param_origin_quarantine_lookup_session_invalid")
    _require_context(session.context)
    if session.truth_sha256 != session.context.truth_artifact["sha256"]:
        raise HttpSbiParamOriginQuarantineError("http_sbi_param_origin_quarantine_lookup_session_invalid")


@contextmanager
def frozen_http_sbi_param_origin_quarantine_lookup_session(
    context: HttpSbiParamOriginQuarantineContext,
) -> Iterator[HttpSbiParamOriginQuarantineLookupSession]:
    """Open a bounded, source-checked session for many O(1) lookups.

    Truth bytes are checked before and after the batch.  The nested frozen
    snapshot run also rejects an edit made while the batch is executing.  Code
    using this API must consume lookup results only after the ``with`` block
    exits successfully; a source change then aborts the complete batch rather
    than allowing a stale result to escape.
    """
    _assert_context_truth_current(context)
    state = _LookupSessionState()
    session = HttpSbiParamOriginQuarantineLookupSession(
        context=context,
        truth_sha256=str(context.truth_artifact["sha256"]),
        _state=state,
        _seal=_SESSION_SEAL,
    )
    with frozen_source_snapshots():
        snapshot = capture_file(Path(context.truth_file))
        if _snapshot_descriptor(snapshot) != dict(context.truth_artifact):
            state.active = False
            raise HttpSbiParamOriginQuarantineError("http_sbi_param_origin_quarantine_truth_source_drift")
        try:
            yield session
        finally:
            state.active = False
            _assert_context_truth_current(context)


def _query_lookup_key(
    *,
    record: dict[str, Any],
    node_pointer: str,
    raw_origin: Any,
) -> _LookupKey | None:
    if not isinstance(record, dict) or not isinstance(node_pointer, str) or not isinstance(raw_origin, str):
        return None
    node = _node_at_pointer(record, node_pointer)
    if node is None or node.get("param_origin", _MISSING) != raw_origin:
        return None
    try:
        return _lookup_key(
            record_sha256=_object_sha256(record),
            node_pointer=node_pointer,
            node_snapshot_sha256=_object_sha256(node),
            raw_origin_sha256=_object_sha256({"present": True, "value": raw_origin}),
        )
    except (TypeError, ValueError):
        return None


def _lookup_context_index(
    context: HttpSbiParamOriginQuarantineContext,
    *,
    record: dict[str, Any],
    node_pointer: str,
    raw_origin: Any,
    truth_line: int | None,
) -> dict[str, Any] | None:
    if truth_line is not None and (not isinstance(truth_line, int) or truth_line < 1):
        return None
    key = _query_lookup_key(record=record, node_pointer=node_pointer, raw_origin=raw_origin)
    if key is None:
        return None
    entry = (
        context.lookup_index.get(key)
        if truth_line is None
        else context.truth_line_lookup_index.get((*key, truth_line))
    )
    return _thaw_json(entry) if entry is not None else None


def lookup_http_sbi_param_origin_quarantine_context(
    context: HttpSbiParamOriginQuarantineContext,
    *,
    record: dict[str, Any],
    node_pointer: str,
    raw_origin: Any,
    truth_line: int | None = None,
) -> dict[str, Any] | None:
    """Perform one source-current lookup without rebuilding the sidecar."""
    _assert_context_truth_current(context)
    return _lookup_context_index(
        context,
        record=record,
        node_pointer=node_pointer,
        raw_origin=raw_origin,
        truth_line=truth_line,
    )


def lookup_http_sbi_param_origin_quarantine_session(
    session: HttpSbiParamOriginQuarantineLookupSession,
    *,
    record: dict[str, Any],
    node_pointer: str,
    raw_origin: Any,
    truth_line: int | None = None,
) -> dict[str, Any] | None:
    """Perform an O(1) lookup inside a checked bulk session."""
    _require_lookup_session(session)
    return _lookup_context_index(
        session.context,
        record=record,
        node_pointer=node_pointer,
        raw_origin=raw_origin,
        truth_line=truth_line,
    )


def is_http_sbi_param_origin_quarantined_in_context(
    context: HttpSbiParamOriginQuarantineContext,
    *,
    record: dict[str, Any],
    node_pointer: str,
    raw_origin: Any,
    truth_line: int | None = None,
) -> bool:
    """Return whether an exact current target is present in a verified context."""
    return (
        lookup_http_sbi_param_origin_quarantine_context(
            context,
            record=record,
            node_pointer=node_pointer,
            raw_origin=raw_origin,
            truth_line=truth_line,
        )
        is not None
    )


def is_http_sbi_param_origin_quarantined_in_session(
    session: HttpSbiParamOriginQuarantineLookupSession,
    *,
    record: dict[str, Any],
    node_pointer: str,
    raw_origin: Any,
    truth_line: int | None = None,
) -> bool:
    """Return whether a target is quarantined inside a checked bulk session."""
    return (
        lookup_http_sbi_param_origin_quarantine_session(
            session,
            record=record,
            node_pointer=node_pointer,
            raw_origin=raw_origin,
            truth_line=truth_line,
        )
        is not None
    )


def _iter_record_tree_nodes(record: dict[str, Any]) -> Iterator[tuple[str, dict[str, Any]]]:
    """Yield representable current tree nodes without repairing malformed data."""
    root = record.get("ie_tree")
    if not isinstance(root, list):
        return
    stack: list[tuple[list[Any], str]] = [(root, "/ie_tree")]
    while stack:
        nodes, parent_pointer = stack.pop()
        for index, raw_node in enumerate(nodes):
            node_pointer = f"{parent_pointer}/{index}"
            if not isinstance(raw_node, dict):
                continue
            yield node_pointer, raw_node
            children = raw_node.get("children")
            if isinstance(children, list):
                stack.append((children, f"{node_pointer}/children"))


def quarantined_node_pointers_for_record_in_session(
    session: HttpSbiParamOriginQuarantineLookupSession,
    record: dict[str, Any],
    *,
    truth_line: int | None = None,
) -> frozenset[str]:
    """Return only exact quarantined node pointers for one current record.

    The record hash is computed once.  Candidate-looking origin text that does
    not match a current frozen entry is deliberately omitted, and no origin
    text is returned to the caller.
    """
    _require_lookup_session(session)
    if not isinstance(record, dict):
        return frozenset()
    if truth_line is not None and (not isinstance(truth_line, int) or isinstance(truth_line, bool) or truth_line < 1):
        return frozenset()
    try:
        record_sha256 = _object_sha256(record)
    except (TypeError, ValueError):
        return frozenset()

    pointers: set[str] = set()
    context = session.context
    for node_pointer, node in _iter_record_tree_nodes(record):
        raw_origin = node.get("param_origin", _MISSING)
        if not isinstance(raw_origin, str):
            continue
        try:
            key = _lookup_key(
                record_sha256=record_sha256,
                node_pointer=node_pointer,
                node_snapshot_sha256=_object_sha256(node),
                raw_origin_sha256=_object_sha256({"present": True, "value": raw_origin}),
            )
        except (TypeError, ValueError):
            continue
        entry = (
            context.lookup_index.get(key)
            if truth_line is None
            else context.truth_line_lookup_index.get((*key, truth_line))
        )
        if entry is not None:
            pointers.add(node_pointer)
    return frozenset(pointers)


def lookup_current_http_sbi_param_origin_quarantine(
    sidecar: dict[str, Any],
    *,
    record: dict[str, Any],
    node_pointer: str,
    raw_origin: Any,
    truth_path: Path | None = None,
    truth_line: int | None = None,
) -> dict[str, Any] | None:
    """Return a current quarantine entry only after exact source-bound replay.

    The verification is intentionally performed for every public lookup.  A
    caller therefore cannot use a prior sidecar after truth bytes or the
    sidecar payload have changed.  ``truth_line`` is optional, but allows a
    caller that holds physical JSONL location to require that exact occurrence.
    """
    context = build_verified_http_sbi_param_origin_quarantine_context(sidecar, truth_path=truth_path)
    return lookup_http_sbi_param_origin_quarantine_context(
        context,
        record=record,
        node_pointer=node_pointer,
        raw_origin=raw_origin,
        truth_line=truth_line,
    )


def is_current_http_sbi_param_origin_quarantined(
    sidecar: dict[str, Any],
    *,
    record: dict[str, Any],
    node_pointer: str,
    raw_origin: Any,
    truth_path: Path | None = None,
    truth_line: int | None = None,
) -> bool:
    """Return whether an exact current record occurrence is quarantined.

    Integrity failures deliberately propagate from the lookup instead of being
    converted into a false negative that could conceal stale evidence.
    """
    return (
        lookup_current_http_sbi_param_origin_quarantine(
            sidecar,
            record=record,
            node_pointer=node_pointer,
            raw_origin=raw_origin,
            truth_path=truth_path,
            truth_line=truth_line,
        )
        is not None
    )


# Short aliases keep call sites explicit while making the one-purpose sidecar
# discoverable alongside the roster's conventional discover/verify API.
build_http_sbi_param_origin_quarantine = discover_http_sbi_param_origin_quarantine
build_http_sbi_param_origin_quarantine_context = build_verified_http_sbi_param_origin_quarantine_context
open_http_sbi_param_origin_quarantine_lookup_session = frozen_http_sbi_param_origin_quarantine_lookup_session
is_http_sbi_param_origin_quarantined = is_current_http_sbi_param_origin_quarantined


def main() -> int:
    parser = argparse.ArgumentParser(description="Build or verify HTTP/SBI generated param_origin quarantine")
    parser.add_argument("--truth-path", type=Path)
    parser.add_argument("--verify", action="store_true")
    args = parser.parse_args()
    sidecar = discover_http_sbi_param_origin_quarantine(truth_path=args.truth_path)
    output: dict[str, Any] = sidecar
    if args.verify:
        output = verify_http_sbi_param_origin_quarantine(sidecar, truth_path=args.truth_path)
    print(json.dumps(output, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

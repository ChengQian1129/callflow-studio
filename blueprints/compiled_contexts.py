"""Versioned read APIs for deterministic L5 compiled-context generations."""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
from typing import Any

from flask import Blueprint, jsonify, request


compiled_contexts_bp = Blueprint("compiled_contexts", __name__)
_ROOT = Path(__file__).resolve().parents[1]
_DEFAULT_STORE = _ROOT / "artifacts" / "compiled_contexts"
_DEFAULT_V2_STORE = _ROOT / "artifacts" / "product_contexts"


class CompiledContextStoreError(ValueError):
    """Raised when a generation is missing, stale, or internally inconsistent."""


def _store_root() -> Path:
    configured = os.getenv("CALLFLOW_COMPILED_CONTEXT_ROOT")
    return Path(configured).resolve() if configured else _DEFAULT_STORE.resolve()


def _v2_store_root() -> Path:
    configured = os.getenv("CALLFLOW_PRODUCT_CONTEXT_ROOT")
    return Path(configured).resolve() if configured else _DEFAULT_V2_STORE.resolve()


def _load_json(path: Path) -> dict[str, Any]:
    def reject_duplicates(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
        result: dict[str, Any] = {}
        for key, value in pairs:
            if key in result:
                raise CompiledContextStoreError(f"duplicate JSON key in {path}: {key}")
            result[key] = value
        return result

    try:
        return json.loads(path.read_text(encoding="utf-8"), object_pairs_hook=reject_duplicates)
    except (OSError, UnicodeError, json.JSONDecodeError) as exc:
        raise CompiledContextStoreError(f"cannot load compiled-context artifact: {path.name}") from exc


def _sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _resolve_store_path(relative: str) -> Path:
    root = _store_root()
    path = (root / relative).resolve()
    try:
        path.relative_to(root)
    except ValueError as exc:
        raise CompiledContextStoreError("compiled-context artifact escapes generation store") from exc
    return path


def _resolve_v2_store_path(relative: str) -> Path:
    root = _v2_store_root()
    path = (root / relative).resolve()
    try:
        path.relative_to(root)
    except ValueError as exc:
        raise CompiledContextStoreError("product-context artifact escapes generation store") from exc
    return path


def _load_catalog() -> dict[str, Any]:
    path = _store_root() / "catalog.json"
    if not path.is_file():
        raise CompiledContextStoreError("compiled-context generation is not built")
    catalog = _load_json(path)
    if catalog.get("kind") != "compiled_context_catalog" or catalog.get("schema_version") != 1:
        raise CompiledContextStoreError("unsupported compiled-context catalog")
    if catalog.get("publication_allowed") is not False:
        raise CompiledContextStoreError("compiled-context catalog violates non-publishing policy")
    ids = [entry.get("compiled_context_id") for entry in catalog.get("contexts", [])]
    if len(ids) != len(set(ids)):
        raise CompiledContextStoreError("compiled-context catalog contains duplicate identities")
    if catalog.get("default_context_id") not in ids:
        raise CompiledContextStoreError("compiled-context default identity does not resolve")
    return catalog


def _load_context(catalog: dict[str, Any], context_id: str) -> tuple[dict[str, Any], dict[str, Any]]:
    entry = next(
        (item for item in catalog["contexts"] if item["compiled_context_id"] == context_id),
        None,
    )
    if entry is None:
        raise KeyError(context_id)
    path = _resolve_store_path(entry["path"])
    if not path.is_file() or _sha256(path) != entry["sha256"]:
        raise CompiledContextStoreError("compiled-context bytes do not match the generation manifest")
    compiled = _load_json(path)
    if compiled.get("kind") not in {
        "compiled_context",
        "dallas_operational_compiled_context",
    } or compiled.get("compiled_context_id") != context_id:
        raise CompiledContextStoreError("compiled-context identity does not match the generation manifest")
    return entry, compiled


def _load_v2_catalog() -> dict[str, Any]:
    path = _v2_store_root() / "catalog.json"
    if not path.is_file():
        raise CompiledContextStoreError("product-context generation is not built")
    catalog = _load_json(path)
    if catalog.get("kind") != "compiled_product_context_catalog" or catalog.get("schema_version") != 2:
        raise CompiledContextStoreError("unsupported product-context catalog")
    if catalog.get("publication_allowed") is not False:
        raise CompiledContextStoreError("product-context catalog violates non-publishing policy")
    ids = [entry.get("compiled_context_id") for entry in catalog.get("contexts", [])]
    if len(ids) != len(set(ids)):
        raise CompiledContextStoreError("product-context catalog contains duplicate identities")
    if catalog.get("default_context_id") not in ids:
        raise CompiledContextStoreError("product-context default identity does not resolve")
    return catalog


def _load_v2_context(catalog: dict[str, Any], context_id: str) -> tuple[dict[str, Any], dict[str, Any]]:
    entry = next((item for item in catalog["contexts"] if item["compiled_context_id"] == context_id), None)
    if entry is None:
        raise KeyError(context_id)
    path = _resolve_v2_store_path(entry["path"])
    if not path.is_file() or _sha256(path) != entry["sha256"]:
        raise CompiledContextStoreError("product-context bytes do not match the generation manifest")
    compiled = _load_json(path)
    if (
        compiled.get("kind") != "compiled_product_context"
        or compiled.get("schema_version") != 2
        or compiled.get("compiled_context_id") != context_id
    ):
        raise CompiledContextStoreError("product-context identity does not match the generation manifest")
    return entry, compiled


def _error(message: str, status: int):
    return jsonify({"api_version": "v1", "error": message}), status


def _response(payload: dict[str, Any], generation_id: str, status: int = 200):
    response = jsonify(payload)
    response.status_code = status
    response.headers["X-Callflow-Generation"] = generation_id
    response.headers["Cache-Control"] = "no-cache"
    return response


@compiled_contexts_bp.route("/api/v1/contexts", methods=["GET"])
def list_compiled_contexts():
    try:
        catalog = _load_catalog()
    except CompiledContextStoreError as exc:
        return _error(str(exc), 503)

    entries = list(catalog["contexts"])
    for field in ("scope_id", "release_id", "service_id", "procedure_id", "variant_id"):
        selected = request.args.get(field, "").strip()
        if selected:
            entries = [item for item in entries if item["context"][field] == selected]
    truth_profile = request.args.get("truth_profile", "").strip()
    if truth_profile:
        entries = [item for item in entries if item["truth_profile"] == truth_profile]
    readiness = request.args.get("readiness", "").strip()
    if readiness:
        entries = [
            item for item in entries
            if readiness in item["readiness"]["components"].values()
            or (readiness == "eligible" and item["readiness"]["eligible"])
        ]
    query = request.args.get("q", "").strip().lower()
    if query:
        entries = [
            item for item in entries
            if query in " ".join(str(value) for value in item["context"].values()).lower()
        ]
    try:
        offset = max(0, int(request.args.get("offset", "0")))
        limit = min(200, max(1, int(request.args.get("limit", "50"))))
    except ValueError:
        return _error("offset and limit must be integers", 400)
    entries.sort(
        key=lambda item: (
            item["compiled_context_id"] != catalog["default_context_id"],
            item["context"]["procedure_id"],
            item["context"]["variant_id"],
            item["context"]["path_id"],
            item["compiled_context_id"],
        )
    )
    page = entries[offset:offset + limit]
    return _response(
        {
            "api_version": "v1",
            "generation_id": catalog["generation_id"],
            "default_context_id": catalog["default_context_id"],
            "publication_allowed": False,
            "items": page,
            "count": len(page),
            "total": len(entries),
            "offset": offset,
            "limit": limit,
        },
        catalog["generation_id"],
    )


@compiled_contexts_bp.route("/api/v1/contexts/default", methods=["GET"])
def get_default_compiled_context():
    try:
        catalog = _load_catalog()
        if not catalog["contexts"]:
            return _error("compiled-context catalog is empty", 404)
        context_id = catalog["default_context_id"]
        entry, compiled = _load_context(catalog, context_id)
    except CompiledContextStoreError as exc:
        return _error(str(exc), 503)
    return _response(
        {
            "api_version": "v1",
            "generation_id": catalog["generation_id"],
            "publication_allowed": False,
            "catalog_entry": entry,
            "compiled_context": compiled,
        },
        catalog["generation_id"],
    )


@compiled_contexts_bp.route("/api/v1/contexts/<path:context_id>", methods=["GET"])
def get_compiled_context(context_id: str):
    try:
        catalog = _load_catalog()
        entry, compiled = _load_context(catalog, context_id)
    except KeyError:
        return _error("compiled context not found", 404)
    except CompiledContextStoreError as exc:
        return _error(str(exc), 503)
    return _response(
        {
            "api_version": "v1",
            "generation_id": catalog["generation_id"],
            "publication_allowed": False,
            "catalog_entry": entry,
            "compiled_context": compiled,
        },
        catalog["generation_id"],
    )


def _case_template(compiled: dict[str, Any]) -> dict[str, Any]:
    steps = []
    for occurrence in compiled["occurrences"]:
        message = occurrence["message"]
        steps.append(
            {
                "occurrence_id": occurrence["occurrence_id"],
                "source_step_id": occurrence["source_step_id"],
                "ordinal": occurrence["ordinal"],
                "protocol": message["protocol"],
                "message_id": message["message_id"],
                "message": message["message"],
                "from": message["from"],
                "to": message["to"],
                "ie_values": [
                    {
                        "ie_id": ie["ie_id"],
                        "name": ie["definition"]["name"],
                        "presence": ie["definition"]["presence"],
                        "value": None,
                    }
                    for ie in occurrence["ies"]
                ],
            }
        )
    return {
        "schema_version": 1,
        "kind": "compiled_context_case_template",
        "compiled_context_id": compiled["compiled_context_id"],
        "context": compiled["context"],
        "readiness_eligible": compiled["readiness"]["eligible"],
        "steps": steps,
    }


@compiled_contexts_bp.route("/api/v1/contexts/<path:context_id>/case-template", methods=["GET"])
def get_compiled_context_case_template(context_id: str):
    try:
        catalog = _load_catalog()
        _, compiled = _load_context(catalog, context_id)
    except KeyError:
        return _error("compiled context not found", 404)
    except CompiledContextStoreError as exc:
        return _error(str(exc), 503)
    return _response(
        {
            "api_version": "v1",
            "generation_id": catalog["generation_id"],
            "publication_allowed": False,
            "case_template": _case_template(compiled),
        },
        catalog["generation_id"],
    )


@compiled_contexts_bp.route("/api/v1/contexts/<path:context_id>/validate-case", methods=["POST"])
def validate_compiled_context_case(context_id: str):
    try:
        catalog = _load_catalog()
        _, compiled = _load_context(catalog, context_id)
    except KeyError:
        return _error("compiled context not found", 404)
    except CompiledContextStoreError as exc:
        return _error(str(exc), 503)
    payload = request.get_json(silent=True)
    if not isinstance(payload, dict):
        return _error("JSON object body required", 400)

    issues: list[dict[str, str]] = []
    if payload.get("compiled_context_id") != context_id:
        issues.append({"code": "context_identity_mismatch", "detail": "Case targets another compiled context."})
    known = {item["occurrence_id"] for item in compiled["occurrences"]}
    steps = payload.get("steps")
    if not isinstance(steps, list):
        issues.append({"code": "invalid_steps", "detail": "Case steps must be an array."})
        steps = []
    refs = [item.get("occurrence_id") for item in steps if isinstance(item, dict)]
    if len(refs) != len(set(refs)):
        issues.append({"code": "duplicate_occurrence", "detail": "An occurrence appears more than once."})
    unknown = sorted({ref for ref in refs if ref not in known})
    if unknown:
        issues.append({"code": "unknown_occurrence", "detail": ", ".join(str(ref) for ref in unknown)})
    expected = [item["occurrence_id"] for item in compiled["occurrences"]]
    if refs != expected:
        issues.append({"code": "occurrence_order_mismatch", "detail": "Case order differs from the compiled path."})
    return _response(
        {
            "api_version": "v1",
            "generation_id": catalog["generation_id"],
            "compiled_context_id": context_id,
            "valid": not issues,
            "issues": issues,
        },
        catalog["generation_id"],
        200 if not issues else 422,
    )


@compiled_contexts_bp.route("/api/v2/contexts", methods=["GET"])
def list_product_contexts():
    try:
        catalog = _load_v2_catalog()
    except CompiledContextStoreError as exc:
        return _error(str(exc), 503)

    entries = list(catalog["contexts"])
    for field in (
        "procedure_id",
        "profile_id",
        "release_id",
        "tool_snapshot_ref",
        "deployment_template_key",
        "readiness_target",
    ):
        selected = request.args.get(field, "").strip()
        if selected:
            entries = [item for item in entries if item[field] == selected]
    eligible = request.args.get("eligible", "").strip().lower()
    if eligible in {"true", "false"}:
        entries = [item for item in entries if item["eligible"] is (eligible == "true")]
    query = request.args.get("q", "").strip().lower()
    if query:
        entries = [item for item in entries if query in " ".join(str(value) for value in item.values()).lower()]
    try:
        offset = max(0, int(request.args.get("offset", "0")))
        limit = min(200, max(1, int(request.args.get("limit", "50"))))
    except ValueError:
        return _error("offset and limit must be integers", 400)
    entries.sort(
        key=lambda item: (
            item["compiled_context_id"] != catalog["default_context_id"],
            item["procedure_id"],
            item["profile_id"],
            item["deployment_template_key"],
            item["compiled_context_id"],
        )
    )
    page = entries[offset:offset + limit]
    return _response(
        {
            "api_version": "v2",
            "generation_id": catalog["generation_id"],
            "default_context_id": catalog["default_context_id"],
            "publication_allowed": False,
            "items": page,
            "count": len(page),
            "total": len(entries),
            "offset": offset,
            "limit": limit,
        },
        catalog["generation_id"],
    )


def _product_context_response(context_id: str):
    try:
        catalog = _load_v2_catalog()
        entry, compiled = _load_v2_context(catalog, context_id)
    except KeyError:
        return _error("product context not found", 404)
    except CompiledContextStoreError as exc:
        return _error(str(exc), 503)
    return _response(
        {
            "api_version": "v2",
            "generation_id": catalog["generation_id"],
            "publication_allowed": False,
            "catalog_entry": entry,
            "compiled_context": compiled,
        },
        catalog["generation_id"],
    )


@compiled_contexts_bp.route("/api/v2/contexts/default", methods=["GET"])
def get_default_product_context():
    try:
        catalog = _load_v2_catalog()
    except CompiledContextStoreError as exc:
        return _error(str(exc), 503)
    return _product_context_response(catalog["default_context_id"])


@compiled_contexts_bp.route("/api/v2/contexts/<path:context_id>", methods=["GET"])
def get_product_context(context_id: str):
    return _product_context_response(context_id)


def _product_case_template(compiled: dict[str, Any]) -> dict[str, Any]:
    steps = []
    for occurrence in compiled["occurrences"]:
        message = occurrence["message"]
        ie_values = [
            {
                "ie_ref": item["ie_ref"],
                "name": item["name"],
                "presence": item["presence"],
                "constraints": item["constraints"],
                "source_classification": "unknown",
                "value": None,
            }
            for item in occurrence["l0_message_shape"]["ies"]
        ]
        steps.append(
            {
                "occurrence_id": occurrence["occurrence_id"],
                "source_node_ref": occurrence["source_node_ref"],
                "ordinal": occurrence["ordinal"],
                "protocol": message["protocol"],
                "message": message["name"],
                "truth_ref": message.get("truth_ref"),
                "from": message["from"],
                "to": message["to"],
                "deployment_route_ref": occurrence["deployment_route"]["route_ref"],
                "l1_transition_refs": occurrence["l1_behavior"]["transition_refs"],
                "l1_composition_status": occurrence["l1_behavior"]["network_e2e_composition_status"],
                "ie_values": ie_values,
                "override": None,
            }
        )
    return {
        "schema_version": 2,
        "kind": "product_context_case_template",
        "compiled_context_id": compiled["compiled_context_id"],
        "path_id": compiled["selection"]["domain"]["path_id"],
        "deployment_template_ref": compiled["selection"]["deployment"]["template_ref"],
        "readiness_target": compiled["readiness"]["target"],
        "study_eligible": compiled["readiness"]["eligible"],
        "implementation_ready": all(
            compiled["readiness"]["components"][layer]["open_items"] == 0
            for layer in ("l0", "l1", "l2", "l3", "l4")
        ),
        "steps": steps,
    }


@compiled_contexts_bp.route("/api/v2/contexts/<path:context_id>/case-template", methods=["GET"])
def get_product_context_case_template(context_id: str):
    try:
        catalog = _load_v2_catalog()
        _, compiled = _load_v2_context(catalog, context_id)
    except KeyError:
        return _error("product context not found", 404)
    except CompiledContextStoreError as exc:
        return _error(str(exc), 503)
    return _response(
        {
            "api_version": "v2",
            "generation_id": catalog["generation_id"],
            "publication_allowed": False,
            "case_template": _product_case_template(compiled),
        },
        catalog["generation_id"],
    )


@compiled_contexts_bp.route("/api/v2/contexts/<path:context_id>/validate-case", methods=["POST"])
def validate_product_context_case(context_id: str):
    try:
        catalog = _load_v2_catalog()
        _, compiled = _load_v2_context(catalog, context_id)
    except KeyError:
        return _error("product context not found", 404)
    except CompiledContextStoreError as exc:
        return _error(str(exc), 503)
    payload = request.get_json(silent=True)
    if not isinstance(payload, dict):
        return _error("JSON object body required", 400)

    issues: list[dict[str, str]] = []
    if payload.get("compiled_context_id") != context_id:
        issues.append({"code": "context_identity_mismatch", "detail": "Case targets another product context."})
    if payload.get("path_id") != compiled["selection"]["domain"]["path_id"]:
        issues.append({"code": "path_identity_mismatch", "detail": "Case targets another L1 path."})
    if payload.get("deployment_template_ref") != compiled["selection"]["deployment"]["template_ref"]:
        issues.append({"code": "deployment_identity_mismatch", "detail": "Case targets another deployment template."})
    steps = payload.get("steps")
    if not isinstance(steps, list):
        issues.append({"code": "invalid_steps", "detail": "Case steps must be an array."})
        steps = []
    refs = [item.get("occurrence_id") for item in steps if isinstance(item, dict)]
    if len(refs) != len(set(refs)):
        issues.append({"code": "duplicate_occurrence", "detail": "An occurrence appears more than once."})
    expected = [item["occurrence_id"] for item in compiled["occurrences"]]
    if refs != expected:
        issues.append({"code": "occurrence_order_mismatch", "detail": "Case order differs from the compiled E2E path."})
    return _response(
        {
            "api_version": "v2",
            "generation_id": catalog["generation_id"],
            "compiled_context_id": context_id,
            "valid": not issues,
            "issues": issues,
        },
        catalog["generation_id"],
        200 if not issues else 422,
    )

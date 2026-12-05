"""Shared fail-closed guard for legacy L0 live mutation paths."""
from __future__ import annotations

import os
from pathlib import Path


DIRECT_L0_MUTATION_DISABLED = (
    "ERROR: direct L0 mutation is disabled until the sealed staged publication "
    "path can gate the exact candidate post-state and commit it atomically"
)

PROJECT_ROOT = Path(__file__).resolve().parents[2]
CANONICAL_L0_MUTATION_ROOTS = (
    PROJECT_ROOT / "specs",
    PROJECT_ROOT / "messages_truth.jsonl",
    PROJECT_ROOT / "messages.jsonl",
)


def reject_direct_l0_mutation(operation: str) -> None:
    """Stop a legacy writer before it can touch any publishable path."""
    raise SystemExit(f"{DIRECT_L0_MUTATION_DISABLED} (operation: {operation})")


def _comparison_path(path: Path | str, *, resolve_reparse_points: bool) -> str:
    """Return a case-insensitive absolute path suitable for containment tests.

    ``realpath`` expands the existing portion of a path on Windows, including
    directory symlinks and junctions, while retaining a non-existent suffix.
    That is necessary here because writers commonly receive the destination
    before its output file exists.
    """

    value = os.path.abspath(os.fspath(path))
    if resolve_reparse_points:
        value = os.path.realpath(value)

    # Windows may surface a resolved reparse-point target with an extended-path
    # namespace prefix while an ordinary caller supplies a drive-letter path.
    # Normalize both representations before the containment comparison.
    if os.name == "nt" and value.startswith("\\\\?\\"):
        value = value[4:]
        if value.upper().startswith("UNC\\"):
            value = "\\\\" + value[4:]

    return os.path.normcase(os.path.normpath(value))


def _is_within(path: str, root: str) -> bool:
    """Return whether ``path`` is ``root`` or a descendant on the same drive."""

    try:
        return os.path.commonpath((path, root)) == root
    except ValueError:
        # Different drives (or incompatible path namespaces) cannot overlap.
        return False


def _has_raw_parent_traversal(path: Path | str) -> bool:
    """Reject a path whose physical resolution could depend on ``..`` order."""
    return any(component == ".." for component in os.fspath(path).replace("/", "\\").split("\\"))


def is_canonical_l0_mutation_path(path: Path | str) -> bool:
    """Return whether a path is unsafe or resolves into canonical L0 output.

    Callers that have a non-publishing write capability need a predicate rather
    than the CLI-oriented ``SystemExit`` raised by the legacy guard.  Treat a
    raw parent traversal as unsafe as well: a later symlink/junction change
    must not decide whether the writer lands in a publishable tree.
    """

    if _has_raw_parent_traversal(path):
        return True
    target_paths = {
        _comparison_path(path, resolve_reparse_points=False),
        _comparison_path(path, resolve_reparse_points=True),
    }
    for root in CANONICAL_L0_MUTATION_ROOTS:
        canonical_paths = {
            _comparison_path(root, resolve_reparse_points=False),
            _comparison_path(root, resolve_reparse_points=True),
        }
        for target in target_paths:
            if any(_is_within(target, canonical) for canonical in canonical_paths):
                return True
    return False


def reject_direct_l0_mutation_at(operation: str, path: Path | str) -> None:
    """Reject a legacy write only when its target is a canonical L0 path.

    Unit tests and staging experiments may construct isolated temporary trees.
    They must remain usable, but a programmatic caller must not be able to
    bypass the CLI guard simply by invoking a legacy writer function directly.
    Both lexical and physical paths are checked.  The physical check closes
    aliases through directory symlinks and Windows junctions, including an
    alias whose final output file does not exist yet.
    """

    if is_canonical_l0_mutation_path(path):
        reject_direct_l0_mutation(operation)

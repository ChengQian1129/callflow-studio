#!/usr/bin/env python3
"""Capture immutable file and directory views for proof replay."""
from __future__ import annotations

import hashlib
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass
from pathlib import Path
from typing import Iterator


@dataclass(frozen=True)
class FileSnapshot:
    """One file's bytes, identity, and resolved location captured together."""

    path: Path
    data: bytes
    sha256: str

    @property
    def size(self) -> int:
        return len(self.data)

    def text(self, encoding: str = "utf-8") -> str:
        return self.data.decode(encoding)


class SourceSnapshotChangedError(RuntimeError):
    """Raised when a frozen proof input changes before the run completes."""


def _capture_uncached(path: Path | str) -> FileSnapshot:
    """Read a file once so its digest and all later parsing share identical bytes."""
    resolved = Path(path).resolve()
    data = resolved.read_bytes()
    return FileSnapshot(
        path=resolved,
        data=data,
        sha256=hashlib.sha256(data).hexdigest(),
    )


class SnapshotStore:
    """Run-scoped immutable source bytes with an end-of-run change check."""

    def __init__(self) -> None:
        self._snapshots: dict[Path, FileSnapshot] = {}
        self._trees: dict[Path, tuple[tuple[Path, FileSnapshot], ...]] = {}

    def capture(self, path: Path | str) -> FileSnapshot:
        resolved = Path(path).resolve()
        snapshot = self._snapshots.get(resolved)
        if snapshot is None:
            snapshot = _capture_uncached(resolved)
            self._snapshots[resolved] = snapshot
        return snapshot

    def capture_tree(self, path: Path | str) -> tuple[tuple[Path, FileSnapshot], ...]:
        """Freeze one complete directory membership and every member's bytes.

        Returning relative paths lets callers preserve their pre-existing tree
        hash encoding while sharing the immutable byte snapshots. Directory
        membership is checked again when the outer frozen run exits, so a
        cached tree cannot conceal an added or removed source file.
        """
        resolved = Path(path).resolve()
        existing = self._trees.get(resolved)
        if existing is not None:
            return existing
        if not resolved.is_dir():
            raise NotADirectoryError(resolved)
        members = tuple(
            sorted(
                (
                    child.relative_to(resolved),
                    self.capture(child),
                )
                for child in resolved.rglob("*")
                if child.is_file()
            )
        )
        self._trees[resolved] = members
        return members

    def verify_unchanged(self) -> None:
        for path, members in self._trees.items():
            current_relatives = tuple(
                sorted(
                    child.relative_to(path)
                    for child in path.rglob("*")
                    if child.is_file()
                )
            )
            frozen_relatives = tuple(relative for relative, _snapshot in members)
            if current_relatives != frozen_relatives:
                raise SourceSnapshotChangedError(
                    f"source tree changed during frozen snapshot run: {path}"
                )
        for path, snapshot in self._snapshots.items():
            current = _capture_uncached(path)
            if current.sha256 != snapshot.sha256:
                raise SourceSnapshotChangedError(
                    f"source changed during frozen snapshot run: {path}"
                )


_ACTIVE_STORE: ContextVar[SnapshotStore | None] = ContextVar("active_source_snapshot_store", default=None)


def capture_file(path: Path | str) -> FileSnapshot:
    """Capture one file, reusing only an explicit run-scoped immutable snapshot."""
    store = _ACTIVE_STORE.get()
    return store.capture(path) if store is not None else _capture_uncached(path)


def capture_tree(path: Path | str) -> tuple[tuple[Path, FileSnapshot], ...]:
    """Capture every file in a directory under the active frozen snapshot."""
    store = _ACTIVE_STORE.get()
    if store is not None:
        return store.capture_tree(path)
    resolved = Path(path).resolve()
    if not resolved.is_dir():
        raise NotADirectoryError(resolved)
    return tuple(
        sorted(
            (
                child.relative_to(resolved),
                _capture_uncached(child),
            )
            for child in resolved.rglob("*")
            if child.is_file()
        )
    )


@contextmanager
def frozen_source_snapshots(*, verify_unchanged: bool = True) -> Iterator[SnapshotStore]:
    """Freeze source bytes for one proof run and reject mid-run source drift."""
    existing = _ACTIVE_STORE.get()
    if existing is not None:
        yield existing
        return
    store = SnapshotStore()
    token = _ACTIVE_STORE.set(store)
    try:
        yield store
        if verify_unchanged:
            store.verify_unchanged()
    finally:
        _ACTIVE_STORE.reset(token)

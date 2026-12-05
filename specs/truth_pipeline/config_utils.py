from __future__ import annotations

from pathlib import Path
import re

import yaml

CONFIG_PATH = Path(__file__).resolve().parent / "config.yaml"
ROOT = Path(__file__).resolve().parents[2]
OUTPUT_DIR = ROOT / "specs" / "output"


_PROTOCOL_TOKEN_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*$")


def protocol_output_name(protocol: str) -> str:
    """Return the one safe directory token for a configured protocol name.

    Protocol identifiers are configuration and CLI input, so replacing only
    forward slashes is insufficient on Windows: a backslash, drive prefix, or
    parent component can still redirect a later path join. ``HTTP/SBI`` is the
    sole separator form used by the current catalog; every component is
    otherwise a conservative filename token.
    """

    if not isinstance(protocol, str) or not protocol or protocol != protocol.strip():
        raise ValueError("protocol output name is invalid")
    components = protocol.split("/")
    if not components or any(not _PROTOCOL_TOKEN_RE.fullmatch(component) for component in components):
        raise ValueError("protocol output name is invalid")
    return "-".join(components)


def load_config() -> dict:
    return yaml.safe_load(CONFIG_PATH.read_text(encoding="utf-8"))


def verified_protocols() -> set[str]:
    config = load_config()
    return {
        protocol_output_name(protocol)
        for protocol, cfg in config["protocols"].items()
        if cfg.get("verified")
    }


def published_truth_jsonl_paths(output_dir: Path | None = None, require_all: bool = True) -> list[Path]:
    base = output_dir or OUTPUT_DIR
    paths: list[Path] = []
    missing: list[Path] = []
    for protocol in sorted(verified_protocols()):
        path = base / protocol / "messages_truth.jsonl"
        if path.exists():
            paths.append(path)
        else:
            missing.append(path)
    if require_all and missing:
        formatted = ", ".join(str(path) for path in missing[:10])
        if len(missing) > 10:
            formatted += f", ... ({len(missing)} total)"
        raise FileNotFoundError(f"Missing published L0 truth files: {formatted}")
    return paths


def unverified_truth_jsonl_paths(output_dir: Path | None = None) -> list[Path]:
    base = output_dir or OUTPUT_DIR
    verified = verified_protocols()
    return sorted(
        path
        for path in base.glob("*/messages_truth.jsonl")
        if path.parent.name not in verified
    )


def published_truth_records(output_dir: Path | None = None, require_all: bool = True) -> list[dict]:
    import json

    records: list[dict] = []
    for path in published_truth_jsonl_paths(output_dir, require_all=require_all):
        with path.open(encoding="utf-8") as handle:
            for line in handle:
                if line.strip():
                    records.append(json.loads(line))
    return records

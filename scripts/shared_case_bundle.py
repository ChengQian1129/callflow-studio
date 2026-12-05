"""Selection and structural validation for generated shared Case bundles."""
from __future__ import annotations

import json
from pathlib import Path
import re


GENERATED_STATUS = 'shared_projection_candidate_internal'


def read_catalog(path: Path) -> dict | None:
    try:
        catalog = json.loads(Path(path).read_text(encoding='utf-8'))
    except (OSError, ValueError, TypeError):
        return None
    if not isinstance(catalog, dict) or not isinstance(catalog.get('cases'), list):
        return None
    if type(catalog.get('catalog_count')) is not int or catalog['catalog_count'] != len(catalog['cases']):
        return None
    rows = catalog['cases']
    ids = [row.get('canonical_id') for row in rows if isinstance(row, dict)]
    if len(ids) != len(rows) or any(not isinstance(item, str) or not item for item in ids):
        return None
    if len(set(ids)) != len(ids):
        return None
    return catalog


def read_valid_bundle(root: Path, catalog: dict) -> dict | None:
    """Require the complete current identity/title/status/lineage inventory."""
    root = Path(root).resolve()
    try:
        index = json.loads((root / 'index.json').read_text(encoding='utf-8'))
    except (OSError, ValueError, TypeError):
        return None
    if not isinstance(index, dict) or not isinstance(index.get('cases'), list):
        return None
    if index.get('coverage_sha256') != catalog.get('coverage_sha256'):
        return None
    rows = index['cases']
    ids = [row.get('canonical_id') for row in rows if isinstance(row, dict)]
    catalog_rows = {row['canonical_id']: row for row in catalog['cases']}
    if len(ids) != len(rows) or len(set(ids)) != len(ids) or set(ids) != set(catalog_rows):
        return None
    generated_value = index.get('generated_count')
    blocked_value = index.get('blocked_count')
    if (type(generated_value) is not int or type(blocked_value) is not int
            or generated_value + blocked_value != len(catalog_rows)):
        return None

    bundle_rows = {row['canonical_id']: row for row in rows}
    generated_count = 0
    for canonical_id, source in catalog_rows.items():
        row = bundle_rows[canonical_id]
        eligible = source.get('shared_projection_status') == GENERATED_STATUS
        generated = row.get('projection') not in (None, 'not_generated')
        if generated != eligible:
            return None
        if (row.get('case_number') != source.get('case_number')
                or row.get('display_title') != source.get('display_title')
                or row.get('shared_projection_status') != source.get('shared_projection_status')):
            return None
        lineage = row.get('lineage')
        expected_lineage = {key: source.get(key) for key in (
            'source_object_id', 'source_member_sha256', 'capture_id', 'pcap_sha256', 'report_ref')}
        if eligible and lineage != expected_lineage:
            return None
        if generated:
            generated_count += 1
            for key, folder in (('projection', 'shared'),
                                ('overlay', 'protected-operation-overlays')):
                relative = row.get(key)
                if not isinstance(relative, str) or Path(relative).is_absolute() or '..' in Path(relative).parts:
                    return None
                path = (root / relative).resolve()
                try:
                    path.relative_to((root / folder).resolve())
                except ValueError:
                    return None
                if not path.is_file():
                    return None
            if not re.fullmatch(r'[a-f0-9]{64}', str(row.get('projection_sha256', ''))):
                return None
            if not re.fullmatch(r'[a-f0-9]{64}', str(row.get('overlay_sha256', ''))):
                return None

    expected_blocked = len(catalog_rows) - generated_count
    if (index.get('generated_count') != generated_count
            or index.get('blocked_count') != expected_blocked):
        return None
    if not re.fullmatch(r'[a-f0-9]{64}', str(index.get('source_catalog_sha256', ''))):
        return None
    return index


def select_bundle(outputs: Path, catalog: dict) -> Path | None:
    """Choose the newest generated bundle that matches the current catalog."""
    candidates = []
    for path in Path(outputs).glob('shared-case-projections-current-*'):
        if not path.is_dir():
            continue
        index = read_valid_bundle(path, catalog)
        if index is None:
            continue
        generated_at = str(index.get('generated_at', ''))
        if not generated_at:
            continue
        candidates.append((generated_at, path))
    return max(candidates, key=lambda item: item[0])[1] if candidates else None

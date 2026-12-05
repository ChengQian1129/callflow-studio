import json
import logging
from typing import Any, Dict, List, Optional

logger = logging.getLogger(__name__)

SelectionDict = Dict[str, Any]


def normalize_selection(
    raw_selection: Optional[Dict[str, Any]],
    idx_entry: Optional[Dict[str, Any]] = None,
) -> Optional[SelectionDict]:
    """
    Validate and normalize the selection payload from the client. Attempts to
    enrich each item with library_idx using idx_entry['map'] so the LLM can
    cross-reference the canonical message catalog. Supports message, IE field,
    and IE trace selections.
    """
    if not raw_selection or not isinstance(raw_selection, dict):
        return None
    items = raw_selection.get('items')
    if not isinstance(items, list) or not items:
        return None
    source = raw_selection.get('source') or 'workspace'
    preview_id = raw_selection.get('previewId') or raw_selection.get('preview_id')

    message_idx_inverse = None
    if idx_entry and isinstance(idx_entry, dict):
        raw_map = idx_entry.get('map')
        if isinstance(raw_map, dict):
            message_idx_inverse = {str(v): str(k) for k, v in raw_map.items()}

    def resolve_index(value: Any) -> Optional[int]:
        if value is None:
            return None
        try:
            return int(value)
        except (ValueError, TypeError):
            return None

    normalized_items: List[Dict[str, Any]] = []
    for item in items:
        if not isinstance(item, dict):
            continue
        kind = (item.get('kind') or 'message_step').strip().lower()
        message_id = item.get('messageId') or item.get('message_id')
        if message_id is not None:
            message_id = str(message_id)
        preview_ref = item.get('previewId') or item.get('preview_id') or preview_id
        base_entry: Dict[str, Any] = {
            'kind': kind,
            'source': item.get('source') or source,
            'preview_id': preview_ref,
            'step_uid': item.get('stepUid') or item.get('step_uid'),
            'label': item.get('label') or '',
        }
        focus_hint = item.get('focusHint') or item.get('focus_hint')
        if focus_hint:
            base_entry['focus_hint'] = str(focus_hint)

        if kind == 'ie_trace':
            ie_name = item.get('ieName') or item.get('ie_name')
            occurrences_payload = item.get('occurrences')
            if not ie_name or not isinstance(occurrences_payload, list):
                continue
            normalized_occurrences: List[Dict[str, Any]] = []
            for occ in occurrences_payload:
                if not isinstance(occ, dict):
                    continue
                occ_idx = resolve_index(occ.get('index') or occ.get('index_in_flow') or occ.get('indexInFlow'))
                occ_message_id = occ.get('messageId') or occ.get('message_id')
                if occ_message_id is not None:
                    occ_message_id = str(occ_message_id)
                if occ_idx is None or occ_message_id is None:
                    continue
                occ_entry: Dict[str, Any] = {
                    'message_id': occ_message_id,
                    'index_in_flow': occ_idx,
                    'path': occ.get('path') or occ.get('ie_path') or occ.get('iePath'),
                }
                if message_idx_inverse:
                    occ_entry['library_idx'] = message_idx_inverse.get(str(occ_message_id))
                if occ.get('value') is not None:
                    occ_entry['value'] = occ.get('value')
                normalized_occurrences.append(occ_entry)
            if not normalized_occurrences:
                continue
            entry = {
                **base_entry,
                'ie_name': ie_name,
                'occurrences': normalized_occurrences,
            }
            normalized_items.append(entry)
            continue

        index_in_flow = resolve_index(item.get('index') or item.get('index_in_flow') or item.get('indexInFlow'))
        if index_in_flow is None:
            continue
        library_idx = None
        if message_idx_inverse and message_id:
            library_idx = message_idx_inverse.get(str(message_id))

        entry = {
            **base_entry,
            'message_id': message_id,
            'index_in_flow': index_in_flow,
            'library_idx': library_idx,
        }
        if kind == 'ie_field':
            path = item.get('path') or item.get('ie_path') or item.get('iePath')
            if not isinstance(path, list) or not path:
                continue
            entry['ie_path'] = [str(token) for token in path]
            if item.get('value') is not None:
                entry['value'] = item.get('value')
        normalized_items.append(entry)

    if not normalized_items:
        return None
    return {
        'source': source,
        'preview_id': preview_id,
        'items': normalized_items,
    }


def selection_to_prompt_block(selection: Optional[SelectionDict]) -> str:
    """
    Render the normalized selection into a compact JSON block for the LLM prompt.
    """
    if not selection:
        return ''
    items = selection.get('items') or []
    if not items:
        return ''
    compact_items: List[Dict[str, Any]] = []
    for entry in items:
        kind = entry.get('kind') or 'message_step'
        compact_entry: Dict[str, Any] = {
            'kind': kind,
            'label': entry.get('label'),
            'source': entry.get('source'),
        }
        if kind == 'ie_trace':
            compact_entry['ie_name'] = entry.get('ie_name')
            compact_entry['occurrences'] = entry.get('occurrences')
        else:
            compact_entry.update(
                {
                    'message_id': entry.get('message_id'),
                    'index_in_flow': entry.get('index_in_flow'),
                    'library_idx': entry.get('library_idx'),
                }
            )
            if entry.get('ie_path'):
                compact_entry['ie_path'] = entry.get('ie_path')
            if entry.get('value') is not None:
                compact_entry['value'] = entry.get('value')
        if entry.get('focus_hint'):
            compact_entry['focus_hint'] = entry.get('focus_hint')
        compact_items.append(compact_entry)

    compact = {
        'source': selection.get('source'),
        'preview_id': selection.get('preview_id'),
        'items': compact_items,
    }
    try:
        json_block = json.dumps(compact, ensure_ascii=False, indent=2)
    except Exception:
        logger.exception('Failed to serialize selection for prompt')
        return ''
    return f'[[FOCUS_SELECTION_JSON]]\n{json_block}\n[[END_FOCUS_SELECTION_JSON]]'

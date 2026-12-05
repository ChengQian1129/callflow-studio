"""Read user-supplied FXT without changing the capture's decoded evidence."""
import hashlib
import re
import xml.etree.ElementTree as ET


MAX_BYTES = 256 * 1024
FIELD_NAME = re.compile(r'[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)+', re.ASCII)


def parse_fxt(source, *, rules=False):
    if source is None:
        return None
    if not isinstance(source, dict) or source.keys() != {'filename', 'text'}:
        raise ValueError('Select an FXT template.')
    filename, text = source['filename'], source['text']
    if (not isinstance(filename, str) or not 1 <= len(filename) <= 180 or not filename.isprintable()
            or '/' in filename or '\\' in filename or not isinstance(text, str)):
        raise ValueError('Select an FXT template.')
    try:
        raw = text.encode('utf-8')
    except UnicodeError:
        raise ValueError('FXT templates must use UTF-8 text.') from None
    if len(raw) > MAX_BYTES:
        raise ValueError('FXT template exceeds 256 KiB.')
    if b'<!DOCTYPE' in raw:
        raise ValueError('FXT templates cannot contain a document type declaration.')
    try:
        tree = ET.fromstring(text)
    except ET.ParseError:
        raise ValueError('This file is not valid FXT XML.') from None
    if tree.tag.lower() != 'fxt':
        raise ValueError('The template must have an FXT root element.')
    selectors = set()
    for element in tree.iter():
        if element.tag == 'opcode':
            candidates = [element]
        elif element.tag == 'param':
            candidates = [element, *element.findall('name'), *element.findall('value')]
        else:
            continue
        for candidate in candidates:
            name = (candidate.text or '').strip()
            if FIELD_NAME.fullmatch(name):
                selectors.add(name)
    if not selectors:
        raise ValueError('The FXT template has no protocol field selectors.')
    result = {'filename': filename, 'sha256': hashlib.sha256(raw).hexdigest(), 'fields': sorted(selectors)}
    if rules:
        from utils.capture_fxt_rules import FxtProgram
        FxtProgram(tree)
        result['rulesSource'] = text
    return result


def fxt_field_ids(roots, names, node_ids):
    """Bind each selected field to its original node in the current decoded occurrence."""
    selected = []
    stack = list(reversed(roots))
    while stack:
        node = stack.pop()
        if node.tag == 'field' and node.get('name') in names:
            selected.append(node_ids[node])
        else:
            stack.extend(reversed(list(node)))
    return selected

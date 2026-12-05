import type { IENode } from '../types/ie';

/** Select original node identities, never another PDU that happens to share a frame or label. */
export function capturedMessageFields(fields: IENode[], rootIds?: string[]): IENode[] {
  if (!rootIds) return fields;
  const expected = new Set(rootIds), matches = new Map<string, IENode>();
  const duplicate = new Set<string>();
  const visit = (nodes: IENode[]) => nodes.forEach(node => {
    if (expected.has(node.id)) {
      if (matches.has(node.id)) duplicate.add(node.id);
      matches.set(node.id, node);
    }
    if (node.type === 'container') visit(node.children);
  });
  visit(fields);
  // A stale or ambiguous binding must not silently display a sibling's IEs.
  if (duplicate.size || expected.size !== rootIds.length || matches.size !== expected.size) return [];
  return rootIds.map(id => matches.get(id)!);
}

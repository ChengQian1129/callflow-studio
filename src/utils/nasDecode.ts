import type { IENode } from '../types/ie';

const plainNasMessage = /^Plain NAS\b.*\bMessage$/i;
const messageType = /^Message type:\s*(.*?)\s+\(0x[0-9a-f]+\)$/i;

function namesIn(nodes: readonly IENode[]): string[] {
  return nodes.flatMap(node => {
    const match = node.type === 'leaf' ? node.label.trim().match(messageType) : null;
    return [
      ...(match?.[1] ? [match[1].trim()] : []),
      ...(node.type === 'container' ? namesIn(node.children) : []),
    ];
  });
}

/** Return one unambiguous message type explicitly decoded inside a Plain NAS tree. */
export function decodedNasMessageName(fields: readonly IENode[]): string | undefined {
  const names: string[] = [];
  const visit = (nodes: readonly IENode[]) => {
    for (const node of nodes) {
      if (node.type !== 'container') continue;
      if (plainNasMessage.test(node.label.trim())) names.push(...namesIn(node.children));
      visit(node.children);
    }
  };
  visit(fields);
  const unique = [...new Set(names.filter(Boolean))];
  return unique.length === 1 ? unique[0] : undefined;
}

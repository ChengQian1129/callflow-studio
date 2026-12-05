import type { IENode } from '../types/ie';

// Only the generated application-record envelope is ordered here. Original
// nested journals, arrays and decoded packet fields keep their recorded order.
const readingOrder = [
  'ue_ip', 'source_ip', 'source_port', 'server_ip', 'destination_ip', 'destination_port',
  'file_path', 'payload_hex', 'payload_bytes', 'file_bytes', 'psi',
  'operation', 'phase', 'role', 'action', 'direction',
  'source_role', 'destination_role', 'active_window_seconds', 'delivery_by_direction', 'continuous_payload',
  'nat_translation',
  'timestamp', 'received_at',
  'source_parameters', 'original_journal', 'original_record',
];
const priorities = new Map(readingOrder.map((label, index) => [label, index]));

/** Prioritize learning fields without dropping or rewriting recorded content. */
export function applicationRecordReading(fields: readonly IENode[]): IENode[] {
  return fields.map(root => {
    if (root.type !== 'container') return root;
    const children = root.children.map((node, index) => ({ node, index }))
      .sort((a, b) => (priorities.get(a.node.label) ?? readingOrder.length)
        - (priorities.get(b.node.label) ?? readingOrder.length) || a.index - b.index)
      .map(item => item.node);
    return children.every((node, index) => node === root.children[index]) ? root : { ...root, children };
  });
}

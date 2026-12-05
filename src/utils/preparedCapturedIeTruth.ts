import type { IENode } from '../types/ie';
import type { CapturedIeTruth } from './capturedIeTruth';

/** Binding validation only; this does not certify the explanation's content. */
export function isCompletePreparedCapturedIeTruth(
  value: unknown,
  target: { node: IENode; nodeIds: string[] },
): value is CapturedIeTruth {
  if (!value || typeof value !== 'object') return false;
  const truth = value as Record<string, unknown>;
  if (truth.status !== 'truth' || truth.bindingVersion !== 2 || !Array.isArray(truth.fields)
    || target.nodeIds[target.nodeIds.length - 1] !== target.node.id) return false;
  const expected = new Set<string>();
  const visit = (node: IENode, ids: string[]): boolean => {
    const key = JSON.stringify(ids);
    if (expected.has(key) || expected.size >= 1600 || ids.length > target.nodeIds.length + 32) return false;
    expected.add(key);
    return node.type !== 'container' || node.children.every(child => visit(child, [...ids, child.id]));
  };
  if (!visit(target.node, target.nodeIds) || truth.fields.length !== expected.size) return false;
  const seen = new Set<string>();
  for (const field of truth.fields) {
    if (!field || typeof field !== 'object' || !Array.isArray(field.nodeIds)
      || field.nodeIds.some((id: unknown) => typeof id !== 'string' || !id)
      || typeof field.description !== 'string' || !field.description.trim()) return false;
    const key = JSON.stringify(field.nodeIds);
    if (!expected.has(key) || seen.has(key)) return false;
    seen.add(key);
  }
  return true;
}

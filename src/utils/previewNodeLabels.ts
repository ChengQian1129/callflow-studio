import type { TestStep } from '../types/ie';

/** Addresses identify endpoints, but are not network-function names. */
export function isAddressNode(value: string): boolean {
  const ipv4 = value.match(/^(\d{1,3}(?:\.\d{1,3}){3})(?::\d+)?$/);
  if (ipv4) return ipv4[1].split('.').every(part => Number(part) <= 255);
  const host = value.match(/^\[([^\]]+)\](?::\d+)?$/)?.[1] ?? value;
  if (!host.includes(':') || !/^[0-9a-f:.%]+$/i.test(host)) return false;
  try { return new URL(`http://[${host}]/`).hostname.startsWith('['); } catch { return false; }
}

/** Labels only: retain every raw lane key, arrow endpoint and captured tuple. */
export function previewNodeLabels(steps: readonly TestStep[], showObservedAddresses = false): ReadonlyMap<string, string> {
  const nodes = new Set<string>();
  const observedAddresses = new Set<string>();
  for (const step of steps) {
    if (step.type === 'message') {
      for (const value of [step.source, step.target, step.from_role, step.to_role]) {
        if (value) nodes.add(value);
      }
      for (const side of ['source', 'target'] as const) {
        const participant = step.capture?.nodeParticipants?.[side];
        if (showObservedAddresses && participant?.status === 'observed' && participant.evidence && !participant.declaration
          && participant.label === step[side] && isAddressNode(participant.label)) {
          observedAddresses.add(participant.label);
        }
      }
    } else if (step.operation?.target) nodes.add(step.operation.target);
  }
  const labels = new Map<string, string>();
  let number = 1;
  for (const node of [...nodes].filter(node => isAddressNode(node) && !observedAddresses.has(node)).sort()) {
    while (nodes.has(`Unknown node ${number}`)) number++;
    labels.set(node, `Unknown node ${number++}`);
  }
  return labels;
}


/** Explain numbered lanes only when all their endpoints have role-only evidence. */
export function previewRoleOnlyLanes(steps: readonly TestStep[]): ReadonlySet<string> {
  const roleOnly = new Set<string>();
  const other = new Set<string>();
  for (const step of steps) {
    if (step.type !== 'message') {
      if (step.operation?.target) other.add(step.operation.target);
      continue;
    }
    for (const side of ['source', 'target'] as const) {
      const endpoint = step[side];
      if (!endpoint) continue;
      const participant = step.capture?.nodeParticipants?.[side];
      if (participant?.label === endpoint && participant.role
        && (participant.reason === 'Transport endpoints unavailable' || participant.reason === 'SCTP association unavailable')) {
        roleOnly.add(endpoint);
      } else {
        other.add(endpoint);
      }
    }
  }
  for (const endpoint of other) roleOnly.delete(endpoint);
  return roleOnly;
}

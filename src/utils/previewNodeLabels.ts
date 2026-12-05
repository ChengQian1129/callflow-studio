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
export function previewNodeLabels(steps: readonly TestStep[]): ReadonlyMap<string, string> {
  const nodes = new Set<string>();
  for (const step of steps) {
    if (step.type === 'message') {
      for (const value of [step.source, step.target, step.from_role, step.to_role]) {
        if (value) nodes.add(value);
      }
    } else if (step.operation?.target) nodes.add(step.operation.target);
  }
  const labels = new Map<string, string>();
  let number = 1;
  for (const node of [...nodes].filter(isAddressNode).sort()) {
    while (nodes.has(`Unknown node ${number}`)) number++;
    labels.set(node, `Unknown node ${number++}`);
  }
  return labels;
}

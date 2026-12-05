import type { MessageStep, TestStep } from '../types/ie';
import { indexNasForwarding } from './nasForwarding';
import { parseNodeLabel } from './nodeLayout';
import { previewNodeLabels } from './previewNodeLabels';

export type PreviewPerspectiveOption = {
  id: string;
  label: string;
  messageCount: number;
};

export type PreviewPerspectiveProjection = {
  visibleStepIds: Set<string>;
  directMessageIds: Set<string>;
  visibleMessageCount: number;
  totalMessageCount: number;
};

function isRanEndpoint(value: string): boolean {
  const role = parseNodeLabel(value).baseRole.toUpperCase();
  return role === 'GNB' || role === 'GNODEB' || role === 'ENB' || role === 'ENODEB'
    || role === 'UE' || /^UE[-_]/.test(role);
}

function perspectiveKey(value: string, useInstanceLanes: boolean): string {
  if (isRanEndpoint(value)) return 'ran';
  const parsed = parseNodeLabel(value);
  return `node:${(useInstanceLanes ? parsed.raw : parsed.baseRole).toLocaleLowerCase()}`;
}

export function previewMessageEndpoints(step: MessageStep, useInstanceLanes: boolean): [string, string] {
  let source = useInstanceLanes ? step.from_role || step.source || 'UE' : step.source || 'UE';
  let target = useInstanceLanes ? step.to_role || step.target || 'gNB' : step.target || 'gNB';
  if (!step.source && !step.target && !step.from_role && !step.to_role) {
    if (step.direction === 'uplink') {
      [source, target] = step.protocol === 'NGAP' ? ['gNB', 'AMF'] : ['UE', 'gNB'];
    } else {
      [source, target] = step.protocol === 'NGAP' ? ['AMF', 'gNB'] : ['gNB', 'UE'];
    }
  }
  // NAS-EPS is decoded content of an S1AP transmission, not a separate
  // UE-to-core packet. Keep its recorded carrier endpoints in every view.
  if (step.protocol === 'NAS-EPS') {
    return [step.source || source, step.target || target];
  }
  return [source, target];
}

const messageEndpoints = previewMessageEndpoints;

function stepDirectlyMatches(step: TestStep, selected: Set<string>, useInstanceLanes: boolean): boolean {
  if (step.type === 'generic') {
    return !step.operation?.target || selected.has(perspectiveKey(step.operation.target, useInstanceLanes));
  }

  const endpoints = messageEndpoints(step, useInstanceLanes);
  const capture = step.capture;
  if (capture?.embeddedNas) endpoints.push(capture.embeddedNas.source, capture.embeddedNas.target);
  if (capture?.accessContext?.ue && (step.protocol === 'RRC' || step.protocol === 'NGAP' || step.protocol.startsWith('NAS'))) {
    endpoints.push(capture.accessContext.ue);
  }
  return endpoints.some(endpoint => selected.has(perspectiveKey(endpoint, useInstanceLanes)));
}

export function derivePreviewPerspectiveOptions(steps: TestStep[], useInstanceLanes: boolean, nodeLabels = previewNodeLabels(steps)): PreviewPerspectiveOption[] {
  const labels = new Map<string, string>();
  for (const step of steps) {
    if (step.type === 'message') {
      for (const endpoint of [...messageEndpoints(step, useInstanceLanes),
        ...(step.capture?.embeddedNas ? [step.capture.embeddedNas.source, step.capture.embeddedNas.target] : [])]) {
        const key = perspectiveKey(endpoint, useInstanceLanes);
        if (key === 'ran') labels.set(key, 'RAN');
        else if (!labels.has(key)) labels.set(key, nodeLabels.get(endpoint) ?? parseNodeLabel(endpoint).raw);
      }
    } else if (step.operation?.target) {
      const key = perspectiveKey(step.operation.target, useInstanceLanes);
      if (key === 'ran') labels.set(key, 'RAN');
      else if (!labels.has(key)) labels.set(key, nodeLabels.get(step.operation.target) ?? parseNodeLabel(step.operation.target).raw);
    }
  }

  return [...labels].map(([id, label]) => ({
    id,
    label,
    messageCount: projectPreviewPerspective(steps, [id], useInstanceLanes).visibleMessageCount,
  })).sort((a, b) => a.label.localeCompare(b.label, undefined, { sensitivity: 'base' }));
}

export function projectPreviewPerspective(
  steps: TestStep[],
  selectedIds: string[],
  useInstanceLanes: boolean,
): PreviewPerspectiveProjection {
  const messages = steps.filter((step): step is MessageStep => step.type === 'message');
  if (selectedIds.length === 0) {
    return {
      visibleStepIds: new Set(steps.map(step => step.id)),
      directMessageIds: new Set(messages.map(step => step.id)),
      visibleMessageCount: messages.length,
      totalMessageCount: messages.length,
    };
  }

  const selected = new Set(selectedIds);
  const directStepIds = new Set(steps.filter(step => stepDirectlyMatches(step, selected, useInstanceLanes)).map(step => step.id));
  const visibleStepIds = new Set(directStepIds);
  const messageIds = new Set(messages.map(step => step.id));

  // Preserve only explicitly linked carriers and authored related steps.
  const forwarding = indexNasForwarding(steps);
  for (const path of forwarding.values()) {
    if (path.hops.some(hop => directStepIds.has(hop.id))) {
      path.hops.forEach(hop => visibleStepIds.add(hop.id));
    }
  }

  const byId = new Map(steps.map(step => [step.id, step]));
  const pending = [...directStepIds];
  while (pending.length) {
    const current = byId.get(pending.pop()!);
    if (current?.type !== 'generic' || !current.operation?.relatedStepIds) continue;
    for (const relatedId of current.operation.relatedStepIds) {
      if (byId.has(relatedId) && !visibleStepIds.has(relatedId)) {
        visibleStepIds.add(relatedId);
        pending.push(relatedId);
      }
    }
  }

  // Untargeted actions remain as scenario context; targeted operations follow their node.
  for (const step of steps) {
    if (step.type === 'generic' && !step.operation?.target) visibleStepIds.add(step.id);
  }

  return {
    visibleStepIds,
    directMessageIds: new Set([...directStepIds].filter(id => messageIds.has(id))),
    visibleMessageCount: messages.filter(step => visibleStepIds.has(step.id)).length,
    totalMessageCount: messages.length,
  };
}

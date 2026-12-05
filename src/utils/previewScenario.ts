import type { MessageStep, TestStep } from '../types/ie';
import { httpMessageInfo } from './httpMessage';
import { collapseScpRelays } from './scpRelay';
import { collapseDelegatedDiscovery } from './delegatedDiscovery';
import { parseNodeLabel } from './nodeLayout';

export type PreviewScenarioOptions = { useScp: boolean };
export const DEFAULT_PREVIEW_SCENARIO: PreviewScenarioOptions = { useScp: false };

const isScp = (role: string) => parseNodeLabel(role).baseRole.toUpperCase() === 'SCP';

export function applyCapturedScenarioRoute(step: MessageStep): MessageStep {
  const override = step.scenarioRoutingOverride;
  if (!step.capture || !override) return step;
  const source = override.source?.trim() ? override.source : step.source;
  const target = override.target?.trim() ? override.target : step.target;
  const from_role = override.from_role !== undefined
    ? override.from_role.trim() ? override.from_role : source
    : source !== step.source ? source : step.from_role || source;
  const to_role = override.to_role !== undefined
    ? override.to_role.trim() ? override.to_role : target
    : target !== step.target ? target : step.to_role || target;
  return { ...step, source, target, from_role, to_role };
}

function applyScenarioRoutingOverrides(steps: TestStep[]): TestStep[] {
  return steps.map(step => step.type === 'message' ? applyCapturedScenarioRoute(step) : step);
}

/** HTTP alone is insufficient: exclude unrelated web traffic from SBI routing. */
export function isSbiMessage(step: MessageStep): boolean {
  if (/(?:\bSBI\b|\bSBA\b)/i.test(step.protocol)) return true;
  if (!httpMessageInfo(step)) return false;
  const path = httpMessageInfo(step)?.path ?? step.messageName.match(/\/(n[a-z0-9-]+)\//i)?.[0];
  return /^\/n[a-z0-9-]+\//i.test(path ?? '');
}

/** A reversible learning view. The source steps and captured evidence are never mutated. */
export function applyPreviewScenario(input: TestStep[], options: PreviewScenarioOptions): TestStep[] {
  const hasScpLegs = input.some(step => step.type === 'message' && (isScp(step.source) || isScp(step.target)));
  // The enabled view keeps captured physical hops and their original ordering.
  const logical = hasScpLegs && !options.useScp ? collapseDelegatedDiscovery(collapseScpRelays(input)) : input;
  if (!options.useScp) return applyScenarioRoutingOverrides(logical);
  const routed = logical.flatMap((step): TestStep[] => {
    if (step.type !== 'message' || !isSbiMessage(step)) return [step];
    // Recorded direct hops must stay direct; only authored definitions can
    // illustrate a hypothetical SCP route.
    if (step.capture) return [step];
    const source = step.source;
    const target = step.target;
    // Incomplete or independently initiated captured SCP exchanges stay intact.
    if (!source || !target || source === target || isScp(source) || isScp(target)) return [step];
    const relay = (leg: 'incoming' | 'outgoing', from: string, to: string): MessageStep => ({
      ...step,
      id: leg === 'incoming' ? step.id : `${step.id}::preview-scp-forward`,
      source: from, target: to,
      from_role: leg === 'incoming' ? step.from_role || source : 'SCP',
      to_role: leg === 'incoming' ? 'SCP' : step.to_role || target,
      previewRouting: { originalStepId: step.id, source, target, leg },
    });
    return [relay('incoming', source, 'SCP'), relay('outgoing', 'SCP', target)];
  });
  return applyScenarioRoutingOverrides(routed);
}

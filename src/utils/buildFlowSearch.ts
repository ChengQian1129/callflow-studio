import type { TestStep } from '../types/ie';

export interface SequenceSearchMatch {
  step: TestStep;
  index: number;
}

function searchableText(step: TestStep): string {
  const common = [step.stepNumber, step.procedureTitle];
  if (step.type === 'message') {
    return [
      ...common,
      step.protocol,
      step.messageName,
      step.source,
      step.target,
      step.from_role,
      step.to_role,
      step.capture?.frames.join(' '),
      step.capture?.messageIds.join(' '),
      step.scenarioRoutingOverride?.source,
      step.scenarioRoutingOverride?.target,
      step.scenarioRoutingOverride?.from_role,
      step.scenarioRoutingOverride?.to_role,
    ].filter(Boolean).join(' ').toLocaleLowerCase();
  }
  return [
    ...common,
    step.title,
    step.annotation?.text,
    step.annotation?.sourceText,
    step.annotation?.source,
    step.annotation?.sourceStep,
    step.operation?.kind,
    step.operation?.phase,
    step.operation?.target,
    step.operation?.wait?.condition,
  ].filter(Boolean).join(' ').toLocaleLowerCase();
}

export function findSequenceMatches(steps: TestStep[], query: string): SequenceSearchMatch[] {
  const normalized = query.trim().toLocaleLowerCase();
  if (!normalized) return [];
  return steps.flatMap((step, index) => searchableText(step).includes(normalized) ? [{ step, index }] : []);
}

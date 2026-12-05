import type { TestStep } from '../types/ie';

/** Put the entire chronology before verbose definitions so budget trimming keeps the end of a long call. */
export function buildFlowTimeline(steps: TestStep[]): string {
  return ['Complete workspace flow index (labels shortened; numbers refer to the AI/Build list; Preview may fold captured relays):', ...steps.map((step, index) =>
    step.type === 'message'
      ? `${index + 1}. ${step.source}>${step.target}: ${(step.messageName || step.summary || step.protocol || 'Message').slice(0, 70)}${step.capture?.sourceCaseRefs?.length ? ` [Ericsson ${step.capture.sourceCaseRefs.map(reference => `#${reference.ordinal}`).join(',')}]` : ''}`
      : summarizeStepForContext(step, index),
  )].join('\n');
}

/** Keep declared operations in assistant context without presenting them as capture evidence. */
export function summarizeStepForContext(step: TestStep, index: number): string {
  const prefix = `${index + 1}.`;
  if (step.type === 'message') {
    return `${prefix} ${step.source} -> ${step.target}: ${step.messageName || step.summary || step.comment || step.protocol || 'Message'}`;
  }
  const operation = step.operation;
  if (step.annotation) return [`${prefix} Description: ${step.title}`, step.annotation.text,
    step.annotation.sourceText && `Original source text:\n${step.annotation.sourceText}`,
    step.annotation.sourceStep && `Source step: ${step.annotation.sourceStep}`,
    step.annotation.source && `Reference: ${step.annotation.source}`,
    step.procedureInstanceId && `Procedure: ${step.procedureTitle || step.procedureInstanceId}`,
    step.annotation.placement?.kind === 'between'
      ? `Between step IDs: ${step.annotation.placement.afterStepId || '(unset)'} -> ${step.annotation.placement.beforeStepId || '(unset)'}`
      : step.annotation.placement?.kind === 'node' || step.annotation.placement?.kind === 'reference'
        ? `${step.annotation.placement.kind === 'node' ? `Node: ${step.annotation.placement.participantId || '(unset)'}` : `Reference span: ${step.annotation.placement.startParticipantId || '(unset)'} -> ${step.annotation.placement.endParticipantId || '(unset)'}`}; boundary step IDs: ${step.annotation.placement.afterStepId || '(unset)'} -> ${step.annotation.placement.beforeStepId || '(unset)'}`
        : step.annotation.targetStepIds?.length && `Applies to step IDs: ${step.annotation.targetStepIds.join(', ')}`,
    step.annotation.reference?.procedureInstanceId && `Referenced procedure: ${step.annotation.reference.procedureInstanceId}`,
    step.annotation.reference?.href && `Reference destination: ${step.annotation.reference.href}`].filter(Boolean).join(' | ');
  if (!operation) return `${prefix} Generic step: ${step.title || 'Custom action'}`;
  const parts = [
    `${prefix} ${operation.phase === 'precondition' ? 'Precondition' : 'Declared operation'} (${operation.kind}): ${step.title}`,
    operation.target && `Target: ${operation.target}`,
    operation.description,
    operation.configuration?.map(entry => `${entry.path}: ${entry.previousValue === undefined ? '' : `${entry.previousValue} -> `}${entry.value}`).join('; '),
    operation.wait && `Wait: ${operation.wait.mode}; ${[
      operation.wait.timerName,
      operation.wait.durationSeconds !== undefined && `duration=${operation.wait.durationSeconds}s`,
      operation.wait.condition,
      operation.wait.timeoutSeconds !== undefined && `timeout=${operation.wait.timeoutSeconds}s`,
    ].filter(value => value !== false && value !== undefined && value !== '').join('; ')}`,
    operation.effect && `Effect: ${operation.effect}`,
    `Provenance: ${operation.provenance || 'scenario'} (not packet evidence)`,
    operation.source && `Source: ${operation.source}`,
  ];
  return parts.filter(Boolean).join(' | ');
}

/** Subset detail must retain the same ordinal as the complete Preview, including operations. */
export function previewStepIndex(step: TestStep, fullSequence: TestStep[], fallbackIndex: number): number {
  const index = fullSequence.findIndex(candidate => candidate.id === step.id);
  return index >= 0 ? index : fallbackIndex;
}

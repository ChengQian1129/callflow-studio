import type { GenericStep } from '../types/ie';

export function operationLabel(step: GenericStep) {
  return step.operation?.kind === 'configuration' ? 'Configuration' : step.operation?.kind === 'wait' ? 'Wait' : step.operation ? 'Action' : 'Flow step';
}

export function operationWaitSummary(step: GenericStep): string {
  const wait = step.operation?.wait;
  if (!wait) return '';
  if (wait.mode === 'duration') return wait.durationSeconds != null ? `Wait ${wait.durationSeconds} s` : 'Fixed wait · duration not set';
  const condition = wait.condition || (wait.mode === 'timer' ? 'Wait for timer expiry' : 'Wait for event');
  return `${wait.mode === 'timer' && wait.timerName ? `${wait.timerName} · ` : ''}${condition}${wait.timeoutSeconds != null ? ` · timeout ${wait.timeoutSeconds} s` : ''}`;
}

import type { TestStep } from '../types/ie';

export function isEditableCaseSequence(value: unknown): value is TestStep[] {
  return Array.isArray(value) && value.every(step =>
    step && typeof step === 'object' && (step.type === 'message' || step.type === 'generic'));
}

// Based on the maintained Case reader projection. Preserve object identity
// when there is no legacy configuration metadata to remove.
export function projectGuiCase<T>(value: T): T {
  let changed = false;
  const json = JSON.stringify(value, function (key, entry) {
    if (key === 'configChain' || key === 'config_chain'
      || ((key === 'paramOrigin' || key === 'param_origin') && (this.configChain || this.config_chain))) {
      changed = true;
      return undefined;
    }
    return entry;
  });
  return changed ? JSON.parse(json) as T : value;
}

import type { MessageStep, TestStep } from '../types/ie';

/** Refresh packet annotations only when packet identity matches; retain authored content. */
export function refreshAccessEvidence(saved: TestStep[], fresh: TestStep[]): TestStep[] {
  const index = new Map(fresh.filter((s): s is MessageStep => s.type === 'message').map(s => [s.id, s]));
  let changed = false;
  const result = saved.map(step => {
    if (step.type !== 'message' || !step.capture) return step;
    const current = index.get(step.id)?.capture;
    if (!current || current.captureId !== step.capture.captureId || current.pcapSha256 !== step.capture.pcapSha256
      || JSON.stringify(current.frames) !== JSON.stringify(step.capture.frames)) return step;
    if (JSON.stringify([current.embeddedNas, current.radioNas, current.accessContext]) === JSON.stringify([step.capture.embeddedNas, step.capture.radioNas, step.capture.accessContext])) return step;
    changed = true;
    return { ...step, capture: { ...step.capture, embeddedNas: current.embeddedNas, radioNas: current.radioNas, accessContext: current.accessContext } };
  });
  return changed ? result : saved;
}

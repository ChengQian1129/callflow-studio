import type { MessageStep, TestStep } from '../types/ie';
import { diagnoseMessageLibraryMatch, type MessageLibraryMatchDiagnostic } from './messageLibraryReference';
import { capturedCarrierName } from './messagePresentation';

/** Only unique identity matches count as linked definitions; packet IDs are not library IDs. */
export function resolveCaseTruth(steps: readonly TestStep[], library: MessageStep[]) {
  const linkedIds = new Set<string>();
  const unresolved = new Map<string, { step: MessageStep; ambiguous: boolean; count: number; reason: MessageLibraryMatchDiagnostic['reason'] }>();
  let linkedOccurrences = 0;
  for (const step of steps) {
    if (step.type !== 'message') continue;
    const identity = step.truthContext ? { ...step, ...step.truthContext } : step;
    // The shared matcher already indexes definitions. Resolve each observation:
    // equal NAS labels/endpoints can belong to different physical carriers.
    const diagnostic = diagnoseMessageLibraryMatch(identity, library);
    const matches = diagnostic.candidates;
    if (matches.length === 1) {
      linkedIds.add(matches[0].id);
      linkedOccurrences += 1;
    } else {
      const key = JSON.stringify([identity.protocol, identity.messageName, capturedCarrierName(identity),
        identity.source, identity.target, identity.messageId, matches.map(match => match.id).sort()]);
      const existing = unresolved.get(key);
      if (existing) existing.count += 1;
      else unresolved.set(key, { step, ambiguous: matches.length > 1, count: 1, reason: diagnostic.reason });
    }
  }
  return { linkedIds, linkedOccurrences, unresolved: [...unresolved.values()] };
}

import type { TraceSelectionItem } from '../types/ai';
import type { IENode, MessageStep } from '../types/ie';
import { collectIETraceMatches, formatIEValue } from './ieTree';

export type IETraceSourceStep = Pick<MessageStep, 'id' | 'messageId' | 'messageName' | 'summary' | 'comment' | 'mandatoryIEs' | 'optionalIEs'> & {
  captureFields?: IENode[];
};

export function findIETraceOccurrences(
  steps: IETraceSourceStep[],
  target: { path: string[]; pathKey?: string; pathIds?: string[] },
): TraceSelectionItem['occurrences'] {
  if (!target.path.length) return [];

  return steps.flatMap((step, index) => {
    const capturedMatches = step.captureFields?.length
      ? collectIETraceMatches(step.captureFields, target.path, target.pathIds ?? [], target.pathKey)
      : [];
    const definitionNodes = [...(step.mandatoryIEs ?? []), ...(step.optionalIEs ?? [])];
    const definitionMatches = definitionNodes.length
      ? collectIETraceMatches(definitionNodes, target.path, target.pathIds ?? [], target.pathKey)
      : [];
    const matches = capturedMatches.length
      ? capturedMatches.map(match => ({ match, evidenceSource: 'capture' as const }))
      : definitionMatches.map(match => ({ match, evidenceSource: 'truth' as const }));

    return matches.map(({ match, evidenceSource }) => ({
      messageId: step.messageId || step.id,
      stepUid: step.id,
      index,
      label: `${index + 1}. ${step.messageName || step.summary || step.comment || 'Message'}`,
      iePath: match.path,
      value: formatIEValue(match.value),
      pathKey: match.pathKey,
      nodeId: match.nodeId,
      pathIds: match.pathIds,
      matchKind: match.matchKind,
      evidenceSource,
    }));
  });
}

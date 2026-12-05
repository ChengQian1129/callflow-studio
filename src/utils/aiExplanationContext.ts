import type {
  AIExplainOccurrenceTarget,
  AIExplainTarget,
  AIExplanation,
  PreviewSelection,
  PreviewSelectionItem,
} from '../types/ai';

const toOccurrenceTarget = (
  item: { stepUid?: string; messageId?: string; index: number; iePath?: string[]; pathKey?: string; nodeId?: string },
): AIExplainOccurrenceTarget => ({
  ...(item.stepUid ? { step_uid: item.stepUid } : {}),
  ...(item.messageId ? { message_id: item.messageId } : {}),
  index_in_flow: item.index,
  ...(item.iePath?.length ? { ie_path: item.iePath } : {}),
  ...(item.pathKey ? { ie_path_key: item.pathKey } : {}),
  ...(item.nodeId ? { node_id: item.nodeId } : {}),
});

export const buildAgentExplanation = (
  answerId: string,
  answer: string,
  selection?: PreviewSelection,
): AIExplanation[] => {
  if (!answer.trim() || selection?.items.length !== 1) return [];
  const item = selection.items[0];
  let target: AIExplainTarget;

  if (item.kind === 'message_step') {
    target = { kind: item.kind, ...toOccurrenceTarget(item) };
  } else if (item.kind === 'ie_field') {
    target = { kind: item.kind, ...toOccurrenceTarget(item), ie_name: item.label };
  } else {
    if (!item.occurrences.length) return [];
    const first = item.occurrences[0];
    target = {
      kind: item.kind,
      ...toOccurrenceTarget(first),
      ie_name: item.ieName,
      occurrence_refs: item.occurrences.map(toOccurrenceTarget),
    };
  }

  return [{ id: `agent-${answerId}`, target, details_md: answer.trim() }];
};

const occurrenceMatches = (
  target: AIExplainOccurrenceTarget,
  item: { stepUid?: string; messageId?: string; index: number },
): boolean => {
  if (target.step_uid) {
    return target.step_uid === item.stepUid &&
      (!target.message_id || target.message_id === item.messageId) &&
      (typeof target.index_in_flow !== 'number' || target.index_in_flow === item.index);
  }
  if (target.message_id && target.message_id !== item.messageId) return false;
  if (typeof target.index_in_flow === 'number' && target.index_in_flow !== item.index) return false;
  return Boolean(target.message_id || typeof target.index_in_flow === 'number');
};

const ieIdentityMatches = (target: AIExplainTarget, item: Extract<PreviewSelectionItem, { kind: 'ie_field' }>): boolean => {
  if (target.ie_path_key && item.pathKey) return target.ie_path_key === item.pathKey;
  if (target.node_id && item.nodeId) return target.node_id === item.nodeId;
  if (target.ie_path?.length && item.iePath?.length) {
    return target.ie_path.length === item.iePath.length && target.ie_path.every((part, index) => part === item.iePath[index]);
  }
  if (target.ie_name) return target.ie_name === item.label;
  return true;
};

export const explanationMatchesSelection = (
  explanation: AIExplanation,
  item: PreviewSelectionItem | null,
): boolean => {
  if (!item || explanation.target.kind !== item.kind) return false;
  const { target } = explanation;

  if (item.kind === 'message_step') return occurrenceMatches(target, item);
  if (item.kind === 'ie_field') return occurrenceMatches(target, item) && ieIdentityMatches(target, item);

  if (target.ie_name !== item.ieName) return false;
  if (!target.occurrence_refs?.length) return true;
  return target.occurrence_refs.length === item.occurrences.length &&
    target.occurrence_refs.every((reference) => item.occurrences.some((occurrence) => occurrenceMatches(reference, occurrence)));
};

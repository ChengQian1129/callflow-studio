import type { PreviewSelection, PreviewSelectionItem } from '../types/ai';
import type { IENode, MessageStep, TestStep } from '../types/ie';

type SelectedIeTarget = {
  messageId?: string;
  stepUid?: string;
  index?: number;
  label: string;
  path?: string[];
  nodeId?: string;
  pathIds?: string[];
};

const MAX_SELECTED_TRUTH_TARGETS = 12;
const MAX_TRUTH_DESCRIPTION_CHARS = 1200;

export interface SelectedIeTruth {
  messageId: string | null;
  path: string[];
  description: string | null;
  reference?: string;
}

export interface SelectedIeTruthResolution {
  items: SelectedIeTruth[];
  omittedCount: number;
}

const normalizePath = (parts: string[]) => parts.map((part) => part.trim().toLowerCase());

const readTargets = (items: PreviewSelectionItem[]): SelectedIeTarget[] => {
  const targets: SelectedIeTarget[] = [];
  items.forEach((item) => {
    if (item.kind === 'ie_field') {
      targets.push({
        messageId: item.messageId,
        stepUid: item.stepUid,
        index: item.index,
        label: item.label || item.iePath.join(' / ') || 'Selected IE',
        path: item.iePath,
        nodeId: item.nodeId,
        pathIds: item.pathIds,
      });
    } else if (item.kind === 'ie_trace') {
      item.occurrences.forEach((occurrence) => targets.push({
        messageId: occurrence.messageId,
        stepUid: occurrence.stepUid,
        index: occurrence.index,
        label: item.ieName || occurrence.iePath?.join(' / ') || 'Traced IE',
        path: occurrence.iePath,
        nodeId: occurrence.nodeId,
        pathIds: occurrence.pathIds,
      }));
    }
  });
  return targets;
};

const findSelectedNode = (step: MessageStep, target: SelectedIeTarget): { node: IENode; path: string[] } | null => {
  const targetPath = target.path?.length ? normalizePath(target.path) : normalizePath([target.label]);
  const targetIds = target.pathIds?.filter(Boolean) ?? [];
  // Captured selections refer to decoder paths; never substitute a similarly named definition node.
  const roots = step.capture ? step.capture.fields : [...(step.mandatoryIEs ?? []), ...(step.optionalIEs ?? [])];
  const candidates: { node: IENode; path: string[]; ids: string[] }[] = [];
  const visit = (nodes: IENode[], labels: string[] = [], ids: string[] = []) => {
    for (let index = 0; index < nodes.length; index += 1) {
      const node = nodes[index];
      const path = [...labels, node.label];
      const pathIds = [...ids, node.id || `${node.label || 'node'}-${index}`];
      candidates.push({ node, path, ids: pathIds });
      if (node.type === 'container') {
        visit(node.children ?? [], path, pathIds);
      }
    }
  };

  visit(roots);
  const idMatch = candidates.find(({ node }) => target.nodeId && node.id === target.nodeId);
  if (idMatch) return idMatch;
  const pathIdMatch = candidates.find(({ ids }) =>
    targetIds.length === ids.length && targetIds.every((id, index) => id === ids[index]),
  );
  if (pathIdMatch) return pathIdMatch;
  const labelMatches = candidates.filter(({ path }) =>
    targetPath.length === path.length && targetPath.every((part, index) => part === path[index].trim().toLowerCase()),
  );
  return labelMatches.length === 1 ? labelMatches[0] : null;
};

const messageIdForStep = (step: TestStep) => step.type === 'message' ? step.messageId || step.id : null;
const stepMatchesMessageId = (step: TestStep, messageId: string) =>
  step.type === 'message' && (step.messageId === messageId || step.id === messageId);

export const resolveSelectedIeTruths = (
  selection?: PreviewSelection | null,
  steps: readonly TestStep[] = [],
  selectedMessageStep?: MessageStep | null,
): SelectedIeTruthResolution => {
  if (!selection?.items?.length) return { items: [], omittedCount: 0 };
  const allTargets = readTargets(selection.items);
  if (!allTargets.length) return { items: [], omittedCount: 0 };

  const uniqueTargets = new Map<string, SelectedIeTarget>();
  allTargets.forEach((target) => {
    const key = [target.stepUid, target.index, target.messageId, target.nodeId, target.pathIds?.join('>'), target.path?.join('>')].join('|');
    if (!uniqueTargets.has(key)) uniqueTargets.set(key, target);
  });
  const targets = Array.from(uniqueTargets.values());
  const omittedCount = Math.max(0, targets.length - MAX_SELECTED_TRUTH_TARGETS);
  const boundedTargets = targets.slice(0, MAX_SELECTED_TRUTH_TARGETS);
  const availableSteps = selectedMessageStep
    ? [selectedMessageStep, ...steps.filter((step) => step.id !== selectedMessageStep.id)]
    : steps;
  const items = boundedTargets.map((target): SelectedIeTruth => {
    const messageId = target.messageId || (boundedTargets.length === 1 && selectedMessageStep ? messageIdForStep(selectedMessageStep) : null);
    const candidates = availableSteps.filter((candidate): candidate is MessageStep =>
      candidate.type === 'message' && Boolean(messageId && stepMatchesMessageId(candidate, messageId)),
    );
    const indexedStep = steps.filter((step) => step.type === 'message')[target.index ?? -1];
    // REGISTER and many other messages recur: bind Truth to the selected occurrence.
    const step = target.stepUid
      ? candidates.find((candidate) => candidate.id === target.stepUid)
      : indexedStep && candidates.includes(indexedStep as MessageStep)
        ? indexedStep as MessageStep
        : candidates.length === 1 ? candidates[0] : undefined;
    const nodeMatch = step ? findSelectedNode(step, target) : null;
    const path = nodeMatch?.path ?? (target.path?.length ? target.path : [target.label]);
    const node = nodeMatch?.node;
    const description = (!step?.capture || node?.descriptionSource === 'truth' || node?.decoderDescription)
      ? node?.description?.trim() : undefined;
    return {
      messageId,
      path,
      reference: step?.primary_ref ? [step.primary_ref.ts && `TS ${step.primary_ref.ts}`,
        step.primary_ref.section || step.primary_ref.clause, step.primary_ref.version, step.primary_ref.release].filter(Boolean).join(' · ') : undefined,
      description: description
        ? description.length > MAX_TRUTH_DESCRIPTION_CHARS
          ? `${description.slice(0, MAX_TRUTH_DESCRIPTION_CHARS)} ... (truncated)`
          : description
        : null,
    };
  });

  return { items, omittedCount };
};

export const buildSelectedTruthContext = (
  selection?: PreviewSelection | null,
  steps: readonly TestStep[] = [],
  selectedMessageStep?: MessageStep | null,
): string => {
  const resolved = resolveSelectedIeTruths(selection, steps, selectedMessageStep);
  if (!resolved.items.length) return '';

  const lines = [
    'Selected IE linked Truth (definition reference; this is not capture evidence):',
    ...resolved.items.map(({ messageId, path, description, reference }) => {
      const location = [messageId ? `message_id=${messageId}` : null, `IE=${path.join(' / ')}`]
        .filter(Boolean)
        .join(' | ');
      return description
        ? `- ${location} | Truth: ${description}${reference ? ` | Message definition reference: ${reference}` : ''}`
        : `- ${location} | Linked Truth description is unavailable in the loaded case context; do not infer a Truth-specific claim.`;
    }),
  ];

  if (resolved.omittedCount) lines.push(`- ${resolved.omittedCount} additional selected IE occurrence(s) omitted.`);
  return lines.join('\n');
};

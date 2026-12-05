import type { MessageStep, TestStep } from '../types/ie';
import { flowNotes, flowSteps, notePlacement, type FlowNote } from './flowContent';

export type PreviewMessageGroup = {
  id: string;
  title: string;
  memberIds: readonly string[];
  summary?: string;
  kind?: 'discovery';
};

export function readingGroupRun(steps: readonly TestStep[], anchor: MessageStep): MessageStep[] {
  const timeline = flowSteps(steps);
  const start = timeline.findIndex(step => step.id === anchor.id);
  if (start < 0 || !anchor.capture?.captureId || !anchor.capture.pcapSha256) return [];
  const run: MessageStep[] = [];
  const observed = new Set<string>();
  for (let index = start; index < timeline.length; index++) {
    const step = timeline[index];
    if (step.type !== 'message' || step.isEnabled === false || !step.capture
      || step.capture.captureId !== anchor.capture.captureId || step.capture.pcapSha256 !== anchor.capture.pcapSha256
      || step.capture.assetId !== anchor.capture.assetId || step.procedureInstanceId !== anchor.procedureInstanceId
      || (index !== start && step.readingGroup) || !step.capture.messageIds?.length
      || step.capture.messageIds.some(id => observed.has(id))) break;
    for (const id of step.capture.messageIds) observed.add(id);
    run.push(step);
  }
  return run;
}

export function authoredReadingGroup(steps: readonly TestStep[], anchor: MessageStep): PreviewMessageGroup | undefined {
  const group = anchor.readingGroup;
  if (!group || typeof group.title !== 'string' || !group.title.trim() || !Array.isArray(group.memberIds)
    || group.memberIds.length < 2 || group.memberIds[0] !== anchor.id) return;
  const run = readingGroupRun(steps, anchor);
  if (!group.memberIds.every((id, index) => run[index]?.id === id)) return;
  return { id: `reading:${anchor.id}`, title: group.title.trim(), memberIds: group.memberIds, summary: `${group.memberIds.length} messages` };
}

export function readingGroupBlockingNote(notes: readonly FlowNote[], memberIds: readonly string[]): FlowNote | undefined {
  const members = new Set(memberIds);
  const first = memberIds[0], last = memberIds[memberIds.length - 1];
  return notes.find(note => {
    const { annotation } = note;
    const placement = annotation.placement;
    if (notePlacement(note) === 'field' || (placement?.kind === 'steps' && placement.detailsOnly)) return false;
    if (placement && placement.kind !== 'steps') {
      return (!!placement.afterStepId && members.has(placement.afterStepId) && placement.afterStepId !== last)
        || (!!placement.beforeStepId && members.has(placement.beforeStepId) && placement.beforeStepId !== first);
    }
    const targets = new Set(annotation.targetStepIds);
    return memberIds.some(id => targets.has(id)) && !memberIds.every(id => targets.has(id));
  });
}

export function projectAuthoredReadingGroups(source: readonly TestStep[], timeline: readonly TestStep[]): PreviewMessageGroup[] {
  const projected = new Map(timeline.map(step => [step.id, step]));
  const original = new Map(source.map(step => [step.id, step]));
  const notes = flowNotes(source);
  return source.flatMap(step => {
    const group = step.type === 'message' ? authoredReadingGroup(source, step) : undefined;
    if (!group || !group.memberIds.every(id => {
      const before = original.get(id), after = projected.get(id);
      return before?.type === 'message' && after?.type === 'message' && before.capture === after.capture;
    })) return [];
    return readingGroupBlockingNote(notes, group.memberIds) ? [] : [group];
  });
}

export function resolvePreviewMessageGroups(
  timeline: readonly TestStep[],
  candidates: readonly PreviewMessageGroup[],
  visibleIds: ReadonlySet<string>,
  decisionStepId?: string,
) {
  const indices = new Map<string, number>();
  timeline.forEach((step, index) => indices.set(step.id, indices.has(step.id) ? -1 : index));
  const valid = candidates.filter(group => {
    const first = indices.get(group.memberIds[0]);
    return group.memberIds.length > 1 && first !== undefined && first >= 0
      && group.memberIds.every((id, offset) => id !== decisionStepId && indices.get(id) === first + offset
        && timeline[first + offset]?.type === 'message');
  });
  const countByGroup = new Map<string, number>();
  const countByMember = new Map<string, number>();
  for (const group of valid) {
    countByGroup.set(group.id, (countByGroup.get(group.id) ?? 0) + 1);
    for (const id of group.memberIds) countByMember.set(id, (countByMember.get(id) ?? 0) + 1);
  }
  const byFirst = new Map<string, PreviewMessageGroup>();
  const byMember = new Map<string, PreviewMessageGroup>();
  for (const group of valid) {
    if (countByGroup.get(group.id) !== 1
      || !group.memberIds.every(id => countByMember.get(id) === 1 && visibleIds.has(id))) continue;
    byFirst.set(group.memberIds[0], group);
    for (const id of group.memberIds) byMember.set(id, group);
  }
  return { byFirst, byMember };
}

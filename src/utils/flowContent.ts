import type { GenericStep, MessageStep, TestStep } from '../types/ie';
import { canOpenDescriptionField, messageDescriptionFields, resolveDescriptionField } from './descriptionFields';

export type FlowNote = GenericStep & { annotation: NonNullable<GenericStep['annotation']> };
export type FlowStep = Exclude<TestStep, FlowNote>;

export type DescriptionResolution = {
  sourceTargetIds: string[];
  renderedTargetIds: Set<string>;
  renderedBoundaryIds: Set<string>;
  missingSourceTargetIds: string[];
  hiddenSourceTargetIds: string[];
  invalidBoundary: boolean;
  status: 'context' | 'resolved' | 'hidden' | 'invalid';
};

/** Resolve a rendered Preview row back to the stable source step IDs it represents. */
export function sourceStepIdsForProjectedStep(projectedStep: TestStep, sourceSteps: readonly TestStep[]): string[] {
  if (sourceSteps.some(step => step.id === projectedStep.id)) return [projectedStep.id];
  if (projectedStep.type !== 'message') return [];
  const routedId = projectedStep.previewRouting?.originalStepId;
  if (routedId && sourceSteps.some(step => step.id === routedId)) return [routedId];
  const projectedCapture = projectedStep.capture;
  if (!projectedCapture) return [];
  const projectedMessageIds = new Set([
    ...projectedCapture.messageIds,
    ...(projectedCapture.scpRelay?.hops ?? []).flatMap(hop => hop.messageIds),
  ]);
  return sourceSteps
    .filter((step): step is MessageStep => step.type === 'message' && Boolean(step.capture))
    .filter(step => {
      const capture = step.capture!;
      if (capture.captureId !== projectedCapture.captureId) return false;
      if (projectedCapture.pcapSha256 && capture.pcapSha256 && projectedCapture.pcapSha256 !== capture.pcapSha256) return false;
      return capture.messageIds.some(id => projectedMessageIds.has(id));
    })
    .map(step => step.id);
}

export function isFlowNote(step: TestStep | null | undefined): step is FlowNote {
  return step?.type === 'generic' && !!step.annotation;
}

export function flowSteps(steps: readonly TestStep[]): FlowStep[] {
  return steps.filter((step): step is FlowStep => !isFlowNote(step));
}

export function flowNotes(steps: readonly TestStep[], ownerId?: string | null): FlowNote[] {
  return steps.filter(isFlowNote)
    .filter(note => ownerId === undefined || (ownerId === null ? !note.procedureInstanceId : note.procedureInstanceId === ownerId))
    .sort((left, right) => (left.annotation.documentOrder ?? left.stepNumber) - (right.annotation.documentOrder ?? right.stepNumber));
}

export function notePlacement(note: FlowNote): 'owner' | 'steps' | 'field' | 'between' | 'node' | 'reference' {
  if (note.annotation.fieldPath !== undefined) return 'field';
  return note.annotation.placement?.kind ?? (note.annotation.targetStepIds?.length ? 'steps' : 'owner');
}

/** Anchors use definition IDs, so reordering or renumbering never changes their meaning. */
export function noteStepIds(note: FlowNote): string[] {
  const placement = note.annotation.placement;
  return [...new Set(placement && placement.kind !== 'steps'
    ? [placement.afterStepId, placement.beforeStepId].filter((id): id is string => !!id)
    : note.annotation.targetStepIds ?? [])];
}

export function notesForStep(steps: readonly TestStep[], stepId: string): FlowNote[] {
  return flowNotes(steps).filter(note => noteStepIds(note).includes(stepId));
}

export function noteLinkedStepIds(note: FlowNote): string[] {
  return note.annotation.evidenceStepIds ?? noteStepIds(note);
}

export function describedStepIds(note: FlowNote | undefined, steps: readonly TestStep[]): string[] {
  if (!note) return [];
  // Owner descriptions provide context and must not recolor every row in the
  // Case or Procedure. Only explicit step/range anchors create visual targets.
  if (notePlacement(note) !== 'steps') return [];
  return noteStepIds(note);
}

/** Resolve authored relay legs and folded captured rows back to the note's stable definition IDs. */
export function projectNoteStepIds(ids: readonly string[], sourceSteps: readonly TestStep[], projectedSteps: readonly TestStep[]): Set<string> {
  const targets = new Set(ids);
  const captureIds = new Set(sourceSteps.filter(step => targets.has(step.id)).flatMap(step => step.type === 'message' && step.capture
    ? step.capture.messageIds.map(id => `${step.capture!.captureId}:${id}`) : []));
  return new Set(projectedSteps.filter(step => targets.has(step.id) || (step.type === 'message' && (
    targets.has(step.previewRouting?.originalStepId ?? step.id)
    || step.capture?.messageIds.some(id => captureIds.has(`${step.capture!.captureId}:${id}`))
  ))).map(step => step.id));
}

/** Resolve one description against the source and currently rendered Preview rows. */
export function resolveDescription(
  note: FlowNote,
  sourceSteps: readonly TestStep[],
  projectedSteps: readonly TestStep[],
): DescriptionResolution {
  const sourceFlow = flowSteps(sourceSteps);
  const sourceIds = new Set(sourceFlow.map(step => step.id));
  const sourceTargetIds = noteStepIds(note);
  const missingSourceTargetIds = sourceTargetIds.filter(id => !sourceIds.has(id));
  const projectedTargetIds = projectNoteStepIds(sourceTargetIds, sourceSteps, projectedSteps);
  const hiddenSourceTargetIds = sourceTargetIds.filter(id =>
    !missingSourceTargetIds.includes(id)
    && projectNoteStepIds([id], sourceSteps, projectedSteps).size === 0,
  );
  const placement = note.annotation.placement;
  const positions = new Map(sourceFlow.map((step, index) => [step.id, index]));
  const positioned = placement && placement.kind !== 'steps';
  const invalidBoundary = positioned && (
      (!placement.afterStepId && !placement.beforeStepId)
      || (placement.kind === 'between' && (!placement.afterStepId || !placement.beforeStepId))
      || (placement.afterStepId && !positions.has(placement.afterStepId))
      || (placement.beforeStepId && !positions.has(placement.beforeStepId))
      || (placement.afterStepId && placement.beforeStepId && positions.get(placement.afterStepId)! >= positions.get(placement.beforeStepId)!)
      || (placement.kind === 'node' && !placement.participantId)
      || (placement.kind === 'reference' && (!placement.startParticipantId || !placement.endParticipantId || placement.startParticipantId === placement.endParticipantId)));
  const renderedBoundaryIds = positioned
    ? projectNoteStepIds([placement.afterStepId, placement.beforeStepId].filter((id): id is string => !!id), sourceSteps, projectedSteps)
    : new Set<string>();
  const status = missingSourceTargetIds.length || invalidBoundary || (notePlacement(note) === 'steps' && !sourceTargetIds.length)
    ? 'invalid'
    : !sourceTargetIds.length
      ? 'context'
      : hiddenSourceTargetIds.length && projectedTargetIds.size === 0
        ? 'hidden'
        : 'resolved';
  return {
    sourceTargetIds,
    renderedTargetIds: positioned ? new Set<string>() : projectedTargetIds,
    renderedBoundaryIds,
    missingSourceTargetIds,
    hiddenSourceTargetIds,
    invalidBoundary: Boolean(invalidBoundary),
    status,
  };
}

/** Compact status copy for the existing description/detail surfaces. */
export function descriptionResolutionMessage(
  note: FlowNote,
  sourceSteps: readonly TestStep[],
  projectedSteps: readonly TestStep[] = sourceSteps,
): string | undefined {
  const resolution = resolveDescription(note, sourceSteps, projectedSteps);
  if (resolution.status === 'context') {
    return note.procedureInstanceId
      ? 'Procedure description: context only'
      : 'Case description: no individual message target';
  }
  if (resolution.status === 'hidden') return 'Target hidden by current projection';
  if (resolution.status === 'invalid') {
    if (resolution.missingSourceTargetIds.length) return 'Referenced step unavailable';
    if (resolution.invalidBoundary) return 'Description boundaries are out of order';
    return 'Choose at least one step';
  }
  if (resolution.hiddenSourceTargetIds.length) return 'Some targets hidden by current projection';
  return undefined;
}

export function noteScopeLabel(note: FlowNote, steps: readonly TestStep[]): string {
  if (note.annotation.fieldPath !== undefined) {
    const target = steps.find(item => item.id === note.annotation.targetStepIds?.[0]);
    const field = target?.type === 'message' && resolveDescriptionField(messageDescriptionFields(target), note.annotation.fieldPath);
    return field ? `Field · ${field.label}` : 'Message field';
  }
  const placement = note.annotation.placement;
  const name = (id?: string) => {
    const step = steps.find(item => item.id === id && !isFlowNote(item));
    return step ? step.type === 'message' ? step.messageName : step.title : id ? 'Unavailable step' : 'Choose step';
  };
  if (placement && placement.kind !== 'steps') {
    const position = placement.afterStepId && placement.beforeStepId ? `Between ${name(placement.afterStepId)} → ${name(placement.beforeStepId)}`
      : placement.afterStepId ? `After ${name(placement.afterStepId)}` : `Before ${name(placement.beforeStepId)}`;
    if (placement.kind === 'node') return `${placement.participantId || 'Choose node'} · ${position}`;
    if (placement.kind === 'between' && placement.participantId) return `${placement.participantId} · ${position}`;
    if (placement.kind === 'reference') return `Procedure reference · ${placement.startParticipantId || 'Choose start node'} → ${placement.endParticipantId || 'Choose end node'} · ${position}`;
    return position;
  }
  if (notePlacement(note) === 'steps') {
    const count = note.annotation.targetStepIds?.length ?? 0;
    return count === 1 ? `Applies to ${name(note.annotation.targetStepIds?.[0])}` : `Applies to ${count} steps`;
  }
  return note.procedureInstanceId ? `Procedure · ${note.procedureTitle || 'Untitled procedure'}` : 'Case note';
}

export function notePlacementIssue(note: FlowNote, steps: readonly TestStep[]): string | undefined {
  const ids = noteStepIds(note);
  const available = flowSteps(steps);
  if (ids.some(id => !available.some(step => step.id === id))) return 'A referenced step is unavailable. Update the description scope.';
  const placement = note.annotation.placement;
  if (note.annotation.fieldPath !== undefined) {
    if (ids.length !== 1) return 'Choose one message.';
    if (!note.annotation.fieldPath.length) return 'Choose a field in this message.';
    const message = available.find(step => step.id === ids[0]);
    if (message?.type !== 'message') return 'Referenced message unavailable.';
    if (!canOpenDescriptionField(message, note.annotation.fieldPath)) return 'Referenced field unavailable.';
  }
  if (placement && placement.kind !== 'steps') {
    if (placement.kind === 'node' && !placement.participantId) return 'Choose the node this description belongs to.';
    if (placement.kind === 'reference' && (!placement.startParticipantId || !placement.endParticipantId || placement.startParticipantId === placement.endParticipantId)) return 'Choose two different nodes for the reference span.';
    if ((!placement.afterStepId && !placement.beforeStepId) || (placement.kind === 'between' && (!placement.afterStepId || !placement.beforeStepId))) return placement.kind === 'between' ? 'Choose both boundary steps.' : 'Choose at least one boundary step.';
    if (placement.afterStepId && placement.beforeStepId && available.findIndex(step => step.id === placement.afterStepId) >= available.findIndex(step => step.id === placement.beforeStepId)) return 'The ending step must follow the starting step.';
  } else if (notePlacement(note) === 'steps' && !ids.length) return 'Choose at least one step.';
}

/** Reorder the reading document without moving messages or operations. */
export function moveFlowNote(steps: TestStep[], id: string, direction: -1 | 1): TestStep[] {
  const notes = flowNotes(steps);
  const selected = notes.find(note => note.id === id);
  if (!selected) return steps;
  const siblings = flowNotes(steps, selected.procedureInstanceId ?? null);
  const index = siblings.findIndex(note => note.id === id);
  const nextIndex = index + direction;
  if (nextIndex < 0 || nextIndex >= siblings.length) return steps;
  const sourceIndex = notes.indexOf(selected);
  const targetIndex = notes.indexOf(siblings[nextIndex]);
  [notes[sourceIndex], notes[targetIndex]] = [notes[targetIndex], notes[sourceIndex]];
  const order = new Map(notes.map((note, i) => [note.id, i + 1]));
  return steps.map(step => isFlowNote(step) ? { ...step, annotation: { ...step.annotation, documentOrder: order.get(step.id) } } : step);
}

export function flowCounts(steps: readonly TestStep[]) {
  const notes = steps.filter(isFlowNote);
  const operations = steps.filter(step => step.type === 'generic' && !step.annotation);
  return {
    messages: steps.filter(step => step.type === 'message').length,
    operations: operations.filter(step => step.type === 'generic' && step.operation?.phase !== 'precondition').length,
    preconditions: operations.filter(step => step.type === 'generic' && step.operation?.phase === 'precondition').length,
    notes: notes.length,
  };
}

/** Clone associated notes alongside a cloned set of steps without changing capture identities. */
export function cloneFlowSteps(
  steps: readonly TestStep[],
  options: { id: (step: TestStep, index: number) => string; procedureInstanceId?: string; procedureTitle?: string; procedureSource?: TestStep['procedureSource']; stepNumber?: (step: TestStep, index: number) => number },
): TestStep[] {
  const idMap = new Map(steps.map((step, index) => [step.id, options.id(step, index)]));
  return steps.map((source, index) => {
    const step = JSON.parse(JSON.stringify(source)) as TestStep;
    step.id = idMap.get(source.id)!;
    step.stepNumber = options.stepNumber?.(source, index) ?? index + 1;
    if (step.type === 'message' && step.readingGroup) {
      const group = step.readingGroup;
      step.readingGroup = Array.isArray(group.memberIds) && group.memberIds.every(id => idMap.has(id))
        ? { ...group, memberIds: group.memberIds.map(id => idMap.get(id)!) } : undefined;
    }
    if (options.procedureInstanceId !== undefined) {
      step.procedureInstanceId = options.procedureInstanceId;
      step.procedureTitle = options.procedureTitle;
      step.procedureSource = options.procedureSource;
    }
    if (isFlowNote(source)) {
      if (step.type === 'generic' && step.annotation) {
        if (source.annotation.targetStepIds) step.annotation.targetStepIds = source.annotation.targetStepIds.map(targetId => idMap.get(targetId) ?? targetId);
        if (source.annotation.evidenceStepIds) step.annotation.evidenceStepIds = source.annotation.evidenceStepIds.map(targetId => idMap.get(targetId) ?? targetId);
        const placement = source.annotation.placement;
        if (placement && placement.kind !== 'steps') step.annotation.placement = {
          ...placement,
          afterStepId: placement.afterStepId ? idMap.get(placement.afterStepId) ?? placement.afterStepId : undefined,
          beforeStepId: placement.beforeStepId ? idMap.get(placement.beforeStepId) ?? placement.beforeStepId : undefined,
        };
        const reference = source.annotation.reference;
        if (reference?.procedureInstanceId && options.procedureInstanceId !== undefined && reference.procedureInstanceId === source.procedureInstanceId) {
          step.annotation.reference = { ...reference, procedureInstanceId: options.procedureInstanceId };
        }
      }
    } else if (step.type === 'generic' && step.operation?.relatedStepIds) {
      step.operation = { ...step.operation, relatedStepIds: step.operation.relatedStepIds.map(targetId => idMap.get(targetId) ?? targetId) };
    }
    return step;
  });
}

/** Destinations are explicit and separate from diagram coverage. Never render
 * an imported executable URL as a link. The original value remains editable. */
export function descriptionReferenceHref(value: string | undefined): string | undefined {
  const href = value?.trim();
  if (!href || /[\u0000-\u0020\u007f\\]/.test(href)) return;
  if (/^https?:\/\//i.test(href)) { try { const url = new URL(href); if (url.hostname) return href; } catch { /* unavailable destination */ } }
  else if (/^(?:\/(?!\/)|\.\.?\/|#)/.test(href)) return href;
}

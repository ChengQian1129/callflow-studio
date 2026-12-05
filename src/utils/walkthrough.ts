import type { MessageStep, TestStep } from '../types/ie';
import { messageDescriptionFields, resolveDescriptionField } from './descriptionFields';
import { flowNotes, isFlowNote, type FlowNote } from './flowContent';
import { authoredReadingGroup, readingGroupBlockingNote } from './previewMessageGroups';
import { valuesEqual } from './buildFlowHistory';

export type WalkthroughMessage = { captureId: string; stepId: string };

export type WalkthroughTarget =
  | ({ kind: 'message' | 'group' } & WalkthroughMessage)
  | ({ kind: 'field'; path: string[] } & WalkthroughMessage)
  | { kind: 'note'; noteId: string };

export interface WalkthroughStep {
  id: string;
  title: string;
  text?: string;
  focus?: WalkthroughTarget;
  related?: WalkthroughTarget[];
}

export interface Walkthrough {
  version: 1;
  id: string;
  title: string;
  recordingId?: string;
  steps: WalkthroughStep[];
}

export interface WalkthroughBinding {
  caseId: string;
  revision: string;
  recordingId?: string;
}

export interface WalkthroughRecording {
  id?: string;
  label?: string;
  steps: readonly TestStep[];
}

export type WalkthroughContext = Omit<WalkthroughBinding, 'recordingId'> & {
  recordings: readonly WalkthroughRecording[];
};

export type WalkthroughLink = { id: string; stepId: string; revision: string };

export type ResolvedWalkthroughTarget =
  | { kind: 'message'; message: MessageStep }
  | { kind: 'field'; message: MessageStep; path: string[]; label: string }
  | { kind: 'note'; note: FlowNote }
  | { kind: 'group'; message: MessageStep; memberIds: readonly string[]; label: string };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const hasText = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
const onlyKeys = (object: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(object).every(key => keys.includes(key));

function isTarget(value: unknown): value is WalkthroughTarget {
  if (!isRecord(value)) return false;
  if (value.kind === 'note') return onlyKeys(value, ['kind', 'noteId']) && hasText(value.noteId);
  if (!hasText(value.captureId) || !hasText(value.stepId)) return false;
  if (value.kind === 'field') {
    return onlyKeys(value, ['kind', 'captureId', 'stepId', 'path'])
      && Array.isArray(value.path) && value.path.length > 0 && value.path.every(hasText);
  }
  return (value.kind === 'message' || value.kind === 'group') && onlyKeys(value, ['kind', 'captureId', 'stepId']);
}

function isStep(value: unknown): value is WalkthroughStep {
  return isRecord(value) && onlyKeys(value, ['id', 'title', 'text', 'focus', 'related'])
    && hasText(value.id) && typeof value.title === 'string'
    && (value.text === undefined || typeof value.text === 'string')
    && (value.focus === undefined || isTarget(value.focus))
    && (value.related === undefined || (Array.isArray(value.related) && value.related.every(isTarget)));
}

function isWalkthrough(value: unknown): value is Walkthrough {
  return isRecord(value) && onlyKeys(value, ['version', 'id', 'title', 'recordingId', 'steps'])
    && value.version === 1 && hasText(value.id) && typeof value.title === 'string'
    && (value.recordingId === undefined || hasText(value.recordingId))
    && Array.isArray(value.steps) && value.steps.every(isStep)
    && new Set(value.steps.map(step => step.id)).size === value.steps.length;
}

export function readWalkthroughs(value: unknown): Walkthrough[] | undefined {
  if (!Array.isArray(value) || !value.every(isWalkthrough)) return;
  if (new Set(value.map(guide => guide.id)).size !== value.length) return;
  return value;
}

export function readWalkthroughBinding(value: unknown): WalkthroughBinding | undefined {
  if (!isRecord(value) || !onlyKeys(value, ['caseId', 'revision', 'recordingId'])
    || !hasText(value.caseId) || !hasText(value.revision)
    || (value.recordingId !== undefined && !hasText(value.recordingId))) return;
  return { caseId: value.caseId, revision: value.revision,
    ...(value.recordingId ? { recordingId: value.recordingId } : {}) };
}

export function canCarryWalkthroughs(from?: WalkthroughBinding, to?: WalkthroughBinding): boolean {
  return Boolean(from && to && from.caseId === to.caseId
    && (from.recordingId !== to.recordingId || from.revision !== to.revision));
}

export function walkthroughOutlines(guides: readonly Walkthrough[], from: WalkthroughBinding, to: WalkthroughBinding): Walkthrough[] {
  if (!canCarryWalkthroughs(from, to)) return [];
  return guides.filter(guide => guide.recordingId === from.recordingId).map(guide => ({
    version: guide.version, id: guide.id, title: guide.title,
    ...(to.recordingId !== undefined ? { recordingId: to.recordingId } : {}),
    steps: guide.steps.map(step => ({ id: step.id, title: step.title,
      ...(step.text !== undefined ? { text: step.text } : {}) })),
  }));
}

export function walkthroughRecording(context: WalkthroughContext, recordingId?: string) {
  const matches = context.recordings.filter(recording => recording.id === recordingId);
  return matches.length === 1 ? matches[0] : undefined;
}

export function resolveWalkthroughTarget(
  recording: WalkthroughRecording, target: WalkthroughTarget,
): ResolvedWalkthroughTarget | undefined {
  if (target.kind === 'note') {
    const matches = recording.steps.filter(step => step.id === target.noteId);
    return matches.length === 1 && isFlowNote(matches[0]) ? { kind: 'note', note: matches[0] } : undefined;
  }
  const matches = recording.steps.filter(step => step.id === target.stepId);
  const message = matches.length === 1 && matches[0].type === 'message' ? matches[0] : undefined;
  if (!message || message.isEnabled === false || message.capture?.captureId !== target.captureId) return;
  if (target.kind === 'field') {
    const field = resolveDescriptionField(messageDescriptionFields(message), target.path);
    return field && { kind: 'field', message, path: target.path, label: field.label };
  }
  if (target.kind === 'group') {
    const group = authoredReadingGroup(recording.steps, message);
    if (!group || group.memberIds.some(id => recording.steps.filter(step => step.id === id).length !== 1)
      || readingGroupBlockingNote(flowNotes(recording.steps), group.memberIds)) return;
    return { kind: 'group', message, memberIds: group.memberIds, label: group.title };
  }
  return { kind: 'message', message };
}

export function resolveWalkthrough(context: WalkthroughContext, guide: Walkthrough) {
  const recording = walkthroughRecording(context, guide.recordingId);
  return guide.steps.map(step => ({
    step,
    focus: recording && step.focus && resolveWalkthroughTarget(recording, step.focus),
    related: (step.related ?? []).map(target => recording && resolveWalkthroughTarget(recording, target)),
  }));
}

export function canRebindWalkthroughSource(current: WalkthroughContext, latest: WalkthroughContext,
  recordingId: string | undefined, guides: readonly Walkthrough[]): boolean {
  if (current.caseId !== latest.caseId) return false;
  const before = walkthroughRecording(current, recordingId);
  const after = walkthroughRecording(latest, recordingId);
  if (!before || !after) return false;
  const captureKeys = (recording: WalkthroughRecording) => [...new Set(recording.steps.flatMap(step => {
    if (step.type !== 'message' || !step.capture) return [];
    const { captureId, pcapSha256 } = step.capture;
    return [captureId && pcapSha256 ? JSON.stringify([captureId, pcapSha256]) : null];
  }))];
  const oldCaptures = captureKeys(before);
  const newCaptures = captureKeys(after);
  if (!oldCaptures.length || oldCaptures.includes(null) || newCaptures.length !== oldCaptures.length
    || !oldCaptures.every(key => newCaptures.includes(key))) return false;

  const evidence = (recording: WalkthroughRecording, anchor: WalkthroughTarget) => {
    const target = resolveWalkthroughTarget(recording, anchor);
    if (!target) return;
    if (target.kind === 'note') return [target.note.title, target.note.annotation];
    const { message } = target;
    const detail = target.kind === 'field' ? resolveDescriptionField(messageDescriptionFields(message), target.path)
      : target.kind === 'group' ? [target.label, target.memberIds] : undefined;
    return [message.protocol, message.messageName, message.source, message.target,
      message.capture?.frames, message.capture?.messageIds, message.capture?.pcapSha256, detail];
  };
  return guides.every(guide => guide.recordingId === recordingId && guide.steps.every(step =>
    [...(step.focus ? [step.focus] : []), ...(step.related ?? [])].every(anchor => {
      const previous = evidence(before, anchor);
      return previous !== undefined && valuesEqual(previous, evidence(after, anchor));
    })));
}

export function validateWalkthroughProposal(context: WalkthroughContext, value: unknown):
  { guide: Walkthrough } | { error: string } {
  const invalid = { error: 'Invalid walkthrough proposal format.' };
  if (!isRecord(value) || !onlyKeys(value, ['binding', 'walkthrough'])) return invalid;
  const binding = readWalkthroughBinding(value.binding);
  const { walkthrough } = value;
  if (!binding || !isWalkthrough(walkthrough) || !hasText(walkthrough.title)
    || !walkthrough.steps.length || !walkthrough.steps.every(step => hasText(step.title) && step.focus)) return invalid;
  if (binding.caseId !== context.caseId || binding.revision !== context.revision) {
    return { error: 'The proposal belongs to a different Case or revision.' };
  }
  if (binding.recordingId !== walkthrough.recordingId || !walkthroughRecording(context, binding.recordingId)) {
    return { error: 'The proposal recording is unavailable.' };
  }
  const index = resolveWalkthrough(context, walkthrough).findIndex(entry => !entry.focus || entry.related.some(target => !target));
  if (index !== -1) {
    return { error: `Step ${index + 1} includes evidence that is unavailable or cannot be uniquely resolved in this recording.` };
  }
  return { guide: walkthrough };
}

export function readWalkthroughProposal(context: WalkthroughContext, value: unknown): Walkthrough | undefined {
  const result = validateWalkthroughProposal(context, value);
  return 'guide' in result ? result.guide : undefined;
}

export function walkthroughProposalContext(context: WalkthroughContext, recordingId: string | undefined, references: WalkthroughTarget[]) {
  const recording = walkthroughRecording(context, recordingId);
  if (!recording) return;
  const evidence = references.map(reference => {
    const target = resolveWalkthroughTarget(recording, reference);
    if (!target) return;
    if (target.kind === 'note') return { reference, title: target.note.title, description: target.note.annotation.text };
    const message = target.message;
    const field = target.kind === 'field' && resolveDescriptionField(messageDescriptionFields(message), target.path);
    return {
      reference, title: target.kind === 'field' || target.kind === 'group' ? target.label : message.messageName,
      message: message.messageName, source: message.source, receiver: message.target, frames: message.capture?.frames,
      ...(field && 'value' in field ? { value: field.value } : {}),
    };
  });
  if (evidence.some(entry => !entry)) return;
  return { binding: { caseId: context.caseId, revision: context.revision, recordingId }, evidence };
}

export function readWalkthroughLink(params: URLSearchParams): WalkthroughLink | undefined {
  const id = params.get('walkthrough');
  const stepId = params.get('walkthroughStep');
  const revision = params.get('walkthroughRevision');
  if (!id && !stepId && !revision) return;
  return { id: id ?? '', stepId: stepId ?? '', revision: revision ?? '' };
}

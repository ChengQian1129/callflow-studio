import type { IENode, MessageStep, TestStep } from '../types/ie';
import type { FlowNote } from './flowContent';
import { recordedOperationIsVisible } from './recordedOperationReading';
import { capturedMessageFields } from './capturedMessageFields';
import { resolveDescriptionField } from './descriptionFields';
import type { WalkthroughBinding, WalkthroughContext } from './walkthrough';

export type PublicCapturedStep = Pick<MessageStep,
  'id' | 'stepNumber' | 'protocol' | 'messageName' | 'source' | 'target' | 'direction' | 'capture' | 'readingGroup'> & {
  type?: 'message';
  background?: boolean;
  messageId?: string | null;
  mandatoryIEs?: IENode[];
  optionalIEs?: IENode[];
  isEnabled?: boolean;
};
type PublicAuthoredStep = { from: string; to: string; message: string; description: string };
type PublicOperation = {
  id: string;
  kind: 'action' | 'configuration' | 'wait';
  title: string;
  target?: string;
  description?: string;
  position: number;
  hasSourceDetail?: boolean;
  children?: IENode[];
  payloadFlow?: { direction: 'UL' | 'DL'; packetCount: number; path: string[] };
};

export interface PublicCase {
  id: string;
  title: string;
  content: PublicCaseContent;
  recordedScenarios?: RecordedScenarioSet;
  recordingDirectory?: { revision: string; captures: Record<string, string> };
  walkthroughs?: { revision: string; guides: unknown };
}

type PublicCaseContent = {
  description?: string;
  nodes?: string[];
  steps: Array<PublicAuthoredStep | PublicCapturedStep>;
  operations?: PublicOperation[];
  descriptions?: FlowNote[];
};

export type RecordedCondition = { label: string; value: string };

export type RecordedScenario = {
  id: string;
  label: string;
  conditions: RecordedCondition[];
  failure: string;
  result: string;
  ending: string;
  resultStepId: string;
  endingStepId: string;
  content?: PublicCaseContent;
};

export type RecordedDraft = { name: string; recordingLabel: string; steps: TestStep[]; walkthroughSource?: WalkthroughBinding };
export type CopyRecordedDraft = (draft: RecordedDraft, isSelected: () => boolean, carryWalkthroughs?: boolean) => Promise<void>;

export type CaseMessageTarget = { captureId: string; stepId: string; fieldId?: string };

export function resolveCaseMessage(item: PublicCase, target: CaseMessageTarget) {
  if (!target.captureId || !target.stepId) return undefined;
  const matches = (item.recordedScenarios?.items ?? [undefined]).flatMap(recording => {
    const content = recording?.content ?? item.content;
    return content.steps.flatMap(step => 'protocol' in step && step.type === 'message'
      && step.id === target.stepId && step.capture?.captureId === target.captureId
      ? [{ recording, step }] : []);
  });
  return matches.length === 1 ? matches[0] : undefined;
}

export function publicWalkthroughContext(item: PublicCase, revision: string): WalkthroughContext {
  return {
    caseId: item.id,
    revision,
    recordings: (item.recordedScenarios?.items ?? [undefined]).map(recording => ({
      id: recording?.id,
      label: recording?.label,
      steps: publicCaseSteps({ ...item, content: recording?.content ?? item.content }, true),
    })),
  };
}

export const sharedCasePcapUrl = (caseId: string, captureId: string) =>
  `/api/cases/${encodeURIComponent(caseId)}/captures/${encodeURIComponent(captureId)}/source-pcap`;

export async function loadDirectoryRecording(item: PublicCase, id: string, signal?: AbortSignal, authoring = false) {
  const directory = item.recordingDirectory;
  const captureId = directory?.captures[id];
  const set = item.recordedScenarios;
  const scenario = set?.items.find(recording => recording.id === id);
  if (!directory || !captureId || !scenario) throw new Error('Recording unavailable');
  const query = new URLSearchParams({ revision: directory.revision });
  // Guided playback and draft proposals resolve arbitrary exact field paths.
  // Load the complete selected recording through the existing detailed projection.
  if (authoring || item.walkthroughs) query.set('view', 'authoring');
  const url = `/api/cases/${encodeURIComponent(item.id)}/recordings/${encodeURIComponent(id)}?${query}`;
  const response = await fetch(url, { signal, cache: 'no-store' });
  if (!response.ok) throw new Error('Recording unavailable');
  const data = await response.json();
  if (data.revision !== directory.revision || data.recordingId !== id || data.captureId !== captureId
    || !isPublicCaseContent(data.content)) throw new Error('Recording does not match this review');
  const steps: PublicCaseContent['steps'] = data.content.steps;
  const anchors = [scenario.resultStepId, scenario.endingStepId, ...comparisonAnchors(set, id)];
  const visible = new Set(steps.flatMap(step => 'capture' in step && !step.background ? [step.id] : []));
  const notes: FlowNote[] = data.content.descriptions ?? [];
  if (visible.size === 0 || steps.some(step => !('capture' in step) || step.capture?.captureId !== captureId)
    || anchors.some(anchor => !visible.has(anchor))
    || set?.unavailable.some(choice => choice.noteIdsByRecording && !notes.some(note => note.id === choice.noteIdsByRecording?.[id]))) {
    throw new Error('Recording does not match this review');
  }
  const content = data.content as PublicCaseContent;
  if (!authoring && item.walkthroughs) {
    const params = new URLSearchParams({ revision: directory.revision, recording: id });
    const sourcePcapUrl = `${sharedCasePcapUrl(item.id, captureId)}?${params}`;
    return { ...scenario, content: { ...content, steps: steps.map(step => 'capture' in step && step.capture
      ? { ...step, capture: { ...step.capture, sourcePcapUrl } } : step) } };
  }
  return { ...scenario, content };
}

export function recordedScenarioDraft(item: PublicCase, recording?: RecordedScenario): RecordedDraft | undefined {
  if (!recording && (item.recordedScenarios || !item.walkthroughs?.revision)) return;
  const content = recording?.content ?? item.content;
  if (!content.steps.length || !content.steps.every(step => {
    if (!('protocol' in step) || step.type !== 'message' || !step.capture?.captureId
      || !step.capture.frames.length || step.capture.assetId) return false;
    if (!step.capture.detailUrl) return step.capture.evidenceKind === 'pcap_frame';
    const base = sharedCasePcapUrl(item.id, step.capture.captureId).replace(/source-pcap$/, 'messages/');
    return step.capture.sourcePcapUrl === sharedCasePcapUrl(item.id, step.capture.captureId)
      && step.capture.detailUrl.startsWith(base) && /^[\w-]+$/.test(step.capture.detailUrl.slice(base.length));
  })) return;
  const recordingLabel = recording?.label ?? item.title;
  const steps = publicCaseSteps({ ...item, content }, true).map(step => step.type === 'message' && step.capture
    ? { ...step, capture: { ...step.capture, sourcePcapUrl: sharedCasePcapUrl(item.id, step.capture.captureId) } }
    : step).filter(step => step.type === 'message' || !step.operation);
  const walkthroughSource = item.walkthroughs?.revision
    ? { caseId: item.id, revision: item.walkthroughs.revision, recordingId: recording?.id } : undefined;
  return { name: recording ? `${item.title} · ${recordingLabel}` : item.title, recordingLabel, steps, walkthroughSource };
}

export type RecordedComparison = {
  context: string;
  checkpoints: {
    label: string;
    readings: Record<string, { value: string; detail?: string; stepId: string }>;
  }[];
};

export type RecordedScene = {
  id: string;
  label: string;
  conditions: RecordedCondition[];
  defaultId: string;
  recordingIds: string[];
  comparison?: RecordedComparison;
  decision?: { label: string; checkpoint: string };
};

export type RecordedScenarioSet = {
  defaultId: string;
  scope?: string;
  unavailable: { group: 'condition' | 'failure'; label: string; reason: string; noteIdsByRecording?: Record<string, string> }[];
  items: RecordedScenario[];
  comparison?: RecordedComparison;
  scenes?: RecordedScene[];
  conditionOptions?: RecordedCondition[];
  sourceCoverage?: { conditions: RecordedCondition[]; reason: string }[];
  exclusions?: { when: RecordedCondition[]; reason: string }[];
};

const hasText = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;

function comparisonAnchors(set: RecordedScenarioSet | undefined, id: string) {
  return [set?.comparison, ...(set?.scenes ?? []).map(scene => scene?.comparison)]
    .flatMap(comparison => Array.isArray(comparison?.checkpoints)
      ? comparison.checkpoints.flatMap(point => point?.readings?.[id]?.stepId ?? []) : []);
}

const validConditions = (conditions: RecordedCondition[], distinct = true) => Array.isArray(conditions)
  && conditions.every(row => row && hasText(row.label) && hasText(row.value))
  && (!distinct || new Set(conditions.map(row => row.label)).size === conditions.length);

function validComparison(comparison: RecordedComparison, members: string[], anchors: Map<string, Set<string>>) {
  const labels = new Set<string>();
  return !!comparison && members.length >= 2 && hasText(comparison.context) && Array.isArray(comparison.checkpoints)
    && comparison.checkpoints.length > 0 && comparison.checkpoints.every(checkpoint => {
      if (!checkpoint || !hasText(checkpoint.label) || labels.has(checkpoint.label) || !checkpoint.readings
          || Object.keys(checkpoint.readings).length !== members.length) return false;
      labels.add(checkpoint.label);
      return members.every(id => {
        const reading = checkpoint.readings[id];
        return !!reading && hasText(reading.value) && (reading.detail === undefined || hasText(reading.detail))
          && hasText(reading.stepId) && anchors.get(id)?.has(reading.stepId);
      });
    });
}

function validRecordedScenes(set: RecordedScenarioSet, anchors: Map<string, Set<string>>) {
  if (!Array.isArray(set.scenes) || !set.scenes.length || set.comparison !== undefined) return false;
  if (set.conditionOptions !== undefined && !validConditions(set.conditionOptions, false)) return false;
  const ids = new Set<string>();
  const assigned = new Set<string>();
  for (const scene of set.scenes) {
    if (!scene || !hasText(scene.id) || ids.has(scene.id) || !hasText(scene.label) || !validConditions(scene.conditions)
        || !Array.isArray(scene.recordingIds) || !scene.recordingIds.includes(scene.defaultId)) return false;
    ids.add(scene.id);
    for (const id of scene.recordingIds) {
      if (assigned.has(id) || !anchors.has(id)) return false;
      assigned.add(id);
      const recording = set.items.find(item => item.id === id);
      if (scene.conditions.some(condition => recording?.conditions.some(row => row.label === condition.label && row.value !== condition.value))) return false;
    }
    if (scene.recordingIds.includes(set.defaultId) && scene.defaultId !== set.defaultId) return false;
    if (scene.recordingIds.length > 1) {
      if (!scene.comparison || !validComparison(scene.comparison, scene.recordingIds, anchors)
          || !scene.decision || !hasText(scene.decision.label)
          || !scene.comparison.checkpoints.some(point => point.label === scene.decision?.checkpoint)) return false;
    } else if (scene.comparison !== undefined || scene.decision !== undefined) return false;
  }
  if (assigned.size !== anchors.size) return false;
  const scenes = set.scenes;
  if (set.exclusions !== undefined && (!Array.isArray(set.exclusions) || !set.exclusions.every(rule => rule
    && hasText(rule.reason) && validConditions(rule.when) && rule.when.length >= 2
    && !scenes.some(scene => rule.when.every(condition => scene.conditions.some(row =>
      row.label === condition.label && row.value === condition.value)))))) return false;
  const reviewed = new Set<string>();
  return set.sourceCoverage === undefined || (Array.isArray(set.sourceCoverage) && set.sourceCoverage.every(rule => {
    if (!rule || !hasText(rule.reason) || !validConditions(rule.conditions) || !rule.conditions.length
        || set.exclusions?.some(exclusion => exclusion.when.every(condition => rule.conditions.some(row =>
          row.label === condition.label && row.value === condition.value)))) return false;
    const key = JSON.stringify(rule.conditions.map(row => JSON.stringify([row.label, row.value])).sort());
    if (reviewed.has(key)) return false;
    reviewed.add(key);
    return true;
  }));
}

function validDescriptions(content: PublicCaseContent) {
  if (content.descriptions === undefined) return true;
  if (!Array.isArray(content.descriptions)) return false;
  const anchors = new Map(content.steps.flatMap((step, index) =>
    'capture' in step && !step.background ? [[step.id, { index, stepNumber: step.stepNumber }] as const] : []));
  const ids = new Set([...content.steps.flatMap(step => 'capture' in step ? [step.id] : []),
    ...(content.operations ?? []).map(operation => operation.id)]);
  return content.descriptions.every(note => {
    const annotation = note?.annotation;
    if (!note || note.type !== 'generic' || !hasText(note.id) || ids.has(note.id) || !hasText(note.title)
        || !Number.isInteger(note.stepNumber) || note.stepNumber < 1 || !Array.isArray(note.children) || note.children.length
        || !annotation || !hasText(annotation.text) || (annotation.source !== undefined && !hasText(annotation.source))
        || (annotation.sourceText !== undefined && !hasText(annotation.sourceText))
        || !Number.isInteger(annotation.documentOrder) || note.operation) return false;
    ids.add(note.id);
    const evidence = annotation.evidenceStepIds;
    if (evidence !== undefined && (!Array.isArray(evidence) || !evidence.length
        || new Set(evidence).size !== evidence.length || !evidence.every(id => anchors.has(id)))) return false;
    const placement = annotation.placement;
    if (annotation.reference !== undefined) return false;
    if (annotation.fieldPath !== undefined) {
      const path = annotation.fieldPath;
      const targets = annotation.targetStepIds;
      if (placement?.kind !== 'steps' || Object.keys(placement).length !== 1
          || !Array.isArray(targets) || targets.length !== 1
          || !Array.isArray(path) || !path.length || !path.every(hasText)) return false;
      const index = anchors.get(targets[0])?.index;
      const message = index === undefined ? undefined : content.steps[index];
      return !!message && 'capture' in message && !!resolveDescriptionField(
        capturedMessageFields(message.capture?.fields ?? [], message.capture?.readingFieldIds), path);
    }
    if (placement === undefined) return annotation.targetStepIds === undefined;
    if (placement?.kind === 'steps') {
      const targets = annotation.targetStepIds;
      return Object.keys(placement).every(key => key === 'kind' || key === 'detailsOnly')
        && (placement.detailsOnly === undefined || placement.detailsOnly === true)
        && Array.isArray(targets) && targets.length > 0 && new Set(targets).size === targets.length
        && targets.every(id => anchors.has(id));
    }
    if ((placement?.kind !== 'node' && placement?.kind !== 'between' && placement?.kind !== 'reference')
        || annotation.targetStepIds !== undefined) return false;
    const ownerKeys = placement.kind === 'reference' ? ['startParticipantId', 'endParticipantId'] : ['participantId'];
    const placementKeys = ['kind', 'afterStepId', 'beforeStepId', ...ownerKeys];
    if (Object.keys(placement).some(key => !placementKeys.includes(key))) return false;
    const after = anchors.get(placement.afterStepId ?? '');
    const before = anchors.get(placement.beforeStepId ?? '');
    const ordered = !after || !before || after.stepNumber < before.stepNumber
      || (after.stepNumber === before.stepNumber && after.index < before.index);
    const hasNode = (id: string | undefined) => hasText(id) && content.nodes?.includes(id) === true;
    const ownersMatch = placement.kind === 'reference'
      ? hasNode(placement.startParticipantId) && hasNode(placement.endParticipantId) && placement.startParticipantId !== placement.endParticipantId
      : (placement.kind === 'between' && placement.participantId === undefined) || hasNode(placement.participantId);
    return (placement.kind === 'between' ? after !== undefined && before !== undefined : after !== undefined || before !== undefined)
      && (placement.afterStepId === undefined || after !== undefined)
      && (placement.beforeStepId === undefined || before !== undefined)
      && ordered
      && ownersMatch;
  });
}

function isPublicCaseContent(value: unknown): value is PublicCaseContent {
  if (!value || typeof value !== 'object') return false;
  const content = value as PublicCaseContent;
  return (content.description === undefined || typeof content.description === 'string')
    && (content.nodes === undefined || Array.isArray(content.nodes)
      && content.nodes.every(node => typeof node === 'string' && node.trim().length > 0))
    && Array.isArray(content.steps)
    && content.steps.length > 0 && content.steps.every(step => {
      if (!step || typeof step !== 'object') return false;
      const candidate = step as Record<string, unknown>;
      if (typeof candidate.from === 'string' && typeof candidate.to === 'string'
          && typeof candidate.message === 'string' && typeof candidate.description === 'string') return true;
      return candidate.type === 'message' && typeof candidate.id === 'string'
        && typeof candidate.stepNumber === 'number' && Number.isInteger(candidate.stepNumber) && candidate.stepNumber > 0
        && typeof candidate.protocol === 'string' && typeof candidate.messageName === 'string'
        && typeof candidate.source === 'string' && typeof candidate.target === 'string'
        && (candidate.direction === 'uplink' || candidate.direction === 'downlink'
          || candidate.protocol === 'SIP' && candidate.direction === 'unknown')
        && (candidate.background === undefined || typeof candidate.background === 'boolean')
        && !!candidate.capture && typeof candidate.capture === 'object';
    })
    && (content.operations === undefined || Array.isArray(content.operations)
      && content.operations.every(operation => operation
        && typeof operation.id === 'string'
        && ['action', 'configuration', 'wait'].includes(operation.kind)
        && typeof operation.title === 'string' && (operation.target === undefined || typeof operation.target === 'string')
        && (operation.description === undefined || typeof operation.description === 'string')
        && (operation.children === undefined || Array.isArray(operation.children))
        && (operation.hasSourceDetail === undefined || typeof operation.hasSourceDetail === 'boolean')
        && (operation.payloadFlow === undefined || (
          !!operation.payloadFlow
          && (operation.payloadFlow.direction === 'UL' || operation.payloadFlow.direction === 'DL')
          && Number.isInteger(operation.payloadFlow.packetCount) && operation.payloadFlow.packetCount >= 0
          && Array.isArray(operation.payloadFlow.path) && operation.payloadFlow.path.length >= 2
          && operation.payloadFlow.path.every(node => typeof node === 'string' && node.length > 0)
        ))
        && Number.isFinite(operation.position))) && validDescriptions(content);
}

export function isPublicCase(value: unknown): value is PublicCase {
  if (!value || typeof value !== 'object') return false;
  const item = value as PublicCase;
  if (!hasText(item.id) || !hasText(item.title)) return false;
  const set = item.recordedScenarios;
  const directory = item.recordingDirectory;
  if (directory) {
    if (!set || !/^[a-f0-9]{64}$/.test(directory.revision) || !directory.captures
      || !Array.isArray(item.content?.steps) || item.content.steps.length) return false;
  } else if (!isPublicCaseContent(item.content)) return false;
  if (set === undefined) return true;
  if (!set || !hasText(set.defaultId) || !Array.isArray(set.items) || !set.items.length
      || (set.scope !== undefined && !hasText(set.scope))
      || (set.scenes !== undefined && !Array.isArray(set.scenes))
      || !Array.isArray(set.unavailable) || !set.unavailable.every(row => row
        && (row.group === 'condition' || row.group === 'failure') && hasText(row.label) && hasText(row.reason))) return false;
  const ids = new Set<string>();
  const occurrences = new Set<string>();
  const captures = new Set<string>();
  const visibleByScenario = new Map<string, Set<string>>();
  for (const scenario of set.items) {
    if (!scenario || !hasText(scenario.id) || ids.has(scenario.id)
        || ![scenario.label, scenario.failure, scenario.result, scenario.ending, scenario.resultStepId, scenario.endingStepId].every(hasText)
        || !validConditions(scenario.conditions, false)
        || (directory ? scenario.content !== undefined : (scenario.id === set.defaultId) !== (scenario.content === undefined))) return false;
    ids.add(scenario.id);
    if (directory) {
      if (!Object.prototype.hasOwnProperty.call(directory.captures, scenario.id) || !hasText(directory.captures[scenario.id])) return false;
      if (captures.has(directory.captures[scenario.id])) return false;
      captures.add(directory.captures[scenario.id]);
      const members = comparisonAnchors(set, scenario.id);
      visibleByScenario.set(scenario.id, new Set([scenario.resultStepId, scenario.endingStepId, ...members]));
      continue;
    }
    const content = scenario.content ?? item.content;
    if (!isPublicCaseContent(content) || content.operations?.length) return false;
    const captureIds = new Set<string>();
    const visibleSteps = new Set<string>();
    for (const step of content.steps) {
      if (!('capture' in step) || !step.capture || !hasText(step.capture.captureId) || occurrences.has(step.id)) return false;
      occurrences.add(step.id);
      captureIds.add(step.capture.captureId);
      if (!step.background) visibleSteps.add(step.id);
    }
    if (captureIds.size !== 1 || !visibleSteps.has(scenario.resultStepId) || !visibleSteps.has(scenario.endingStepId)) return false;
    const [captureId] = captureIds;
    if (captures.has(captureId)) return false;
    captures.add(captureId);
    visibleByScenario.set(scenario.id, visibleSteps);
  }
  if (!ids.has(set.defaultId)) return false;
  if (directory && Object.keys(directory.captures).length !== ids.size) return false;
  if (!set.unavailable.every(({ noteIdsByRecording }) => noteIdsByRecording === undefined || (
    noteIdsByRecording && typeof noteIdsByRecording === 'object' && !Array.isArray(noteIdsByRecording)
      && Object.keys(noteIdsByRecording).length === ids.size && set.items.every(recording =>
        directory ? hasText(noteIdsByRecording[recording.id]) :
          (recording.content ?? item.content).descriptions?.some(note => note.id === noteIdsByRecording[recording.id]))))) return false;
  if (set.scenes !== undefined) return validRecordedScenes(set, visibleByScenario);
  if (set.sourceCoverage !== undefined) return false;
  return set.comparison === undefined || (ids.size === 2 && validComparison(set.comparison, [...ids], visibleByScenario));
}

/** Authored public flows have no invented packet locators or reproduction verdict. */
export function publicCaseSteps(item: PublicCase, includeBackgroundMessages = false): TestStep[] {
  const recorded = item.content.steps.some(step => 'protocol' in step && step.type === 'message' && step.capture);
  const operations = (item.content.operations || []).map((operation, index) => ({ operation, index }))
    .filter(({ operation }) => !recorded || recordedOperationIsVisible(operation));
  const entries = [
    ...item.content.steps.map((step, index) => ({ step, index }))
      .filter(({ step }) => includeBackgroundMessages || !('protocol' in step && step.background))
      .map(({ step, index }) => ({ position: 'protocol' in step && step.type === 'message'
        ? step.stepNumber - 1 : index, order: index * 2,
      build: (stepNumber: number): TestStep => {
        if ('protocol' in step && step.type === 'message') {
          const { messageId, ...capturedFields } = step;
          const captured: MessageStep = {
            ...capturedFields,
            ...(messageId == null ? {} : { messageId }),
            id: step.id || `${item.id}-step-${index + 1}`,
            stepNumber,
            type: 'message' as const,
            direction: step.direction,
            mandatoryIEs: step.mandatoryIEs || [],
            optionalIEs: step.optionalIEs || [],
            isEnabled: step.isEnabled !== false,
            procedureSource: 'public' as const,
          };
          return captured;
        }
        const authored = step as PublicAuthoredStep;
        return {
          id: `${item.id}-step-${index + 1}`, type: 'message' as const, stepNumber,
          protocol: 'Message', messageName: authored.message, source: authored.from, target: authored.to,
          direction: 'uplink' as const, description: authored.description,
          mandatoryIEs: [], optionalIEs: [], isEnabled: true,
        };
      } })),
    ...operations.map(({ operation, index }) => ({ position: operation.position, order: index * 2 + 1,
      build: (stepNumber: number) => ({
        id: operation.id, type: 'generic' as const, stepNumber, title: operation.title, children: operation.children || [],
        operation: { kind: operation.kind, target: operation.target, description: operation.description,
          phase: 'timeline' as const, provenance: 'scenario' as const,
          ...(operation.hasSourceDetail === true ? { publicActionId: operation.id } : {}),
          ...(operation.payloadFlow ? { payloadFlow: operation.payloadFlow } : {}),
        },
      }),
    })),
  ].sort((left, right) => left.position - right.position || left.order - right.order);
  return [...entries.map((entry, index) => entry.build(index + 1)), ...(item.content.descriptions ?? [])];
}

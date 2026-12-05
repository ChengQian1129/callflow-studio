import type { GenericStep, MessageStep, TestStep } from '../types/ie';
import { isFlowNote } from './flowContent';
import { canOpenDescriptionField } from './descriptionFields';
import { applyCapturedScenarioRoute } from './previewScenario';
import { valuesEqual } from './buildFlowHistory';

export type CaptureDescriptionSource = {
  assetId: string; pcapSha256: string; decodeRevision: string;
  caseId?: number; caseRevision?: number;
};

type Capture = NonNullable<MessageStep['capture']>;
type SavedSuggestion = NonNullable<NonNullable<GenericStep['annotation']>['captureSuggestion']>;
type Witness = {
  messageId: string;
  frames: number[];
  decoderOccurrence: Capture['decoderOccurrence'];
  packetLocations: Capture['packetLocations'];
  fieldPath: string[];
  fieldFrame: number;
};

export type VisioReference = { caseId: string; revision: string; recordingId: string };
export type SavedCaseReference = { caseId: number; revision: number; noteId: string };
type CaseCitation = NonNullable<SavedSuggestion['caseReference']>;
type VisioSource = VisioReference & { sourceSha256: string; noteId: string; reference: string; originalText: string };

type Candidate = {
  id: string; status: string; title: string; text: string; targetMessageId: string;
  evidenceMessageIds: string[]; witnesses: Witness[];
  source?: VisioSource;
  caseReference?: CaseCitation;
  producer?: string;
  previousIds?: string[];
  proposalSha256?: string;
  defaultSelected?: false;
  detailsOnly?: true;
} & (
  { fieldPath: string[]; targetMessageIds?: never; nodePlacement?: never; caseNoteStatus?: never; draftStyle?: never; baseCandidateId?: never }
  | { fieldPath?: never; targetMessageIds: string[]; nodePlacement?: never; caseNoteStatus?: never; draftStyle?: never }
  | { fieldPath?: never; targetMessageIds?: never; nodePlacement: NonNullable<SavedSuggestion['nodePlacement']>; caseNoteStatus?: never; draftStyle?: never }
  | { fieldPath?: never; targetMessageIds?: never; nodePlacement?: never; caseNoteStatus: NonNullable<SavedSuggestion['caseNoteStatus']>; draftStyle?: never }
  | { fieldPath?: never; targetMessageIds?: never; nodePlacement?: never; caseNoteStatus?: never; draftStyle: 'short' | 'detail' }
  | { fieldPath: string[]; targetMessageIds?: never; nodePlacement?: never; caseNoteStatus?: never; draftStyle: 'flow'; baseCandidateId: string;
      fieldDisplay?: { label: string; value: string } }
  | { fieldPath?: never; targetMessageIds?: string[]; nodePlacement?: never; caseNoteStatus?: never; draftStyle: 'flow'; baseCandidateId?: string }
);

export type CaptureDescriptionFocus = {
  status: 'matched' | 'abstained' | 'unavailable' | 'no_evidence' | 'narrow_selection' | 'rule_covered';
  ids?: string[];
  model?: string;
  promptVersion?: string;
  inputSha256?: string;
  receiptId?: string;
  elapsedMs?: number;
  evidenceRejected?: number;
  observationsReviewed?: number;
  verifiedFactsReviewed?: number;
  usage?: Record<string, number>;
};

export type CaptureDescriptionBatch = {
  producer: string;
  resource: CaptureDescriptionSource;
  candidates: Candidate[];
  exceptions: { messageId: string; status: string; reason: string }[];
  coverage: { selected: number; matchedExchanges: number; unmatchedRequests: number; unsupported: number; registrationResults?: number; pfcpReports?: number; radioPagingSetups?: number };
  focusAvailable?: boolean;
  flowDraftAvailable?: boolean;
  focus?: CaptureDescriptionFocus;
  comparisonCandidate?: Candidate;
  draftCandidates?: Candidate[];
  visioReferences?: (VisioReference & { label: string })[];
  visio?: { source: VisioSource; status: string; reason?: string };
  visioComparisons?: { source: VisioSource; label?: string; status: string; reason: string; witnesses: Witness[] }[];
  caseComparison?: { status: string; reason: string; originalText: string; candidateId?: string; path?: string };
};

type EvidenceTarget = { label: string; stepId: string; fieldId?: string };
type ReviewRow = {
  id: string; title: string; text: string; eligible: boolean; reason?: string;
  witnesses: string[]; evidenceTargets: EvidenceTarget[];
  source?: VisioSource;
  caseReference?: CaseCitation;
  caseNoteStatus?: SavedSuggestion['caseNoteStatus'];
  skipStatus?: 'skipped' | 'changed';
  draftStyle?: Candidate['draftStyle'];
  draftDisplay?: 'diagram' | 'details' | 'field';
  draftCoverage?: { messageCount: number; anchorFrame: number };
  draftField?: { label: string; value: string; target: EvidenceTarget };
  defaultSelected?: false;
};

function matchesWitness(capture: Capture, witness: Witness) {
  const locations = witness.packetLocations ?? [];
  return !!capture.decoderOccurrence?.id && witness.decoderOccurrence?.id === capture.decoderOccurrence.id
    && witness.frames.length === 1 && witness.frames[0] === witness.fieldFrame && capture.frames.includes(witness.fieldFrame)
    && locations.length === 1 && locations[0].frame === witness.fieldFrame
    && capture.packetLocations?.filter(item => item.frame === witness.fieldFrame && item.interfaceId === locations[0].interfaceId
      && item.sectionNumber === locations[0].sectionNumber && item.timeEpoch === locations[0].timeEpoch).length === 1;
}

function sameIds(left: readonly string[], right: readonly string[]) {
  return left.length === right.length && left.every((id, index) => id === right[index]);
}

function sameProposal(previous: SavedSuggestion, candidate: Candidate, source: CaptureDescriptionSource) {
  const earlierVisio = previous.visio;
  const currentVisio = candidate.source;
  return previous.pcapSha256 === source.pcapSha256 && previous.decodeRevision === source.decodeRevision
    && previous.proposedText === candidate.text && previous.targetMessageId === candidate.targetMessageId
    && previous.caseNoteStatus === candidate.caseNoteStatus
    && (previous.proposedTitle === undefined || previous.proposedTitle === candidate.title)
    && (previous.targetMessageIds === undefined
      || sameIds(previous.targetMessageIds, candidate.targetMessageIds ?? [candidate.targetMessageId]))
    && previous.nodePlacement?.participantId === candidate.nodePlacement?.participantId
    && previous.nodePlacement?.beforeMessageId === candidate.nodePlacement?.beforeMessageId
    && sameIds(previous.evidenceMessageIds, candidate.evidenceMessageIds)
    && previous.fields.length === candidate.witnesses.length
    && previous.fields.every(field => candidate.witnesses.some(witness => field.messageId === witness.messageId
      && field.frame === witness.fieldFrame && sameIds(field.path, witness.fieldPath)))
    && (!earlierVisio || !currentVisio
      || (earlierVisio.caseId === currentVisio.caseId && earlierVisio.noteId === currentVisio.noteId
        && earlierVisio.revision === currentVisio.revision && earlierVisio.sourceSha256 === currentVisio.sourceSha256
        && earlierVisio.recordingId === currentVisio.recordingId))
    && previous.caseReference?.caseId === candidate.caseReference?.caseId
    && previous.caseReference?.revision === candidate.caseReference?.revision
    && previous.caseReference?.noteId === candidate.caseReference?.noteId;
}

export function resolveCaptureDescriptionWitness(sequence: readonly TestStep[], source: CaptureDescriptionSource, witness: Witness): EvidenceTarget | undefined {
  const steps = sequence.filter((step): step is MessageStep => step.type === 'message'
    && step.capture?.assetId === source.assetId && step.capture.pcapSha256 === source.pcapSha256
    && (!step.capture.decodeRevision || step.capture.decodeRevision === source.decodeRevision)
    && step.capture.messageIds.includes(witness.messageId));
  if (steps.length !== 1) return;
  const [step] = steps;
  if (step.capture!.messageIds.length !== 1 || !matchesWitness(step.capture!, witness)
    || !canOpenDescriptionField(step, witness.fieldPath)) return;
  return { label: 'Frame ' + witness.fieldFrame, stepId: step.id, fieldId: witness.fieldPath.at(-1) };
}

export function captureDescriptionObservationTargets(sequence: readonly TestStep[], source: CaptureDescriptionSource,
  selected: readonly string[]) {
  const scoped = new Set(selected);
  const targets = new Map<string, EvidenceTarget | undefined>();
  for (const step of sequence) {
    if (step.type !== 'message') continue;
    const capture = step.capture;
    if (!capture || capture.assetId !== source.assetId || capture.pcapSha256 !== source.pcapSha256
      || capture.decodeRevision !== source.decodeRevision) continue;
    for (const id of capture.messageIds) {
      if (!scoped.has(id)) continue;
      const target = !targets.has(id) && capture.messageIds.length === 1 && capture.decoderOccurrence?.id
        && capture.frames.length > 0
        ? { label: step.messageName + ' (frame ' + capture.frames.join(', ') + ')', stepId: step.id }
        : undefined;
      targets.set(id, target);
    }
  }
  return targets;
}

function resolveCandidates(sequence: readonly TestStep[], source: CaptureDescriptionSource, batch: CaptureDescriptionBatch) {
  const resource = batch.resource;
  if (!source.assetId || !source.pcapSha256 || !source.decodeRevision
    || resource.assetId !== source.assetId || resource.pcapSha256 !== source.pcapSha256
    || resource.decodeRevision !== source.decodeRevision || resource.caseId !== source.caseId
    || resource.caseRevision !== source.caseRevision) {
    throw new Error('The capture or Case revision changed. Open a new review.');
  }
  const byOccurrence = new Map<string, MessageStep[]>();
  const messageOrder = new Map(sequence.filter((step): step is MessageStep => step.type === 'message')
    .map((step, index) => [step.id, index]));
  const accepted = new Map<string, SavedSuggestion>();
  const applied = new Set<string>();
  const skipped = new Map<string, Set<string>>();
  for (const step of sequence) {
    if (isFlowNote(step)) {
      const previous = step.annotation.captureSuggestion;
      if (previous?.assetId === source.assetId) accepted.set(previous.candidateId, previous);
      continue;
    }
    if (step.type !== 'message') continue;
    const capture = step.capture;
    if (capture?.assetId !== source.assetId || capture.pcapSha256 !== source.pcapSha256
      || (capture.decodeRevision && capture.decodeRevision !== source.decodeRevision)) continue;
    for (const id of step.appliedDescriptionIds ?? []) applied.add(id);
    if (capture.decodeRevision === source.decodeRevision) {
      for (const marker of step.skippedCaptureDescriptions ?? []) {
        const proposals = skipped.get(marker.candidateId) ?? new Set<string>();
        proposals.add(marker.proposalSha256);
        skipped.set(marker.candidateId, proposals);
      }
    }
    for (const id of capture.messageIds) {
      const owners = byOccurrence.get(id);
      if (owners) owners.push(step);
      else byOccurrence.set(id, [step]);
    }
  }
  const ids = new Set<string>();
  return batch.candidates.map(candidate => {
    if (!candidate.id || ids.has(candidate.id)) throw new Error('The review contains a duplicate or missing candidate identity.');
    ids.add(candidate.id);
    const evidenceTargets: EvidenceTarget[] = [];
    const evidence = candidate.evidenceMessageIds;
    const target = byOccurrence.get(candidate.targetMessageId);
    const members = candidate.targetMessageIds;
    const fieldPath = candidate.fieldPath;
    const node = candidate.nodePlacement;
    const caseNoteStatus = candidate.caseNoteStatus;
    const fieldDisplay = candidate.draftStyle === 'flow' && fieldPath ? candidate.fieldDisplay : undefined;
    const messageDraft = candidate.draftStyle === 'flow' && !fieldPath;
    const draftBase = candidate.draftStyle === 'flow' && candidate.baseCandidateId && batch.candidates.find(base =>
      base.id === candidate.baseCandidateId && base.status === 'supported_match' && base.targetMessageId === candidate.targetMessageId);
    const extendsBaseEvidence = messageDraft && draftBase && evidence.length > draftBase.evidenceMessageIds.length
      && draftBase.witnesses.every(baseWitness => candidate.witnesses.some(witness => valuesEqual(baseWitness, witness)));
    const before = node && byOccurrence.get(node.beforeMessageId)?.[0];
    const range = members?.map(id => byOccurrence.get(id)?.[0]?.id);
    const verifiedGroup = !!members && extendsBaseEvidence && sameIds(members, evidence)
      && members.at(-1) === candidate.targetMessageId;
    const invalidMembers = members && (members.length < 2 || (!verifiedGroup && members[0] !== candidate.targetMessageId)
      || new Set(members).size !== members.length || members.some(id => !evidence.includes(id)));
    let reason: string | undefined;
    const supported = caseNoteStatus === undefined ? candidate.status === 'supported_match'
      || (candidate.status === 'needs_review' && candidate.producer === 'capture-description-draft/1'
        && (candidate.draftStyle === 'flow' ? (messageDraft && (!candidate.baseCandidateId || extendsBaseEvidence
          || (draftBase && valuesEqual(draftBase.evidenceMessageIds, evidence)))) || (!!fieldPath && draftBase
          && (draftBase.producer === 'ims-session-phase/1' || draftBase.producer === 'sip-final-response/1')
          && valuesEqual(draftBase.fieldPath, fieldPath) && valuesEqual(draftBase.witnesses, candidate.witnesses)
          && valuesEqual(draftBase.evidenceMessageIds, evidence))
          : (candidate.draftStyle === 'short' || candidate.draftStyle === 'detail') && !fieldPath)
        && (!members || verifiedGroup) && !node && batch.focus?.receiptId && batch.focus.ids?.includes(candidate.id))
      : candidate.status === 'needs_review' && !members && !fieldPath && !node
        && ['not_reached', 'supported_not_applicable', 'insufficient_coverage', 'unresolved'].includes(caseNoteStatus);
    if (!supported || !candidate.text.trim() || !candidate.title.trim()
      || !evidence.includes(candidate.targetMessageId) || new Set(evidence).size !== evidence.length
      || candidate.witnesses.length !== evidence.length || invalidMembers
      || (node && (!node.participantId
        || !evidence.includes(node.beforeMessageId) || fieldPath !== undefined || members !== undefined))) {
      reason = 'The suggestion has incomplete evidence.';
    } else {
      const seen = new Set<string>();
      const witnesses = new Map(candidate.witnesses.map(w => [w.messageId, w]));
      for (const id of evidence) {
        const steps = byOccurrence.get(id);
        const witness = witnesses.get(id);
        if (!steps?.length || !witness) {
          reason = 'An observation is missing from this draft.';
          break;
        }
        if (steps.length !== 1 || steps[0].capture!.messageIds.length !== 1 || seen.has(steps[0].id)) {
          reason = 'An observation has more than one possible step in this draft.';
          break;
        }
        const step = steps[0];
        if (!matchesWitness(step.capture!, witness)
          || (messageDraft && !extendsBaseEvidence ? !Array.isArray(witness.fieldPath) || witness.fieldPath.length !== 0
            : !canOpenDescriptionField(step, witness.fieldPath))
          || (id === candidate.targetMessageId && fieldPath && (fieldPath.length !== witness.fieldPath.length
            || fieldPath.some((part, index) => part !== witness.fieldPath[index])))) {
          reason = 'The captured occurrence, frames or field path changed.';
          break;
        }
        seen.add(step.id);
        evidenceTargets.push({ label: step.messageName + ' (frame ' + witness.fieldFrame + ')', stepId: step.id,
          fieldId: witness.fieldPath.at(-1) });
      }
    }
    if (!reason && range) {
      const positions = range.map(id => id === undefined ? undefined : messageOrder.get(id));
      if (positions.some((position, index) => position === undefined || (index > 0
        && (verifiedGroup ? position <= positions[index - 1]! : position !== positions[0]! + index)))) {
        reason = verifiedGroup ? 'The recorded messages are no longer in capture order in this draft.'
          : 'The recorded messages are no longer consecutive in this draft.';
      }
    }
    let nodePlacement: { kind: 'node'; participantId: string; afterStepId?: string; beforeStepId: string } | undefined;
    if (!reason && node) {
      const beforeOnly = node.beforeMessageId === candidate.targetMessageId;
      const targetStep = target?.[0];
      const targetIndex = targetStep && messageOrder.get(targetStep.id);
      const beforeIndex = before && messageOrder.get(before.id);
      if (!targetStep || !before || targetIndex === undefined || beforeIndex === undefined
        || applyCapturedScenarioRoute(before).source !== node.participantId
        || (!beforeOnly && (beforeIndex <= targetIndex || applyCapturedScenarioRoute(targetStep).target !== node.participantId
          || targetStep.procedureInstanceId !== before.procedureInstanceId))) {
        reason = 'The recorded node or its boundaries changed in this draft.';
      } else {
        nodePlacement = { kind: 'node', participantId: node.participantId, beforeStepId: before.id,
          ...(beforeOnly ? {} : { afterStepId: targetStep.id }) };
      }
    }
    const priorIds = [candidate.id, ...(candidate.previousIds ?? [])];
    if (!reason) {
      const prior = priorIds.map(id => accepted.get(id)).find(previous => previous !== undefined);
      if (prior && !sameProposal(prior, candidate, source)) {
        reason = 'The suggestion changed since it was applied. Review the existing description in Build.';
      } else if (prior || priorIds.some(id => applied.has(id))) {
        reason = 'Previously applied to this draft.';
      }
    }
    const skippedProposals = reason ? [] : priorIds.flatMap(id => [...(skipped.get(id) ?? [])]);
    const skipStatus = skippedProposals.length
      ? candidate.proposalSha256 && skippedProposals.includes(candidate.proposalSha256) ? 'skipped' : 'changed'
      : undefined;
    const row: ReviewRow = { id: candidate.id, title: candidate.title, text: candidate.text, eligible: !reason, source: candidate.source, skipStatus,
      caseNoteStatus, caseReference: candidate.caseReference, draftStyle: candidate.draftStyle, defaultSelected: candidate.defaultSelected,
      ...(candidate.draftStyle === 'flow' ? { draftDisplay: fieldPath ? 'field' : candidate.detailsOnly ? 'details' : 'diagram' } : {}),
      ...(!reason && verifiedGroup ? { draftCoverage: { messageCount: members.length,
      anchorFrame: candidate.witnesses.find(witness => witness.messageId === candidate.targetMessageId)!.fieldFrame } } : {}),
      ...(!reason && fieldDisplay ? { draftField: { ...fieldDisplay, target: evidenceTargets[evidence.indexOf(candidate.targetMessageId)] } } : {}),
      reason, witnesses: evidenceTargets.map(witness => witness.label), evidenceTargets };
    return { candidate, target: target?.[0], targetStepIds: range?.filter((id): id is string => id !== undefined), nodePlacement, row };
  });
}

export function reviewCaptureDescriptions(sequence: readonly TestStep[], source: CaptureDescriptionSource, batch: CaptureDescriptionBatch) {
  return resolveCandidates(sequence, source, batch).map(result => result.row);
}

export type DescriptionEdit = string | { text: string; detailsOnly?: boolean; anchorOnly?: boolean };

export function applyCaptureDescriptions(sequence: readonly TestStep[], source: CaptureDescriptionSource,
  batch: CaptureDescriptionBatch, edits: ReadonlyMap<string, DescriptionEdit>,
  skips: ReadonlySet<string> = new Set()): TestStep[] {
  const rows = resolveCandidates(sequence, source, batch);
  const messages = new Map(sequence.filter((step): step is MessageStep => step.type === 'message')
    .map(step => [step.id, step]));
  const notes: GenericStep[] = [];
  const applied = new Map<string, string[]>();
  const decisions = new Map<string, NonNullable<MessageStep['captureFocusDecisions']>>();
  const skipped = new Map<string, NonNullable<MessageStep['skippedCaptureDescriptions']>>();
  let recordedSkips = 0;
  const focus = batch.focus;
  const receiptId = focus?.status === 'matched' && focus.receiptId;
  const ranked = new Set(receiptId ? focus.ids : []);
  let order = sequence.reduce((max, step) => isFlowNote(step) ? Math.max(max, step.annotation.documentOrder ?? step.stepNumber) : max, 0);
  for (const { candidate, target, targetStepIds, nodePlacement, row } of rows) {
    const chosen = edits.has(candidate.id);
    const skipping = skips.has(candidate.id);
    const caseNote = candidate.caseNoteStatus !== undefined;
    const focused = !caseNote && ranked.has(candidate.id) && (chosen || skipping || !row.skipStatus);
    if (!chosen && !skipping && (!row.eligible || !target || !focused)) continue;
    const edit = edits.get(candidate.id);
    const text = (typeof edit === 'string' ? edit : edit?.text)?.trim();
    const authorPlacement = typeof edit === 'object' && candidate.draftStyle === 'flow' && !candidate.fieldPath
      ? edit.detailsOnly : undefined;
    const detailsOnly = authorPlacement ?? (candidate.draftStyle === 'detail' || candidate.detailsOnly);
    if (!row.eligible || !target || (chosen && !text)) throw new Error(row.reason || 'Each selected description needs text and an available target.');
    if (skipping) {
      const proposalSha256 = candidate.proposalSha256;
      if (chosen || !proposalSha256 || !/^[a-f0-9]{64}$/.test(proposalSha256)
        || target.capture?.decodeRevision !== source.decodeRevision) {
        throw new Error('The skipped proposal could not be verified. Open a new review.');
      }
      const prior = skipped.get(target.id) ?? target.skippedCaptureDescriptions ?? [];
      skipped.set(target.id, [...prior.filter(item => item.candidateId !== candidate.id || item.proposalSha256 !== proposalSha256),
        { candidateId: candidate.id, proposalSha256 }]);
      recordedSkips++;
    }
    const noteId = text ? crypto.randomUUID() : undefined;
    if (receiptId && focused) {
      const prior = decisions.get(target.id) ?? target.captureFocusDecisions ?? [];
      decisions.set(target.id, [...prior.filter(item => item.receiptId !== receiptId || item.candidateId !== candidate.id),
        { receiptId, candidateId: candidate.id, ...(noteId ? { noteId } : {}) }]);
    }
    if (!noteId || !text) continue;
    const focusReceipt = !caseNote && focus?.status === 'matched' && focus.ids?.includes(candidate.id)
      && focus.model && focus.promptVersion && focus.inputSha256
      ? { model: focus.model, promptVersion: focus.promptVersion, inputSha256: focus.inputSha256,
        rank: focus.ids.indexOf(candidate.id) + 1,
        ...(focus.receiptId ? { receiptId: focus.receiptId } : {}) } : undefined;
    const note: GenericStep = {
      type: 'generic', id: noteId, title: candidate.title, children: [],
      stepNumber: sequence.length + notes.length + 1,
      ...(!caseNote && target.procedureInstanceId ? { procedureInstanceId: target.procedureInstanceId, procedureTitle: target.procedureTitle,
        procedureSource: target.procedureSource } : {}),
      annotation: { text, evidenceStepIds: row.evidenceTargets.map(w => w.stepId), documentOrder: ++order,
        ...(caseNote ? {} : nodePlacement ? { placement: nodePlacement } : {
          placement: { kind: 'steps', ...(detailsOnly ? { detailsOnly: true } : {}) },
          targetStepIds: row.draftCoverage && typeof edit === 'object' && edit.anchorOnly ? [target.id] : targetStepIds ?? [target.id],
        }),
        ...(candidate.fieldPath ? { fieldPath: [...candidate.fieldPath] } : {}),
        ...(candidate.source ? { source: candidate.source.reference, sourceText: candidate.source.originalText }
          : candidate.caseReference ? { source: candidate.caseReference.reference } : {}),
        captureSuggestion: { candidateId: candidate.id, producer: candidate.producer ?? batch.producer, assetId: source.assetId,
          pcapSha256: source.pcapSha256, decodeRevision: source.decodeRevision, targetMessageId: candidate.targetMessageId,
          ...(caseNote ? { caseNoteStatus: candidate.caseNoteStatus }
            : { targetMessageIds: [...(candidate.targetMessageIds ?? [candidate.targetMessageId])] }),
          ...(candidate.nodePlacement ? { nodePlacement: { ...candidate.nodePlacement } } : {}),
          evidenceMessageIds: [...candidate.evidenceMessageIds], proposedText: candidate.text, proposedTitle: candidate.title,
          ...(candidate.source ? { visio: candidate.source } : {}),
          ...(candidate.caseReference ? { caseReference: candidate.caseReference } : {}),
          ...(focusReceipt ? { focus: focusReceipt } : {}),
          fields: candidate.witnesses.map(w => ({ messageId: w.messageId, frame: w.fieldFrame, path: [...w.fieldPath] })) } },
    };
    notes.push(note);
    const markedIds = caseNote ? row.evidenceTargets.map(witness => witness.stepId) : [target.id];
    for (const id of markedIds) {
      const markers = applied.get(id) ?? [...(messages.get(id)?.appliedDescriptionIds ?? [])];
      markers.push(candidate.id);
      applied.set(id, markers);
    }
  }
  if (notes.length !== edits.size || recordedSkips !== skips.size) throw new Error('A reviewed suggestion is missing. Open a new review.');
  return [...sequence.map(step => {
    if (step.type !== 'message' || (!applied.has(step.id) && !decisions.has(step.id) && !skipped.has(step.id))) return step;
    return { ...step, ...(applied.has(step.id) ? { appliedDescriptionIds: applied.get(step.id) } : {}),
      ...(decisions.has(step.id) ? { captureFocusDecisions: decisions.get(step.id) } : {}),
      ...(skipped.has(step.id) ? { skippedCaptureDescriptions: skipped.get(step.id) } : {}) };
  }), ...notes];
}

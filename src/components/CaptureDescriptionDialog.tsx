import { lazy, Suspense, useEffect, useId, useMemo, useRef, useState } from 'react';
import { ArrowLeft, ExternalLink, FolderOpen, ListFilter, Loader2, PenLine, X } from 'lucide-react';
import { useBodyScrollLock } from '../hooks/useBodyScrollLock';
import { useFocusTrap } from '../hooks/useFocusTrap';
import type { MessageStep, TestStep } from '../types/ie';
import { valuesEqual } from '../utils/buildFlowHistory';
import { captureImportJson } from '../utils/captureImport';
import {
  applyCaptureDescriptions, captureDescriptionObservationTargets, resolveCaptureDescriptionWitness,
  reviewCaptureDescriptions, type CaptureDescriptionBatch, type CaptureDescriptionFocus, type DescriptionEdit,
  type CaptureDescriptionSource, type SavedCaseReference, type VisioReference,
} from '../utils/captureDescriptions';
import { loadPreviewMode } from '../utils/workspaceModules';

const PreviewMode = lazy(loadPreviewMode);
const button = 'rounded-md border border-gray-300 px-3 py-1.5 text-xs font-medium text-gray-700 hover:bg-gray-50 focus-visible:ring-2 focus-visible:ring-blue-500';
type ReviewRow = ReturnType<typeof reviewCaptureDescriptions>[number];
type EvidenceTarget = ReviewRow['evidenceTargets'][number];
type Candidate = CaptureDescriptionBatch['candidates'][number];
const aiCandidates = (batch: CaptureDescriptionBatch) => batch.draftCandidates ?? (batch.comparisonCandidate ? [batch.comparisonCandidate] : []);
type ReviewPlacement = { detailsOnly?: boolean; anchorOnly?: boolean };
type CandidateReview = { candidate: Candidate; producer: string; selected: boolean; skipped: boolean; text?: string; placement?: ReviewPlacement };

function sameReviewCandidate(left: Candidate, right: Candidate) {
  return valuesEqual({ ...left, defaultSelected: undefined }, { ...right, defaultSelected: undefined });
}

function differsOnlyByOptionalVisio(left: Candidate, right: Candidate) {
  return Boolean(left.source) !== Boolean(right.source)
    && sameReviewCandidate({ ...left, source: undefined, proposalSha256: undefined },
      { ...right, source: undefined, proposalSha256: undefined });
}

const caseNoteStatusText = {
  not_reached: 'Case note · Stage not reached',
  supported_not_applicable: 'Case note · Condition does not apply',
  insufficient_coverage: 'Case note · Evidence incomplete',
  unresolved: 'Case note · Evidence unresolved',
};

const referenceKey = (reference: VisioReference) =>
  JSON.stringify([reference.caseId, reference.revision, reference.recordingId]);
const caseReferenceKey = (reference: SavedCaseReference) =>
  JSON.stringify([reference.caseId, reference.revision, reference.noteId]);
type References = { reference?: VisioReference; caseReference?: SavedCaseReference };
type DraftRequest = { candidateId: string; style: 'short' | 'detail' };
type SavedCaseOption = SavedCaseReference & { label: string };

export type CaptureDescriptionSession = {
  token: string;
  ownerId: number;
  conversationId: string;
  caseId?: number | null;
  caseRevision?: number;
  sequence: TestStep[];
  source: CaptureDescriptionSource;
  messageIds: string[];
};

function requestResource(session: CaptureDescriptionSession) {
  const { source, caseId, caseRevision } = session;
  if (!/^[a-f0-9]{32}$/.test(source.assetId)) throw new Error('Open the original imported capture to generate descriptions.');
  if (caseId != null && caseRevision == null) throw new Error('Reopen your saved Case to refresh its revision.');
  return { pcapSha256: source.pcapSha256, decodeRevision: source.decodeRevision,
    ...(caseId != null ? { caseId, caseRevision } : {}) };
}

async function requestBatch(session: CaptureDescriptionSession, signal: AbortSignal,
  { question, reference, caseReference, comparisonReceiptId, draftRequest, draftFlow }: References & {
    question?: string; comparisonReceiptId?: string; draftRequest?: DraftRequest; draftFlow?: boolean;
  } = {}) {
  const resource = requestResource(session);
  const { source, caseId, caseRevision, messageIds } = session;
  const result = await captureImportJson<CaptureDescriptionBatch>(`/api/capture-imports/${source.assetId}/description-candidates`, session.token, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, signal,
    body: JSON.stringify({ ...resource, messageIds,
      ...(question ? { question } : {}),
      ...(draftRequest ? { draftRequest } : {}),
      ...(draftFlow ? { draftFlow } : {}),
      ...(comparisonReceiptId ? { comparisonReceiptId } : {}),
      ...(caseReference ? { caseReference: { caseId: caseReference.caseId, revision: caseReference.revision,
        noteId: caseReference.noteId } } : {}),
      ...(reference ? { visioReference: { caseId: reference.caseId, revision: reference.revision,
        recordingId: reference.recordingId } } : {}) }),
  });
  if ((result.resource.caseId ?? null) !== (caseId ?? null)
    || (result.resource.caseRevision ?? null) !== (caseId == null ? null : caseRevision)) {
    throw new Error('The capture response belongs to a different Case revision. Reopen your Case and generate again.');
  }
  return result;
}

const focusMessage = {
  matched: 'AI suggestions for this question',
  abstained: 'AI could not match this question to the verified observations.',
  unavailable: 'AI focus is unavailable. The verified descriptions are still available.',
  no_evidence: 'No verified observations are available for this selection.',
  rule_covered: 'Verified rules cover this selection. AI was not used.',
  narrow_selection: 'AI focus needs a smaller selection or a frame prefix such as "Frame 8:".',
} satisfies Record<CaptureDescriptionFocus['status'], string>;

const flowDraftMessage: Record<CaptureDescriptionFocus['status'], string> = {
  ...focusMessage,
  matched: 'AI drafts ready to review',
  abstained: 'AI found no additional descriptions supported by this selection.',
  unavailable: 'AI drafting is unavailable. You can still preview the capture and review any verified descriptions.',
  no_evidence: 'The selected messages have insufficient evidence for an AI draft.',
};

type DialogProps = {
  session: CaptureDescriptionSession;
  onClose: () => void;
  onApply: (session: CaptureDescriptionSession, next: TestStep[]) => boolean;
};
type DescriptionScope = { resource: CaptureDescriptionSource; limit: number; savedMessageIds: string[] | null };
type ScopeFilters = { protocol: string; firstFrame: string; lastFrame: string; omitted: string[] };
type ScopeSelection = { messageIds: string[]; filters?: ScopeFilters };

export default function CaptureDescriptionDialog({ resolveScope, ...props }: DialogProps & { resolveScope?: boolean }) {
  const [initialSelection, setInitialSelection] = useState<ScopeSelection>();
  if (resolveScope && !initialSelection) return <CaptureDescriptionScope session={props.session} onClose={props.onClose}
    onSelect={setInitialSelection} autoSelect />;
  return <CaptureDescriptionReview {...props} initialSelection={initialSelection} />;
}

function CaptureDescriptionScope({ session, onClose, onSelect, autoSelect, filters }: {
  session: CaptureDescriptionSession;
  onClose: () => void;
  onSelect: (selection: ScopeSelection) => void;
  autoSelect?: boolean;
  filters?: ScopeFilters;
}) {
  const [scope, setScope] = useState<DescriptionScope>();
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    const load = async () => {
      const resource = requestResource(session);
      const result = await captureImportJson<DescriptionScope>(
        `/api/capture-imports/${session.source.assetId}/description-scope`, session.token, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: controller.signal,
          body: JSON.stringify(resource),
        });
      if (controller.signal.aborted) return;
      if (!valuesEqual(result.resource, { ...resource, assetId: session.source.assetId })
        || !Number.isSafeInteger(result.limit) || result.limit < 1
        || (resource.caseId != null ? !Array.isArray(result.savedMessageIds) : result.savedMessageIds !== null)) {
        throw new Error('The capture scope could not be verified. Reopen your Case and try again.');
      }
      const saved = result.savedMessageIds === null ? null : new Set(result.savedMessageIds);
      if (autoSelect && session.messageIds.length <= result.limit && (!saved || session.messageIds.every(id => saved.has(id)))) {
        onSelect({ messageIds: session.messageIds });
      } else {
        setScope(result);
      }
    };
    void load().catch(cause => {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : 'Could not check the capture scope.');
    });
    return () => controller.abort();
  }, [session, retry, autoSelect, onSelect]);

  return <DescriptionScopePicker session={session} scope={scope} error={error} onClose={onClose}
    onRetry={() => { setError(''); setRetry(value => value + 1); }} onSelect={onSelect} filters={filters} />;
}

function DescriptionScopePicker({ session, scope, error, onClose, onRetry, onSelect, filters }: {
  session: CaptureDescriptionSession;
  scope?: DescriptionScope;
  error: string;
  onClose: () => void;
  onRetry: () => void;
  onSelect: (selection: ScopeSelection) => void;
  filters?: ScopeFilters;
}) {
  const heading = useId();
  const [protocol, setProtocol] = useState(filters?.protocol ?? '');
  const [firstFrame, setFirstFrame] = useState(filters?.firstFrame ?? '');
  const [lastFrame, setLastFrame] = useState(filters?.lastFrame ?? '');
  const [omitted, setOmitted] = useState(() => new Set(filters?.omitted));
  useBodyScrollLock(true);
  const dialogRef = useFocusTrap<HTMLDivElement>(true, onClose);
  const available = useMemo(() => {
    if (!scope) return [];
    const allowed = new Set(session.messageIds);
    const saved = scope.savedMessageIds === null ? null : new Set(scope.savedMessageIds);
    const { assetId, pcapSha256, decodeRevision } = session.source;
    const rows = session.sequence.filter((step): step is MessageStep => step.type === 'message'
      && step.capture?.assetId === assetId && step.capture.pcapSha256 === pcapSha256
      && step.capture.decodeRevision === decodeRevision)
      .flatMap(step => (step.capture?.messageIds ?? []).filter(id => allowed.has(id) && (!saved || saved.has(id)))
        .map(id => ({ id, protocol: step.protocol, name: step.messageName, frames: step.capture?.frames ?? [] })));
    return [...new Map(rows.map(row => [row.id, row])).values()];
  }, [session, scope]);
  const protocols = [...new Set(available.map(row => row.protocol))].sort();
  const start = firstFrame ? Number(firstFrame) : 1;
  const end = lastFrame ? Number(lastFrame) : Number.MAX_SAFE_INTEGER;
  const invalidRange = (firstFrame !== '' && !/^\d+$/.test(firstFrame))
    || (lastFrame !== '' && !/^\d+$/.test(lastFrame))
    || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start;
  const filtered = invalidRange ? [] : available.filter(row => (!protocol || row.protocol === protocol)
    && ((!firstFrame && !lastFrame) || row.frames.some(frame => start <= frame && frame <= end)));
  const ids = filtered.filter(row => !omitted.has(row.id)).map(row => row.id);
  const savedIds = scope?.savedMessageIds && new Set(scope.savedMessageIds);
  const unsaved = savedIds ? session.messageIds.filter(id => !savedIds.has(id)).length : 0;
  const input = 'block w-full min-w-0 rounded-md border border-gray-300 bg-white px-2 py-1.5 focus-visible:ring-2 focus-visible:ring-blue-500';
  return <div className="fixed inset-0 z-[90] flex items-center justify-center bg-black/30 p-3 sm:p-6">
    <div ref={dialogRef} role="dialog" aria-modal="true" aria-labelledby={heading} tabIndex={-1}
      className="max-h-[92dvh] w-full max-w-md overflow-y-auto rounded-lg border border-gray-200 bg-white shadow-xl">
      <header className="flex items-center justify-between border-b border-gray-200 px-4 py-3">
        <h2 id={heading} className="text-sm font-semibold text-gray-900">Select description scope</h2>
        <button type="button" aria-label="Close scope selection" onClick={onClose}
          className="rounded p-1 text-gray-500 hover:bg-gray-100 focus-visible:ring-2"><X size={18} /></button>
      </header>
      <div className="space-y-3 px-4 py-3 text-xs text-gray-700">
        {!scope && !error && <p role="status">Checking available observations…</p>}
        {error && <p role="alert" className="text-red-800">{error}</p>}
        {scope && <>
          {unsaved > 0 && <p>{unsaved} newly added observations require saving this Case first.</p>}
          <div className="space-y-1">
            <label htmlFor={heading + '-protocol'}>Protocol</label>
            <select id={heading + '-protocol'} className={input} value={protocol} onChange={event => setProtocol(event.target.value)}>
              <option value="">All protocols</option>
              {protocols.map(item => <option key={item}>{item}</option>)}
            </select>
          </div>
          <div className="grid grid-cols-2 gap-2">
            <label className="space-y-1">From frame<input className={input} type="text" inputMode="numeric"
              maxLength={16} value={firstFrame} onChange={event => setFirstFrame(event.target.value)} /></label>
            <label className="space-y-1">Through frame<input className={input} type="text" inputMode="numeric"
              maxLength={16} value={lastFrame} onChange={event => setLastFrame(event.target.value)} /></label>
          </div>
          <p role="status">{invalidRange ? 'Enter a valid frame range.' :
            `${ids.length} of ${session.messageIds.length} observations selected · ${scope.limit} per review`}</p>
          {filtered.length > 0 && filtered.length <= 100 && <details className="border-t border-gray-200 pt-2">
            <summary className="cursor-pointer font-medium text-gray-800">Choose observations</summary>
            <button type="button" className={`${button} mt-2`} disabled={!ids.length}
              onClick={() => setOmitted(current => new Set([...current, ...filtered.map(row => row.id)]))}>
              Deselect shown observations
            </button>
            <div className="mt-2 max-h-48 space-y-1 overflow-y-auto">
              {filtered.map(row => <label key={row.id} className="flex items-start gap-2">
                <input className="mt-0.5 shrink-0" type="checkbox" checked={!omitted.has(row.id)}
                  onChange={event => {
                    const checked = event.currentTarget.checked;
                    setOmitted(current => {
                      const next = new Set(current);
                      if (checked) next.delete(row.id);
                      else next.add(row.id);
                      return next;
                    });
                  }} />
                <span className="min-w-0 break-words">{row.protocol} · {row.name} · Frame {row.frames.join(', ')}</span>
              </label>)}
            </div>
          </details>}
          {omitted.size > 0 && <button type="button" className={button} onClick={() => setOmitted(new Set())}>
            Reset observation selection
          </button>}
        </>}
      </div>
      <footer className="flex flex-wrap justify-end gap-2 border-t border-gray-200 px-4 py-3">
        <button type="button" className={button} onClick={onClose}>Cancel</button>
        {error && <button type="button" className={button} onClick={onRetry}>Retry</button>}
        {scope && <button type="button" disabled={!ids.length || ids.length > scope.limit}
          onClick={() => onSelect({ messageIds: ids, filters: { protocol, firstFrame, lastFrame, omitted: [...omitted] } })}
          className="rounded-md bg-blue-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-blue-700 disabled:opacity-50 focus-visible:ring-2">
          Review descriptions</button>}
      </footer>
    </div>
  </div>;
}

function CaptureDescriptionReview({ session, onClose, onApply, initialSelection }: DialogProps & { initialSelection?: ScopeSelection }) {
  const heading = useId();
  const [review, setReview] = useState<{ batch: CaptureDescriptionBatch; rows: ReviewRow[] } | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [showExchangeEvidence, setShowExchangeEvidence] = useState(false);
  const [skips, setSkips] = useState<Set<string>>(new Set());
  const [edits, setEdits] = useState<Map<string, string>>(new Map());
  const [placements, setPlacements] = useState<Map<string, ReviewPlacement>>(new Map());
  const priorReviews = useRef(new Map<string, CandidateReview[]>());
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const [applying, setApplying] = useState(false);
  const [focusing, setFocusing] = useState(false);
  const [question, setQuestion] = useState('');
  const [focus, setFocus] = useState<CaptureDescriptionFocus>();
  const derived = review ? aiCandidates(review.batch) : [];
  const derivedFocus = derived.length ? review?.batch.focus : undefined;
  const [draftingFlow, setDraftingFlow] = useState(false);
  const [focusError, setFocusError] = useState('');
  const [focusCanceled, setFocusCanceled] = useState(false);
  const [references, setReferences] = useState<References>({});
  const { reference, caseReference } = references;
  const [caseOptions, setCaseOptions] = useState<SavedCaseOption[]>();
  const [checkingReference, setCheckingReference] = useState(false);
  const [editingScope, setEditingScope] = useState(false);
  const [selection, setSelection] = useState(initialSelection);
  const [reportOrigin, setReportOrigin] = useState<ScopeSelection>();
  const activeSession = useMemo(() => selection ? { ...session, messageIds: selection.messageIds } : session, [session, selection]);
  const [inspection, setInspection] = useState<EvidenceTarget | null>(null);
  const [previewSteps, setPreviewSteps] = useState<TestStep[]>();
  const showingPreview = Boolean(inspection || previewSteps);
  const busyRequest = useRef<AbortController | null>(null);
  const findButton = useRef<HTMLButtonElement | null>(null);
  const draftButton = useRef<HTMLButtonElement | null>(null);
  const focusTrigger = useRef<'flow' | 'question'>('question');
  const witnessTrigger = useRef<HTMLButtonElement | null>(null);
  const backButton = useRef<HTMLButtonElement | null>(null);
  const scopeButton = useRef<HTMLButtonElement | null>(null);
  const restoreScopeFocus = useRef(false);
  const listScroll = useRef<HTMLDivElement | null>(null);
  const previousScroll = useRef(0);
  const observationTargets = useMemo(() =>
    captureDescriptionObservationTargets(activeSession.sequence, activeSession.source, activeSession.messageIds), [activeSession]);
  const inspectionSteps = useMemo(() => inspection ? session.sequence.filter(step => step.id === inspection.stepId) : [],
    [session, inspection]);
  const readingEntry = useMemo(() => inspection ? { stepId: inspection.stepId, fieldId: inspection.fieldId, revision: 1, inspect: true } : undefined, [inspection]);
  const closeInspection = () => { setInspection(null); setPreviewSteps(undefined); };
  const inspect = (target: EvidenceTarget, trigger: HTMLButtonElement) => {
    witnessTrigger.current = trigger;
    previousScroll.current = listScroll.current?.scrollTop ?? 0;
    setInspection(target);
  };
  const close = () => {
    busyRequest.current?.abort();
    onClose();
  };
  useBodyScrollLock(!editingScope);
  const dialogRef = useFocusTrap<HTMLDivElement>(!editingScope, showingPreview ? closeInspection : close);

  useEffect(() => {
    if (!editingScope && !checkingReference && restoreScopeFocus.current) {
      restoreScopeFocus.current = false;
      scopeButton.current?.focus({ preventScroll: true });
    }
  }, [editingScope, checkingReference]);

  useEffect(() => {
    if (showingPreview) backButton.current?.focus();
    else if (witnessTrigger.current) {
      if (listScroll.current) listScroll.current.scrollTop = previousScroll.current;
      witnessTrigger.current.focus({ preventScroll: true });
      witnessTrigger.current = null;
    }
  }, [showingPreview]);

  useEffect(() => {
    const controller = new AbortController();
    busyRequest.current = controller;
    setError('');
    const initialSession = initialSelection ? { ...session, messageIds: initialSelection.messageIds } : session;
    void requestBatch(initialSession, controller.signal).then(batch => {
      if (controller.signal.aborted) return;
      const rows = reviewCaptureDescriptions(session.sequence, session.source, batch);
      setReview({ batch, rows });
      setSelected(new Set(rows.filter(row => row.eligible && row.defaultSelected !== false && !row.caseNoteStatus && !row.skipStatus).map(row => row.id)));
      setSkips(new Set());
      setEdits(new Map());
      setPlacements(new Map());
      priorReviews.current.clear();
    }).catch(cause => {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : 'Could not generate descriptions.');
    }).finally(() => {
      if (busyRequest.current === controller) busyRequest.current = null;
    });
    return () => { controller.abort(); busyRequest.current?.abort(); };
  }, [session, initialSelection, retry]);

  const rememberReview = (candidate: Candidate, producer: string) => {
    const versions = priorReviews.current.get(candidate.id) ?? [];
    priorReviews.current.set(candidate.id, [
      ...versions.filter(version => version.producer !== producer || !sameReviewCandidate(version.candidate, candidate)),
      { candidate, producer, selected: selected.has(candidate.id), skipped: skips.has(candidate.id),
        text: edits.get(candidate.id), placement: placements.get(candidate.id) },
    ]);
  };

  const search = async (draftRequest?: DraftRequest, draftFlow = false) => {
    if ((!question.trim() && !draftRequest && !draftFlow) || !review || busyRequest.current) return;
    const controller = new AbortController();
    busyRequest.current = controller;
    setFocusing(true);
    setDraftingFlow(draftFlow);
    focusTrigger.current = draftFlow ? 'flow' : 'question';
    setFocus(undefined);
    setFocusError('');
    setFocusCanceled(false);
    try {
      const current = await requestBatch(activeSession, controller.signal, {
        question: draftFlow ? undefined : question.trim(), draftRequest, draftFlow, ...references,
      });
      if (controller.signal.aborted) return;
      if (current.producer !== review.batch.producer || !valuesEqual(current.candidates, review.batch.candidates)) {
        throw new Error('The capture evidence changed during review. Close and generate descriptions again.');
      }
      const drafts = aiCandidates(current);
      if (drafts.length && !current.focus?.receiptId) {
        throw new Error('The comparison receipt is missing. Run AI focus again.');
      }
      if (drafts.length || (derived.length && current.focus?.status === 'matched')) {
        const rows = reviewCaptureDescriptions(session.sequence, session.source, {
          ...current, candidates: [...current.candidates, ...drafts],
        });
        if (!valuesEqual(derived, drafts)) {
          const nextSelected = new Set(selected);
          const nextSkips = new Set(skips);
          const nextEdits = new Map(edits);
          const nextPlacements = new Map(placements);
          for (const previous of derived) {
            rememberReview(previous, review.batch.producer);
            if (previous.draftStyle === 'flow' && previous.baseCandidateId && selected.has(previous.id)) nextSelected.add(previous.baseCandidateId);
            nextSelected.delete(previous.id);
            nextSkips.delete(previous.id);
            nextEdits.delete(previous.id);
            nextPlacements.delete(previous.id);
          }
          for (const candidate of drafts) {
            const previous = priorReviews.current.get(candidate.id)?.find(version => version.producer === current.producer
              && valuesEqual(version.candidate, candidate));
            const eligible = rows.some(row => row.id === candidate.id && row.eligible);
            const useDraftByDefault = !previous && candidate.draftStyle === 'flow' && (!candidate.baseCandidateId
              || (!nextSkips.has(candidate.baseCandidateId) && !nextEdits.has(candidate.baseCandidateId)));
            if (eligible && (previous?.selected || useDraftByDefault)) {
              if (candidate.draftStyle === 'flow' && candidate.baseCandidateId) nextSelected.delete(candidate.baseCandidateId);
              nextSelected.add(candidate.id);
            }
            if (eligible && previous?.skipped) nextSkips.add(candidate.id);
            if (eligible && previous?.text !== undefined) nextEdits.set(candidate.id, previous.text);
            if (eligible && previous?.placement) nextPlacements.set(candidate.id, previous.placement);
          }
          setSelected(nextSelected);
          setSkips(nextSkips);
          setEdits(nextEdits);
          setPlacements(nextPlacements);
        }
        setReview({ batch: { ...review.batch, comparisonCandidate: current.comparisonCandidate,
          draftCandidates: current.draftCandidates, focus: drafts.length ? current.focus : undefined }, rows });
      }
      setFocus(current.focus ?? { status: 'unavailable' });
    } catch (cause) {
      if (!controller.signal.aborted) setFocusError(draftFlow ? flowDraftMessage.unavailable
        : cause instanceof Error ? cause.message : focusMessage.unavailable);
    } finally {
      if (busyRequest.current === controller) busyRequest.current = null;
      if (!controller.signal.aborted) { setFocusing(false); setDraftingFlow(false); }
    }
  };

  const cancelFocus = () => {
    busyRequest.current?.abort();
    busyRequest.current = null;
    setFocusing(false);
    setDraftingFlow(false);
    setFocusCanceled(true);
  };

  useEffect(() => {
    if (focusCanceled) (focusTrigger.current === 'flow' ? draftButton : findButton).current?.focus();
  }, [focusCanceled]);

  const loadCaseReferences = async () => {
    if (busyRequest.current) return;
    const controller = new AbortController();
    busyRequest.current = controller;
    setCheckingReference(true);
    setError('');
    try {
      const result = await captureImportJson<{ references: SavedCaseOption[] }>(
        `/api/capture-imports/${session.source.assetId}/description-case-references`, session.token, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: controller.signal,
          body: JSON.stringify(requestResource(session)),
        });
      if (!controller.signal.aborted) setCaseOptions(result.references);
    } catch (cause) {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : 'Could not load saved Case references.');
    } finally {
      if (busyRequest.current === controller) busyRequest.current = null;
      if (!controller.signal.aborted) setCheckingReference(false);
    }
  };

  const changeReview = async (next: References, nextScope?: ScopeSelection, previousReportScope?: ScopeSelection) => {
    if (!review || busyRequest.current) return;
    const controller = new AbortController();
    busyRequest.current = controller;
    setCheckingReference(true);
    setError('');
    try {
      const scopeSession = nextScope ? { ...session, messageIds: nextScope.messageIds } : activeSession;
      const batch = await requestBatch(scopeSession, controller.signal, next);
      if (controller.signal.aborted) return;
      const rows = reviewCaptureDescriptions(session.sequence, session.source, batch);
      const priorCandidates = new Map(review.batch.candidates.map(candidate => [candidate.id, candidate]));
      for (const candidate of derived) priorCandidates.set(candidate.id, candidate);
      for (const row of review.rows) {
        const candidate = priorCandidates.get(row.id);
        if (candidate && row.eligible) rememberReview(candidate, review.batch.producer);
      }
      const candidates = new Map(batch.candidates.map(candidate => [candidate.id, candidate]));
      const nextSelected = new Set<string>();
      const nextSkips = new Set<string>();
      const nextEdits = new Map<string, string>();
      const nextPlacements = new Map<string, ReviewPlacement>();
      for (const row of rows) {
        const candidate = candidates.get(row.id);
        if (!row.eligible || !candidate) continue;
        const versions = priorReviews.current.get(row.id);
        const previous = versions?.find(version => version.producer === batch.producer
          && sameReviewCandidate(version.candidate, candidate))
          ?? versions?.find(version => version.producer === batch.producer
            && version.candidate === priorCandidates.get(row.id)
            && differsOnlyByOptionalVisio(version.candidate, candidate));
        if (previous?.selected || (row.defaultSelected !== false && !row.caseNoteStatus && !row.caseReference && !row.skipStatus && !versions?.length)) nextSelected.add(row.id);
        if (derived.some(candidate => candidate.draftStyle === 'flow' && candidate.baseCandidateId === row.id
          && selected.has(candidate.id)) && previous) nextSelected.add(row.id);
        if (previous?.skipped) nextSkips.add(row.id);
        if (previous?.text !== undefined) nextEdits.set(row.id, previous.text);
        if (previous?.placement) nextPlacements.set(row.id, previous.placement);
      }
      setSelected(nextSelected);
      setSkips(nextSkips);
      setEdits(nextEdits);
      setPlacements(nextPlacements);
      setReferences(next);
      if (nextScope) {
        setSelection(nextScope);
        setReportOrigin(previousReportScope);
      }
      setReview({ batch, rows });
      setFocus(undefined);
      setFocusError('');
      setFocusCanceled(false);
    } catch (cause) {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : 'Could not refresh the description review.');
    } finally {
      if (busyRequest.current === controller) busyRequest.current = null;
      if (!controller.signal.aborted) setCheckingReference(false);
    }
  };

  const cancelEvidenceCheck = () => {
    busyRequest.current?.abort();
    busyRequest.current = null;
    restoreScopeFocus.current = true;
    setCheckingReference(false);
  };

  const updatePlacement = (id: string, change: ReviewPlacement) => setPlacements(previous =>
    new Map(previous).set(id, { ...previous.get(id), ...change }));
  const acceptedEdits = () => new Map<string, DescriptionEdit>(review?.rows.filter(row => selected.has(row.id)).map(row => {
    const text = edits.get(row.id) ?? row.text;
    const placement = placements.get(row.id);
    return [row.id, placement === undefined ? text : { text, ...placement }];
  }));
  const apply = async () => {
    if (!review || (!selected.size && !skips.size && !canSkipFocus) || busyRequest.current) return;
    const accepted = acceptedEdits();
    const dismissed = skipFocusOnly ? new Set(rankedEligible) : skips;
    const controller = new AbortController();
    busyRequest.current = controller;
    setApplying(true);
    setError('');
    try {
      // Confirm the asset and Case are still available to this owner after review.
      const comparisonReceiptId = derived.some(candidate => accepted.has(candidate.id) || dismissed.has(candidate.id)
        || rankedEligible.includes(candidate.id)) ? derivedFocus?.receiptId : undefined;
      const current = await requestBatch(activeSession, controller.signal, { ...references, comparisonReceiptId });
      if (controller.signal.aborted) return;
      const prior = new Map(review.batch.candidates.map(candidate => [candidate.id, candidate]));
      const fresh = new Map(current.candidates.map(candidate => [candidate.id, candidate]));
      for (const candidate of derived) prior.set(candidate.id, candidate);
      for (const candidate of aiCandidates(current)) fresh.set(candidate.id, candidate);
      const reviewedIds = new Set([...accepted.keys(), ...dismissed, ...rankedEligible]);
      if (current.producer !== review.batch.producer || [...reviewedIds].some(id =>
        !valuesEqual(prior.get(id), fresh.get(id)))) {
        throw new Error('The capture evidence changed during review. Close and generate descriptions again.');
      }
      const next = applyCaptureDescriptions(session.sequence, session.source, {
        ...current, candidates: [...current.candidates, ...aiCandidates(current)],
        ...(comparisonReceiptId ? { focus: derivedFocus } : focus ? { focus } : {}),
      }, accepted, dismissed);
      if (!onApply(activeSession, next)) throw new Error('The draft changed during review. Close and generate descriptions again.');
      onClose();
    } catch (cause) {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : 'Could not apply descriptions.');
    } finally {
      if (busyRequest.current === controller) busyRequest.current = null;
      if (!controller.signal.aborted) setApplying(false);
    }
  };

  const hasBlank = review?.rows.some(row => selected.has(row.id) && !(edits.get(row.id) ?? row.text).trim());
  const previewSelection = (trigger: HTMLButtonElement) => {
    if (!review) return;
    try {
      const accepted = acceptedEdits();
      const proposed = applyCaptureDescriptions(session.sequence, session.source, {
        ...review.batch, candidates: [...review.batch.candidates, ...derived], focus: derivedFocus,
      }, accepted);
      const scoped = new Set(activeSession.messageIds);
      witnessTrigger.current = trigger;
      previousScroll.current = listScroll.current?.scrollTop ?? 0;
      setPreviewSteps(proposed.filter(step => step.type !== 'message' || (step.capture?.assetId === session.source.assetId
        && step.capture.messageIds.some(id => scoped.has(id)))));
      setError('');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not preview the selected descriptions.');
    }
  };
  const canBulkSelect = (row: ReviewRow) => row.eligible && !row.skipStatus && !skips.has(row.id);
  const activeFocus = derivedFocus ?? focus;
  const rankedEligible = activeFocus?.receiptId && activeFocus.status === 'matched'
    ? (review?.rows ?? []).filter(row => canBulkSelect(row) && !row.caseNoteStatus && activeFocus.ids?.includes(row.id)).map(row => row.id) : [];
  const canSkipFocus = rankedEligible.length > 0;
  const skipFocusOnly = !selected.size && !skips.size && canSkipFocus;
  const rowsById = new Map(review?.rows.map(row => [row.id, row]));
  const reportChoices = review?.batch.visio?.status === 'ambiguous'
    && review.batch.visio.source.noteId === 'vsdx:83:1748' && reference?.recordingId === 'compare-current-capture'
    ? review.batch.candidates.flatMap(candidate => candidate.producer === 'pfcp-downlink-report/1'
      && candidate.targetMessageIds?.length === 2 && rowsById.get(candidate.id)?.eligible
      ? [{ id: candidate.id, messageIds: candidate.targetMessageIds, frames: candidate.witnesses.map(witness => witness.fieldFrame) }]
      : [])
    : [];
  const focusedIds = new Set(activeFocus?.ids?.filter(id => {
    const row = rowsById.get(id);
    return row && canBulkSelect(row);
  }));
  const referenceRows = review?.rows.filter(row => row.source) ?? [];
  const selectableReferenceRows = referenceRows.filter(row => (canBulkSelect(row) && !row.caseNoteStatus) || selected.has(row.id));
  const caseNoteSources = new Set(referenceRows.filter(row => row.caseNoteStatus).map(row => row.source?.noteId));
  const rankedRows = [
    ...Array.from(focusedIds, id => rowsById.get(id)).filter(row => row !== undefined),
    ...referenceRows.filter(row => !focusedIds.has(row.id)),
    ...(review?.rows.filter(row => !row.source && !focusedIds.has(row.id)) ?? []),
  ];
  const flowDraftPairs = new Map(derived.flatMap(candidate => candidate.draftStyle === 'flow' && candidate.baseCandidateId
    ? [[candidate.baseCandidateId, candidate.id], [candidate.id, candidate.baseCandidateId]] : []));
  const flowDraftBases = new Set(derived.flatMap(candidate => candidate.draftStyle === 'flow' && candidate.baseCandidateId
    ? [candidate.baseCandidateId] : []));
  const exchangeEvidenceIds = new Set(rankedRows.filter(row => (row.defaultSelected === false || flowDraftBases.has(row.id)) && row.eligible && !row.source
    && !row.caseReference && !row.skipStatus && !focusedIds.has(row.id)
    && !selected.has(row.id) && !skips.has(row.id) && !edits.has(row.id)).map(row => row.id));
  const visibleRows = showExchangeEvidence ? rankedRows : rankedRows.filter(row => !exchangeEvidenceIds.has(row.id));
  const canDraftFlow = review?.batch.flowDraftAvailable;
  if (editingScope) return <CaptureDescriptionScope session={session} filters={selection?.filters}
    onClose={() => setEditingScope(false)} onSelect={next => { setEditingScope(false); void changeReview(references, next); }} />;

  return <div className="fixed inset-0 z-[90] flex items-center justify-center bg-black/30 p-3 sm:p-6">
    <div ref={dialogRef} role="dialog" aria-modal="true" aria-labelledby={heading} tabIndex={-1}
      className={`flex max-h-[92dvh] w-full flex-col overflow-hidden rounded-lg border border-gray-200 bg-white shadow-xl ${showingPreview ? 'h-[92dvh] max-w-[86rem]' : 'max-w-3xl'}`}>
      <header className="flex shrink-0 items-center justify-between border-b border-gray-200 px-4 py-3">
        <h2 id={heading} className="text-sm font-semibold text-gray-900">Review capture descriptions</h2>
        <button type="button" aria-label="Close description review" title="Close" onClick={close}
          className="rounded p-1 text-gray-500 hover:bg-gray-100 focus-visible:ring-2 focus-visible:ring-blue-500"><X size={18} /></button>
      </header>
      <div ref={listScroll} hidden={showingPreview} className="min-h-0 overflow-y-auto px-4 py-3 text-xs text-gray-700">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-gray-600">{activeSession.messageIds.length} selected observations</p>
          {review && <button ref={scopeButton} type="button" className={`${button} inline-flex items-center gap-1.5`}
            disabled={checkingReference || focusing || applying} onClick={() => {
              restoreScopeFocus.current = true;
              setEditingScope(true);
            }}><ListFilter size={14} aria-hidden="true" /> Change description scope</button>}
          {reportOrigin && <button type="button" className={`${button} inline-flex items-center gap-1.5`}
            disabled={checkingReference || focusing || applying} onClick={() => {
              restoreScopeFocus.current = true;
              void changeReview(references, reportOrigin);
            }}><ArrowLeft size={14} aria-hidden="true" /> Back to previous scope</button>}
        </div>
        {!review && !error && <p role="status" className="mt-3 flex items-center gap-2"><Loader2 size={14} className="animate-spin" />Checking capture evidence…</p>}
        {review && <>
          {!!review.batch.visioReferences?.length && <label className="mt-3 block space-y-1 font-medium text-gray-800">
            <span>Visio reference</span>
            <select value={reference ? referenceKey(reference) : ''} disabled={checkingReference || focusing || applying}
              className="block w-full min-w-0 rounded-md border border-gray-300 bg-white px-2 py-1.5 font-normal focus-visible:ring-2 focus-visible:ring-blue-500"
              onChange={event => void changeReview({ reference: review.batch.visioReferences?.find(item =>
                referenceKey(item) === event.target.value) })}>
              <option value="">None</option>
              {review.batch.visioReferences.map(item => {
                const value = referenceKey(item);
                return <option key={value} value={value}>{item.label}</option>;
              })}
            </select>
          </label>}
          {selectableReferenceRows.length > 0 && <button type="button" className={button + ' mt-2'}
            disabled={checkingReference || focusing || applying}
            onClick={() => setSelected(new Set(selectableReferenceRows.map(row => row.id)))}>
            Select only Visio descriptions
          </button>}
          {!caseOptions ? <button type="button" className={`${button} mt-2 inline-flex items-center gap-1.5`}
            disabled={checkingReference || focusing || applying} onClick={() => void loadCaseReferences()}>
            <FolderOpen size={14} aria-hidden="true" /> Browse saved Case references
          </button> : <div className="mt-2 space-y-1 font-medium text-gray-800">
            <label htmlFor={heading + '-case-reference'}>Saved Case reference</label>
            <select id={heading + '-case-reference'} value={caseReference ? caseReferenceKey(caseReference) : ''}
              disabled={checkingReference || focusing || applying}
              className="block w-full min-w-0 rounded-md border border-gray-300 bg-white px-2 py-1.5 font-normal focus-visible:ring-2 focus-visible:ring-blue-500"
              onChange={event => void changeReview({ caseReference: caseOptions.find(item => caseReferenceKey(item) === event.target.value) })}>
              <option value="">{caseOptions.length ? 'None' : 'No saved HTTP/2 descriptions'}</option>
              {caseReference && !caseOptions.some(item => caseReferenceKey(item) === caseReferenceKey(caseReference)) &&
                <option value={caseReferenceKey(caseReference)}>Previously selected revision</option>}
              {caseOptions.map(item => <option key={caseReferenceKey(item)} value={caseReferenceKey(item)}>{item.label}</option>)}
            </select>
            <button type="button" className="text-blue-700 hover:underline focus-visible:ring-2" disabled={checkingReference || focusing || applying}
              onClick={() => void loadCaseReferences()}>Refresh saved references</button>
          </div>}
          {checkingReference && <div className="mt-2 flex flex-wrap items-center gap-2">
            <p role="status">Checking capture evidence…</p>
            <button type="button" className={button} onClick={cancelEvidenceCheck}>Stop waiting for capture evidence</button>
          </div>}
          {review.batch.caseComparison && <details className="mt-2 border-l border-gray-300 pl-2 text-gray-700" open>
            <summary className="cursor-pointer font-medium">Saved Case comparison</summary>
            <p className="mt-1">{review.batch.caseComparison.reason}</p>
            <p className="mt-1 whitespace-pre-wrap break-words text-gray-600">{review.batch.caseComparison.originalText}</p>
            {review.batch.caseComparison.path && <a href={review.batch.caseComparison.path} target="_blank" rel="noopener noreferrer"
              className="mt-1 inline-flex items-center gap-1 text-blue-700 hover:underline focus-visible:ring-2">
              <ExternalLink size={12} aria-hidden="true" /> Open source field in Preview
            </a>}
          </details>}
          {review.batch.visio?.reason && <div className="mt-2 border-l border-gray-300 pl-2">
            <p role="status">{review.batch.visio.reason}</p>
            <p className="mt-1 break-words">{review.batch.visio.source.reference} · {review.batch.visio.source.originalText.trim()}</p>
            {reportChoices.length > 0 && <ul aria-label="Verified PFCP report ranges" className="mt-2 flex flex-wrap gap-2">
              {reportChoices.map(report => <li key={report.id}>
                <button type="button" className={`${button} inline-flex items-center gap-1.5`}
                  disabled={checkingReference || focusing || applying} onClick={() => {
                    restoreScopeFocus.current = true;
                    void changeReview(references, { messageIds: report.messageIds },
                      selection ?? { messageIds: activeSession.messageIds });
                  }}><ListFilter size={14} aria-hidden="true" /> Review frames {report.frames.join(' and ')}</button>
              </li>)}
            </ul>}
          </div>}
          {review.batch.visioComparisons?.filter(item => item.status !== 'supported_match' && !caseNoteSources.has(item.source.noteId)).map(item =>
            <details key={item.source.noteId} className="mt-2 border-l border-gray-300 pl-2 text-gray-700">
              <summary className="cursor-pointer">{item.source.reference}{item.label ? ' · ' + item.label : ''}</summary>
              <p className="mt-1">{item.reason}</p>
              {item.witnesses.map(witness => {
                const evidence = resolveCaptureDescriptionWitness(session.sequence, session.source, witness);
                if (!evidence) return null;
                return <button key={witness.messageId} type="button" aria-label={'Inspect ' + evidence.label + ' in Preview'}
                  className="mr-3 mt-1 text-blue-700 hover:underline focus-visible:ring-2 focus-visible:ring-blue-500"
                  onClick={event => inspect(evidence, event.currentTarget)}>{evidence.label}</button>;
              })}
              <p className="mt-1 whitespace-pre-wrap break-words text-gray-600">{item.source.originalText.trim()}</p>
            </details>)}
          {canDraftFlow && <div className="mt-3 flex items-center gap-3">
            <button ref={draftButton} type="button" disabled={focusing || applying || checkingReference} onClick={() => void search(undefined, true)}
              className="inline-flex shrink-0 items-center gap-1.5 rounded-md bg-blue-600 px-3 py-1.5 font-medium text-white hover:bg-blue-700 disabled:opacity-50 focus-visible:ring-2 focus-visible:ring-blue-500">
              <PenLine size={14} aria-hidden="true" />{draftingFlow ? 'Drafting with AI…' : 'Draft with AI'}
            </button>
            <p className="text-gray-600">Sends signaling metadata and verified facts from this selection to the AI provider.</p>
          </div>}
          {review.batch.focusAvailable && <form className="mt-3 space-y-1.5 border-y border-gray-200 py-2"
            onSubmit={event => { event.preventDefault(); void search(); }}>
            <label htmlFor={heading + '-question'} className="font-medium text-gray-800">Focus question</label>
            <div className="flex flex-wrap items-center gap-2">
              <input id={heading + '-question'} maxLength={500} value={question} disabled={focusing || applying || checkingReference}
                onChange={event => { setQuestion(event.target.value); setFocus(undefined); setFocusError(''); setFocusCanceled(false); }}
                className="min-w-0 flex-1 basis-48 rounded-md border border-gray-300 px-2 py-1.5 focus-visible:ring-2 focus-visible:ring-blue-500" />
              <button ref={findButton} type="submit" disabled={focusing || applying || checkingReference || !question.trim()}
                className={button + ' disabled:opacity-50'}>{focusing && !draftingFlow ? 'Finding matches…' : 'Find with AI'}</button>
            </div>
            <p className="text-gray-600">Sends the question and limited signaling metadata to the configured AI provider.
              The question and validated result are retained with this private capture.</p>
          </form>}
          {focusing && <button type="button" className={button + ' mt-2'} onClick={cancelFocus}>Stop waiting for AI</button>}
          {focusError && <p role="alert" className="mt-2 text-red-800">{focusError}</p>}
          {focusCanceled && <p role="status" className="mt-2 text-gray-600">Stopped waiting for AI.</p>}
          {focus && <div className="mt-2 flex flex-wrap items-center gap-2">
            <p role="status" className="text-gray-600">{(focusTrigger.current === 'flow' ? flowDraftMessage : focusMessage)[focus.status]}</p>
            {focusedIds.size > 0 && !flowDraftBases.size && <button type="button" className={button} disabled={applying || checkingReference}
              onClick={() => setSelected(new Set(rankedRows.filter(row => row.eligible && !row.caseNoteStatus && focusedIds.has(row.id)).map(row => row.id)))}>
              Select suggested
            </button>}
          </div>}
          {exchangeEvidenceIds.size > 0 && <button type="button" className={button + ' mt-2'}
            aria-expanded={showExchangeEvidence} onClick={() => setShowExchangeEvidence(open => !open)}>
            {flowDraftBases.size
              ? (showExchangeEvidence ? 'Hide rule drafts and exchange evidence' : `Show rule drafts and exchange evidence (${exchangeEvidenceIds.size})`)
              : (showExchangeEvidence ? 'Hide exchange evidence' : `Show exchange evidence (${exchangeEvidenceIds.size})`)}
          </button>}
          <ul className="mt-3 divide-y divide-gray-200">{visibleRows.map(row => <li key={row.id} className="space-y-2 py-3">
            <div className="flex flex-wrap items-start gap-2">
              {row.eligible && <input type="checkbox" className="mt-0.5" aria-label={`Include ${row.title}`} checked={selected.has(row.id)} disabled={applying || checkingReference}
                onChange={event => {
                  const next = new Set(selected);
                  if (event.target.checked) {
                    const alternative = flowDraftPairs.get(row.id);
                    if (alternative) next.delete(alternative);
                    next.add(row.id);
                    if (skips.has(row.id)) setSkips(new Set([...skips].filter(id => id !== row.id)));
                  } else next.delete(row.id);
                  setSelected(next);
                }} />}
              <span className="min-w-0 flex-1 break-words font-semibold text-gray-900">{row.title}</span>
              {(focusedIds.has(row.id) || derived.some(candidate => row.id === candidate.id)) && <span className="shrink-0 text-blue-700">
                {row.draftStyle ? 'AI draft' : 'AI suggested'}</span>}
              {row.draftDisplay === 'field' && !row.draftField && <span className="shrink-0 text-gray-600">Message field</span>}
              {!row.draftCoverage && (row.draftDisplay === 'diagram' || row.draftDisplay === 'details') &&
                <select aria-label={`Placement for ${row.title}`}
                  className="shrink-0 rounded border border-gray-300 bg-white px-1.5 py-0.5 text-gray-700 focus-visible:ring-2 focus-visible:ring-blue-500"
                  disabled={!row.eligible || applying || focusing || checkingReference}
                  value={(placements.get(row.id)?.detailsOnly ?? row.draftDisplay === 'details') ? 'details' : 'diagram'}
                  onChange={event => updatePlacement(row.id, { detailsOnly: event.target.value === 'details' })}>
                  <option value="diagram">Flow diagram</option>
                  <option value="details">Message details</option>
                </select>}
              {flowDraftBases.has(row.id) && <span className="shrink-0 text-gray-600">Rule draft</span>}
              {row.eligible && row.skipStatus !== 'skipped' && <button type="button"
                className="shrink-0 text-gray-700 hover:underline focus-visible:ring-2 focus-visible:ring-blue-500"
                disabled={applying || checkingReference} aria-label={`${skips.has(row.id) ? 'Clear skip for' : 'Skip'} ${row.title}`}
                onClick={() => {
                  if (skips.has(row.id)) setSkips(new Set([...skips].filter(id => id !== row.id)));
                  else {
                    setSelected(new Set([...selected].filter(id => id !== row.id)));
                    setSkips(new Set(skips).add(row.id));
                  }
                }}>{skips.has(row.id) ? 'Clear skip' : 'Skip'}</button>}
            </div>
            {row.skipStatus && <p className="text-gray-600">{row.skipStatus === 'skipped'
              ? 'Skipped in this draft.' : 'This proposal changed since it was skipped.'}</p>}
            {row.caseNoteStatus && <p className="text-gray-600">{caseNoteStatusText[row.caseNoteStatus]}</p>}
            {row.caseReference && <p className="text-gray-600">{row.caseReference.reference}</p>}
            {row.eligible ? <textarea aria-label={`Description for ${row.title}`} value={edits.get(row.id) ?? row.text} rows={2} disabled={applying || checkingReference}
              onChange={event => setEdits(new Map(edits).set(row.id, event.target.value))}
              className="block w-full rounded-md border border-gray-300 px-2 py-1.5 leading-5 text-gray-800 focus-visible:ring-2 focus-visible:ring-blue-500" />
              : row.text && <p className="break-words">{row.text}</p>}
            {row.draftField && <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
              <span className="font-medium text-gray-700">Applies to</span>
              <button type="button" disabled={applying} aria-label={`Inspect ${row.draftField.label} ${row.draftField.value} in Preview`}
                className="text-left text-blue-700 hover:underline focus-visible:ring-2 focus-visible:ring-blue-500"
                onClick={event => { if (row.draftField) inspect(row.draftField.target, event.currentTarget); }}>
                {row.draftField.label} {row.draftField.value}</button>
            </div>}
            {row.draftCoverage && <div className="space-y-2 border-l-2 border-blue-200 pl-3">
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <label className="space-y-1 font-medium text-gray-700"><span>Applies to</span>
                  <select aria-label={`Scope for ${row.title}`} className="block w-full rounded border border-gray-300 bg-white px-2 py-1.5 focus-visible:ring-2 focus-visible:ring-blue-500"
                    disabled={applying || focusing || checkingReference}
                    value={placements.get(row.id)?.anchorOnly ? 'response' : 'group'}
                    onChange={event => updatePlacement(row.id, { anchorOnly: event.target.value === 'response' })}>
                    <option value="group">{row.draftCoverage.messageCount} messages in the exchange</option>
                    <option value="response">Final response only (frame {row.draftCoverage.anchorFrame})</option>
                  </select>
                </label>
                <label className="space-y-1 font-medium text-gray-700"><span>Show in</span>
                  <select aria-label={`Placement for ${row.title}`} className="block w-full rounded border border-gray-300 bg-white px-2 py-1.5 focus-visible:ring-2 focus-visible:ring-blue-500"
                    disabled={applying || focusing || checkingReference}
                    value={(placements.get(row.id)?.detailsOnly ?? row.draftDisplay === 'details') ? 'details' : 'diagram'}
                    onChange={event => updatePlacement(row.id, { detailsOnly: event.target.value === 'details' })}>
                    <option value="diagram">Flow diagram</option>
                    <option value="details">Message details</option>
                  </select>
                </label>
              </div>
            </div>}
            {row.reason && <p className="text-gray-600">{row.reason}</p>}
            {review.batch.focusAvailable && row.evidenceTargets.length === 4 && review.batch.candidates.some(candidate =>
              candidate.id === row.id && candidate.producer === 'sdm-change-subscription/1') &&
              <div className="flex flex-wrap gap-2">
                <button type="button" className={button + ' inline-flex items-center gap-1 disabled:opacity-50'}
                  disabled={focusing || applying || checkingReference}
                  onClick={() => void search({ candidateId: row.id, style: 'short' })}>
                  <PenLine size={13} aria-hidden="true" />Draft diagram note
                </button>
                <button type="button" className={button + ' inline-flex items-center gap-1 disabled:opacity-50'}
                  disabled={focusing || applying || checkingReference}
                  onClick={() => void search({ candidateId: row.id, style: 'detail' })}>
                  <PenLine size={13} aria-hidden="true" />Draft detail explanation
                </button>
              </div>}
            {row.source && <details className="text-gray-600">
              <summary className="cursor-pointer">{row.source.reference}</summary>
              <p className="mt-1 whitespace-pre-wrap break-words">{row.source.originalText.trim()}</p>
            </details>}
            {row.evidenceTargets.length > 0 ? <div className="flex flex-wrap gap-x-4 gap-y-1">
              {row.draftCoverage && <span className="w-full font-medium text-gray-700">Capture evidence</span>}
              {row.evidenceTargets.filter(target => target !== row.draftField?.target).map(target => <button type="button" key={target.stepId + (target.fieldId ?? '')}
                disabled={applying} aria-label={`Inspect ${target.label} in Preview`}
                className="text-left text-blue-700 hover:underline focus-visible:ring-2 focus-visible:ring-blue-500"
                onClick={event => inspect(target, event.currentTarget)}>
                {target.label}</button>)}
            </div> : row.witnesses.length > 0 && <p className="break-words text-gray-600">{row.witnesses.join(' · ')}</p>}
          </li>)}</ul>
          {review.batch.exceptions.length > 0 && <details open={derived.length === 0} className="border-t border-gray-200 py-2">
            <summary className="cursor-pointer font-medium text-gray-800">Unresolved observations ({review.batch.exceptions.length})</summary>
            <ul className="mt-2 space-y-1">{review.batch.exceptions.map((item, index) => {
              const target = observationTargets.get(item.messageId);
              return <li key={`${item.messageId}:${item.status}:${index}`} className="break-words">
                {target ? <button type="button" disabled={applying || checkingReference}
                  aria-label={`Inspect unresolved observation ${target.label} in Preview`}
                  className="text-left text-blue-700 hover:underline focus-visible:ring-2 focus-visible:ring-blue-500"
                  onClick={event => inspect(target, event.currentTarget)}>{target.label}</button>
                  : <span className="font-mono">{item.messageId}</span>} · {item.reason}
              </li>;
            })}</ul>
          </details>}
          {!review.rows.length && !review.batch.exceptions.length && <p className="py-3">No supported exchanges or registration results in this selection.</p>}
        </>}
      </div>
      {showingPreview && <>
        <div className="border-b border-gray-200 px-4 py-2"><button ref={backButton} type="button" className={`${button} inline-flex items-center gap-1.5`} onClick={closeInspection}>
          <ArrowLeft size={14} />Back to descriptions</button></div>
        <div className="relative min-h-0 flex-1"><Suspense fallback={<p role="status" className="p-4 text-xs">Loading Preview…</p>}>
          <PreviewMode steps={previewSteps ?? inspectionSteps} initialSelectedStepId={inspection?.stepId} readingEntry={readingEntry}
            useInstanceLanes={false} compactRecordedDetails allowDialogShortcuts />
        </Suspense></div>
      </>}
      {error && <p role="alert" className="border-t border-red-100 bg-red-50 px-4 py-2 text-xs text-red-800">{error}</p>}
      {!showingPreview && <footer className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-gray-200 px-4 py-3">
        {review && <span role="status" className="mr-auto text-xs text-gray-600">{selected.size} selected
          {skips.size > 0 && ` · ${skips.size} to skip`}{hasBlank ? ' · Enter text for each selected description.' : ''}</span>}
        <button type="button" className={button} onClick={close}>Cancel</button>
        {!review && error && <button type="button" className={button} onClick={() => setRetry(value => value + 1)}>Retry</button>}
        {review && <button type="button" className={button} disabled={hasBlank || applying || focusing || checkingReference}
          onClick={event => previewSelection(event.currentTarget)}>{selected.size ? 'Preview selected descriptions' : 'Preview capture'}</button>}
        {review && <button type="button" disabled={(!selected.size && !skips.size && !canSkipFocus) || hasBlank || applying || focusing || checkingReference} onClick={() => void apply()}
          className="rounded-md bg-blue-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-50 focus-visible:ring-2 focus-visible:ring-blue-500">
          {applying ? 'Applying…' : skipFocusOnly ? 'Skip AI suggestions' : skips.size ? 'Apply review' : 'Apply descriptions'}</button>}
      </footer>}
    </div>
  </div>;
}

import { lazy, Suspense, useContext, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { ArrowDown, ArrowUp, ChevronDown, ChevronLeft, ChevronRight, Copy, MoreHorizontal, Search, Trash2, X } from 'lucide-react';
import type { TestStep, GenericStep, IENode } from '../types/ie';
import { AuthContext } from '../contexts/authContextBase';
import { descriptionReferenceHref, descriptionResolutionMessage, flowNotes, flowSteps, isFlowNote, noteLinkedStepIds, notePlacement, notePlacementIssue, noteScopeLabel, notesForStep, projectNoteStepIds, type FlowNote } from '../utils/flowContent';
import './flow-description.css';
import type { DescriptionPreviewStatus } from '../utils/descriptionPresentation';
import { canOpenDescriptionField, descriptionFieldOptions, lazyDescriptionDetailUrl, messageDescriptionFields } from '../utils/descriptionFields';
import { capturedAssetFetch } from '../utils/captureImport';
import { applyCapturedScenarioRoute } from '../utils/previewScenario';
import { messagePresentation } from '../utils/messagePresentation';

const IERenderer = lazy(() => import('./ie-renderer/IERenderer'));

const previewStatusText: Record<DescriptionPreviewStatus, string> = {
  space: 'No room for this description’s labels. Read it in Flow notes.',
  'layer-hidden': 'Descriptions are hidden. Enable them in the preview’s display options.',
  'scope-hidden': 'The linked scope is not shown in this view.',
  partial: 'Only part of the linked scope is visible in this view.',
};

/** Explanatory prose has no actor, operation kind, execution facts or IE lookup. */
export default function FlowDescription({ step, hideSourceStep = false, sourceAfterText = false, deferOriginal = false }: { step: GenericStep; hideSourceStep?: boolean; sourceAfterText?: boolean; deferOriginal?: boolean }) {
  const hasOriginal = Boolean(step.annotation?.text.trim() && step.annotation.sourceText?.trim());
  const source = (step.annotation?.source || (!hideSourceStep && step.annotation?.sourceStep)) && <p className="flow-description-reference">
      {[step.annotation.source, !hideSourceStep && step.annotation.sourceStep ? `Source step ${step.annotation.sourceStep}` : ''].filter(Boolean).join(' · ')}
    </p>;
  return <article className={`flow-description${sourceAfterText ? ' flow-description-prose-first' : ''}`} aria-label="Flow description">
    {!hasOriginal && !sourceAfterText && source}
    <p className="flow-description-text">{step.annotation?.text.trim() ? step.annotation.text : step.annotation?.sourceText || 'No description added.'}</p>
    {!hasOriginal && sourceAfterText && source}
    {!!step.children.length && <section className="mt-5">
      <Suspense fallback={<p role="status" className="text-xs text-slate-600">Loading fields…</p>}>
        <IERenderer data={step.children} readOnly detailView />
      </Suspense>
    </section>}
    {hasOriginal && !deferOriginal && <DescriptionOriginal step={step} hideSourceStep={hideSourceStep} />}
  </article>;
}

function DescriptionOriginal({ step, hideSourceStep }: { step: GenericStep; hideSourceStep?: boolean }) {
  const annotation = step.annotation;
  if (!annotation?.text.trim() || !annotation.sourceText?.trim()) return null;
  const reference = [annotation.source, !hideSourceStep && annotation.sourceStep ? `Source step ${annotation.sourceStep}` : ''].filter(Boolean).join(' · ');
  return <details className="description-disclosure flow-description-original">
    <summary className="description-disclosure-summary flex cursor-pointer list-none items-center justify-between gap-2 rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 [&::-webkit-details-marker]:hidden">
      {annotation.source?.startsWith('Visio ') ? 'Original Visio text' : 'Original source text'}
      <ChevronDown className="description-disclosure-chevron h-3.5 w-3.5 shrink-0" aria-hidden="true" />
    </summary>
    {reference && <p className="flow-description-original-reference">{reference}</p>}
    <p className="flow-description-original-text">{annotation.sourceText}</p>
  </details>;
}

export function FlowDescriptionEditor({ step, steps = [], onChange, previewStatus, useInstanceLanes = false }: { step: GenericStep; steps?: TestStep[]; onChange: (step: GenericStep) => void; previewStatus?: DescriptionPreviewStatus; useInstanceLanes?: boolean }) {
  const control = 'min-w-0 max-w-full w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-sm text-slate-800 transition-colors hover:border-slate-400 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20';
  const [scopeEditing, setScopeEditing] = useState(false);
  useEffect(() => { setScopeEditing(false); }, [step.id]);
  const targets = step.annotation?.targetStepIds ?? [];
  const evidence = step.annotation?.evidenceStepIds ?? [];
  const availableTargets = flowSteps(steps);
  const messages = availableTargets.filter(target => target.type === 'message');
  const fieldMessages = messages.filter(message => !!message.capture);
  const fieldMessage = fieldMessages.find(message => message.id === targets[0]);
  const messageLanes = (message: typeof messages[number]) => {
    const { source, target, from_role, to_role, protocol } = applyCapturedScenarioRoute(message);
    return useInstanceLanes && protocol !== 'NAS-EPS' ? [from_role || source, to_role || target] : [source, target];
  };
  const participants = [...new Set(availableTargets.flatMap(target => target.type === 'message' ? messageLanes(target) : target.operation?.payloadFlow?.path ?? (target.operation?.target ? [target.operation.target] : [])))].filter(Boolean);
  const note = { ...step, annotation: step.annotation ?? { text: '' } };
  const scope = notePlacement(note);
  const placement = note.annotation.placement;
  const fieldValue = note.annotation.fieldPath?.length ? JSON.stringify(note.annotation.fieldPath) : '';
  const procedures = [...new Map(steps.filter(target => target.procedureInstanceId).map(target => [target.procedureInstanceId!, { id: target.procedureInstanceId!, title: target.procedureTitle || 'Procedure', source: target.procedureSource }])).values()];
  const ownerValue = note.procedureInstanceId ? `procedure:${note.procedureInstanceId}` : 'case';
  const issue = notePlacementIssue(note, steps);
  const resolutionMessage = descriptionResolutionMessage(note, steps);
  const anchorWarning = issue || (scope !== 'owner' ? resolutionMessage : undefined);
  const placementOpen = scopeEditing || Boolean(anchorWarning);
  const auth = useContext(AuthContext);
  const token = auth?.token ?? null;
  const capture = fieldMessage?.capture;
  const detailUrl = scope === 'field' && placementOpen && fieldMessage ? lazyDescriptionDetailUrl(fieldMessage) : undefined;
  const detailKey = detailUrl ? JSON.stringify([auth?.user?.id, step.id, fieldMessage?.id, detailUrl,
    capture?.pcapSha256, capture?.decodeRevision, capture?.readingFieldIds]) : undefined;
  const [decoded, setDecoded] = useState<{ key: string; token: string; fields: IENode[] | null }>();
  const [retry, setRetry] = useState(0);
  const currentDetail = token && decoded && decoded.key === detailKey && decoded.token === token ? decoded : undefined;
  useEffect(() => {
    setDecoded(undefined);
    if (!detailUrl || !detailKey || !token) return;
    const controller = new AbortController();
    void (async () => {
      const response = await capturedAssetFetch(detailUrl, token, controller.signal);
      if (!response.ok) throw new Error('Capture fields unavailable');
      const detail = await response.json() as { fields?: IENode[] };
      if (!Array.isArray(detail.fields)) throw new Error('Invalid capture fields');
      if (!controller.signal.aborted) setDecoded({ key: detailKey, token, fields: detail.fields });
    })().catch(() => {
      if (!controller.signal.aborted) setDecoded({ key: detailKey, token, fields: null });
    });
    return () => controller.abort();
  }, [detailUrl, detailKey, token, retry]);
  const loadedFields = currentDetail?.fields;
  const fieldOptions = useMemo(() => scope === 'field' && fieldMessage
    ? descriptionFieldOptions(messageDescriptionFields(fieldMessage, loadedFields ?? undefined)) : [], [scope, fieldMessage, loadedFields]);
  const loadFailed = Boolean(detailUrl && (!token || currentDetail?.fields === null));
  const loadingFields = Boolean(detailUrl && token && !currentDetail);
  const selectedField = fieldOptions.find(option => JSON.stringify(option.path) === fieldValue);
  const normalizedTitle = step.title.trim().replace(/\s+/g, ' ');
  const normalizedBody = (step.annotation?.text ?? '').trim().replace(/\s+/g, ' ');
  const titleBase = normalizedTitle.replace(/[.…]+$/, '').trim();
  const titleIsBody = Boolean(titleBase && normalizedBody.startsWith(titleBase));
  const updateAnnotation = (change: Partial<NonNullable<GenericStep['annotation']>>) => onChange({ ...step, annotation: { ...note.annotation, ...change } });
  const targetNumbers = new Map(availableTargets.map((target, index) => [target.id, index + 1]));
  const stepLabel = (target: TestStep) => {
    const number = targetNumbers.get(target.id);
    if (target.type !== 'message') return `${number}. ${target.title}`;
    const frames = target.capture?.assetId ? target.capture.frames : undefined;
    const coordinate = frames?.length ? `Frame ${frames.join(', ')} · ` : '';
    return `${number}. ${coordinate}${target.messageName} · ${messageLanes(target).join(' → ')}`;
  };
  const toggleTarget = (id: string, checked: boolean) => onChange({
    ...step,
    annotation: { text: step.annotation?.text ?? '', ...step.annotation, targetStepIds: checked ? [...new Set([...targets, id])] : targets.filter(targetId => targetId !== id) },
  });
  const toggleEvidence = (id: string, checked: boolean) => {
    const next = checked ? [...new Set([...evidence, id])] : evidence.filter(value => value !== id);
    updateAnnotation({ evidenceStepIds: next.length ? next : undefined });
  };
  return <section aria-label="Description editor" className="description-editor min-w-0">
    <label className="description-editor-field block"><span className="description-editor-label">Description</span>
      <textarea rows={7} placeholder="Explain this part of the flow…" className={`${control} description-editor-body block min-h-40 resize-y leading-6`} value={step.annotation?.text ?? ''} onChange={event => onChange({ ...step, annotation: { ...step.annotation, text: event.target.value } })} />
    </label>
    {previewStatus && <p role="status" className="description-editor-hint">{previewStatusText[previewStatus]}</p>}
    <details key={`title-${step.id}`} className="description-disclosure description-editor-section mt-5">
      <summary className="description-disclosure-summary flex cursor-pointer list-none items-start gap-3 rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 [&::-webkit-details-marker]:hidden">
        <span className="description-editor-section-label shrink-0">Title</span>
        <span className="description-editor-section-value min-w-0 flex-1 truncate">{titleIsBody ? 'Uses description text' : step.title || 'Optional'}</span>
        <ChevronDown className="description-disclosure-chevron h-3.5 w-3.5 shrink-0 text-slate-500" aria-hidden="true" />
      </summary>
      <label className="description-editor-section-body block pb-4"><span className="sr-only">Title</span>
        <input aria-label="Title" placeholder="Add a short title" className={control} value={step.title} onChange={event => onChange({ ...step, title: event.target.value })} />
      </label>
    </details>
    {scope === 'steps' && <label className="flex items-start gap-2 px-0.5 py-3 text-xs text-slate-700">
      <input type="checkbox" className="mt-0.5" checked={placement?.kind !== 'steps' || !placement.detailsOnly}
        onChange={event => updateAnnotation({ placement: event.target.checked ? { kind: 'steps' } : { kind: 'steps', detailsOnly: true } })} />
      <span>
        <span className="block font-medium">Show on the flow diagram</span>
        <span className="mt-0.5 block text-slate-500">Step details and Flow notes always include this description.</span>
      </span>
    </label>}
    <details key={`placement-${step.id}`} open={placementOpen} className="description-disclosure description-editor-section" onToggle={event => setScopeEditing(event.currentTarget.open)}>
      <summary className="description-disclosure-summary flex cursor-pointer list-none items-start gap-3 rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 [&::-webkit-details-marker]:hidden">
        <span className="description-editor-section-label shrink-0">Placement</span>
        <span className="description-editor-section-value min-w-0 flex-1 break-words">{detailUrl && selectedField ? `Field · ${selectedField.label}` : noteScopeLabel(note, steps).replace(/^Applies to /, '')}</span>
        <ChevronDown className="description-disclosure-chevron mt-0.5 h-3.5 w-3.5 shrink-0 text-slate-500" aria-hidden="true" />
      </summary>
      <div className="description-editor-section-body space-y-3 pb-4">
    <label className="block space-y-1.5"><span className="description-editor-label">Scope</span>
      <select aria-label="Description scope" className={control} value={scope === 'owner' ? ownerValue : scope} onChange={event => {
        const kind = event.target.value;
        const procedure = procedures.find(item => `procedure:${item.id}` === kind);
        if (kind === 'case' || procedure) onChange({ ...step, procedureInstanceId: procedure?.id, procedureTitle: procedure?.title, procedureSource: procedure?.source, annotation: { ...note.annotation, targetStepIds: undefined, placement: undefined, fieldPath: undefined } });
        else updateAnnotation({ targetStepIds: kind === 'field' && fieldMessage && targets.length === 1 ? targets : undefined, fieldPath: kind === 'field' ? [] : undefined, placement: kind === 'between' ? { kind: 'between' } : kind === 'node' ? { kind: 'node' } : kind === 'reference' ? { kind: 'reference' } : { kind: 'steps' } });
      }}>
        <option value="case">Entire case</option>
        {procedures.map(procedure => <option key={procedure.id} value={`procedure:${procedure.id}`}>Entire procedure · {procedure.title}</option>)}
        <option value="steps">Selected steps</option>
        {(fieldMessages.length > 0 || scope === 'field') && <option value="field">Message field</option>}
        <option value="between">Between steps</option>
        <option value="node">Node note</option>
        <option value="reference">Procedure reference</option>
      </select>
    </label>
    {scope !== 'owner' && <p className="description-editor-hint">Owner: {note.procedureInstanceId ? `Procedure · ${note.procedureTitle || 'Untitled procedure'}` : 'Case'}</p>}
    {scope === 'steps' && <fieldset className="min-w-0 space-y-2">
      <legend className="description-editor-label">Selected steps{targets.length ? ` · ${targets.length}` : ''}</legend>
      <div className="max-h-52 overflow-y-auto">
        {availableTargets.map(target => <label key={target.id} className="flex items-start gap-2 py-1 text-xs text-slate-700">
          <input type="checkbox" checked={targets.includes(target.id)} onChange={event => toggleTarget(target.id, event.target.checked)} className="mt-0.5 rounded border-slate-300" />
          <span className="min-w-0 break-words">{stepLabel(target)}</span>
        </label>)}
        {targets.filter(id => !availableTargets.some(target => target.id === id)).map(id => <label key={id} className="flex items-start gap-2 py-1 text-xs text-amber-800">
          <input type="checkbox" checked onChange={() => toggleTarget(id, false)} className="mt-0.5" />
          <span className="break-all">Unavailable step · {id}</span>
        </label>)}
      </div>
    </fieldset>}
    {scope === 'field' && <div className="space-y-3">
      <label className="block space-y-1.5"><span className="description-editor-label">Message</span>
        <select aria-label="Description message" className={control} value={targets[0] ?? ''} onChange={event => updateAnnotation({ targetStepIds: event.target.value ? [event.target.value] : undefined, fieldPath: [] })}>
          <option value="">Choose recorded message</option>
          {targets[0] && !fieldMessage && <option value={targets[0]}>Unavailable message</option>}
          {fieldMessages.map(message => <option key={message.id} value={message.id}>{stepLabel(message)}</option>)}
        </select>
      </label>
      <label className="block space-y-1.5"><span className="description-editor-label">Field</span>
        <select aria-label="Description field" className={control} value={fieldValue} disabled={loadingFields || loadFailed || (!fieldOptions.length && !fieldValue)} onChange={event => updateAnnotation({ fieldPath: fieldOptions.find(option => JSON.stringify(option.path) === event.target.value)?.path ?? [] })}>
          <option value="">{fieldMessage && !fieldOptions.length && !loadingFields && !loadFailed ? 'No recorded fields available' : 'Choose field'}</option>
          {fieldValue && !selectedField && <option value={fieldValue}>{loadingFields || loadFailed ? 'Saved field' : 'Unavailable field'}</option>}
          {fieldOptions.map(option => <option key={JSON.stringify(option.path)} value={JSON.stringify(option.path)}>{option.label}</option>)}
        </select>
      </label>
      {loadingFields && <p role="status" className="description-editor-hint">Loading capture fields…</p>}
      {loadFailed && <div className="description-editor-hint">
        <p role="status">{token ? 'Capture fields could not be loaded.' : 'Sign in to open this private capture.'}</p>
        {token && <button type="button" className="text-blue-700 underline" onClick={() => { setDecoded(undefined); setRetry(value => value + 1); }}>Retry loading fields</button>}
      </div>}
    </div>}
    {(placement?.kind === 'node' || placement?.kind === 'between') && <label className="block space-y-1.5"><span className="description-editor-label">{placement.kind === 'between' ? 'Related node (optional)' : 'Node'}</span>
      <select aria-label="Description node" className={control} value={placement.participantId ?? ''} onChange={event => updateAnnotation({placement:{...placement,participantId:event.target.value || undefined}})}>
        <option value="">{placement.kind === 'between' ? 'No specific node' : 'Choose node'}</option>
        {placement.participantId && !participants.includes(placement.participantId) && <option value={placement.participantId}>Unavailable node · {placement.participantId}</option>}
        {participants.map(id => <option key={id} value={id}>{id}</option>)}
      </select>
    </label>}
    {placement?.kind === 'reference' && <div className="grid min-w-0 gap-3">{(['startParticipantId','endParticipantId'] as const).map(key => <label key={key} className="block space-y-1.5"><span className="description-editor-label">{key === 'startParticipantId' ? 'From node' : 'To node'}</span>
      <select aria-label={key === 'startParticipantId' ? 'Reference start node' : 'Reference end node'} className={control} value={placement[key] ?? ''} onChange={event => updateAnnotation({placement:{...placement,[key]:event.target.value || undefined}})}>
        <option value="">Choose node</option>
        {placement[key] && !participants.includes(placement[key]!) && <option value={placement[key]}>Unavailable node · {placement[key]}</option>}
        {participants.map(id => <option key={id} value={id}>{id}</option>)}
      </select>
    </label>)}</div>}
    {placement && placement.kind !== 'steps' && <div className="description-boundaries grid min-w-0 gap-3">
      {(['afterStepId', 'beforeStepId'] as const).map(key => <label key={key} className="block space-y-1.5">
        <span className="description-editor-label">{key === 'afterStepId' ? 'After' : 'Before'}</span>
        <select aria-label={key === 'afterStepId' ? 'After step' : 'Before step'} className={control} value={placement[key] ?? ''} onChange={event => updateAnnotation({ placement: { ...placement, [key]: event.target.value || undefined } })}>
          <option value="">{placement.kind === 'between' ? 'Choose step' : 'Not specified'}</option>
          {placement[key] && !availableTargets.some(target => target.id === placement[key]) && <option value={placement[key]}>Unavailable step</option>}
          {availableTargets.map(target => <option key={target.id} value={target.id}>{stepLabel(target)}</option>)}
        </select>
      </label>)}
    </div>}
    <details key={`related-${step.id}`} className="description-disclosure description-editor-section">
      <summary className="description-disclosure-summary cursor-pointer">
        <span className="description-editor-section-label">Related messages{evidence.length ? ` · ${evidence.length}` : ''}</span>
      </summary>
      <fieldset aria-label="Related messages" className="description-editor-section-body max-h-52 min-w-0 overflow-y-auto pb-4">
        {messages.map(target => <label key={target.id} className="flex items-start gap-2 py-1 text-xs text-slate-700">
          <input type="checkbox" checked={evidence.includes(target.id)} onChange={event => toggleEvidence(target.id, event.target.checked)} className="mt-0.5 rounded border-slate-300" />
          <span className="min-w-0 break-words">{stepLabel(target)}</span>
        </label>)}
        {evidence.filter(id => !messages.some(target => target.id === id)).map(id => <label key={id} className="flex items-start gap-2 py-1 text-xs text-amber-800">
          <input type="checkbox" checked onChange={() => toggleEvidence(id, false)} className="mt-0.5" />
          <span className="break-all">Unavailable message · {id}</span>
        </label>)}
      </fieldset>
    </details>
    {placement?.kind === 'reference' && <div className="space-y-3">
      <label className="block space-y-1.5"><span className="description-editor-label">Destination</span>
        <select aria-label="Reference destination" className={control} value={note.annotation.reference?.procedureInstanceId ? `procedure:${note.annotation.reference.procedureInstanceId}` : note.annotation.reference && 'href' in note.annotation.reference ? 'link' : ''} onChange={event => updateAnnotation({reference:event.target.value === 'link' ? {href:''} : event.target.value.startsWith('procedure:') ? {procedureInstanceId:event.target.value.slice(10)} : undefined})}>
          <option value="">Description only</option><option value="link">Link</option>
          {note.annotation.reference?.procedureInstanceId && !procedures.some(p => p.id === note.annotation.reference?.procedureInstanceId) && <option value={`procedure:${note.annotation.reference.procedureInstanceId}`}>Unavailable procedure</option>}
          {procedures.map(p => <option key={p.id} value={`procedure:${p.id}`}>{p.title}</option>)}
        </select>
      </label>
      {note.annotation.reference && 'href' in note.annotation.reference && <label className="block space-y-1.5"><span className="description-editor-label">Link</span><input type="url" aria-label="Procedure reference link" className={control} placeholder="https://…" value={note.annotation.reference.href ?? ''} onChange={event => updateAnnotation({reference:{href:event.target.value}})}/></label>}
    </div>}
    {(issue || resolutionMessage) && <p role="status" className={`description-editor-status text-xs ${anchorWarning ? 'is-warning' : ''}`}>{issue || resolutionMessage}</p>}
      </div>
    </details>
    <details key={step.id} className="description-disclosure description-editor-section">
      <summary className="description-disclosure-summary flex cursor-pointer list-none items-start gap-3 rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 [&::-webkit-details-marker]:hidden">
        <span className="description-editor-section-label shrink-0">Source</span>
        <span className="description-editor-section-value min-w-0 flex-1 break-words">{[note.annotation.sourceStep ? `Step ${note.annotation.sourceStep}` : '', note.annotation.source || (note.annotation.sourceText ? 'Original text' : 'Add a reference')].filter(Boolean).join(' · ')}</span>
        <ChevronDown className="description-disclosure-chevron mt-0.5 h-3.5 w-3.5 shrink-0 text-slate-500" aria-hidden="true" />
      </summary>
      <label className="description-editor-section-body block space-y-1.5 pb-4"><span className="description-editor-label">Reference <span className="font-normal text-slate-500">(optional)</span></span>
        <input aria-label="Reference" placeholder="For example, TS 23.502 §4.2.2.2" className={control} value={step.annotation?.source ?? ''} onChange={event => onChange({ ...step, annotation: { text: '', ...step.annotation, source: event.target.value } })} />
      </label>
      <label className="description-editor-section-body block space-y-1.5 pb-4"><span className="description-editor-label">Original source text <span className="font-normal text-slate-500">(optional)</span></span>
        <textarea aria-label="Original source text" rows={5} className={`${control} block resize-y leading-6`} value={note.annotation.sourceText ?? ''} onChange={event => updateAnnotation({ sourceText: event.target.value.trim() ? event.target.value : undefined })} />
      </label>
    </details>
  </section>;
}

/** The same compact document navigation in authoring and reading surfaces. */
type NoteSearch = { open: boolean; query: string };

export function DescriptionNavigation({ notes, selectedId, onSelect, label, actions, spaceOmittedIds, searchable = false, searchState, onSearchChange }: {
  notes: GenericStep[]; selectedId: string; onSelect: (id: string) => void; label: string; actions?: ReactNode; spaceOmittedIds?: readonly string[]; searchable?: boolean;
  searchState?: NoteSearch; onSearchChange?: (state: NoteSearch) => void;
}) {
  const index = notes.findIndex(note => note.id === selectedId);
  const [localSearch, setLocalSearch] = useState<NoteSearch>({ open: false, query: '' });
  const { open: searchOpen, query } = searchState ?? localSearch;
  const setSearch = onSearchChange ?? setLocalSearch;
  const trigger = useRef<HTMLButtonElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const searchId = useId();
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const matches = words.length ? notes.flatMap((note, position) => {
    const text = [note.title, note.annotation?.text, note.annotation?.sourceText, note.annotation?.source, note.annotation?.sourceStep].join(' ').toLowerCase();
    return words.every(word => text.includes(word)) ? [{ note, position }] : [];
  }) : [];
  useEffect(() => { if (searchOpen) search.current?.focus(); }, [searchOpen]);
  const closeSearch = () => {
    setSearch({ open: false, query: '' });
    trigger.current?.focus();
  };
  const selectMatch = (id: string) => {
    onSelect(id);
    closeSearch();
  };
  const button = 'inline-flex h-8 w-8 shrink-0 items-center justify-center rounded text-slate-600 hover:bg-slate-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 disabled:text-slate-300 disabled:hover:bg-transparent';
  const title = (note: GenericStep) => note.title.trim() || note.annotation?.text.trim().replace(/\s+/g, ' ').slice(0, 96) || 'Untitled description';
  return <div className="min-w-0" onKeyDown={event => {
    if (event.key === 'Escape' && searchOpen) { event.stopPropagation(); event.preventDefault(); closeSearch(); }
  }}>
  <div className="description-navigation flex min-w-0 items-center gap-1.5">
    <select aria-label={label} value={selectedId} onChange={event => onSelect(event.target.value)} className="h-8 min-w-0 flex-1 rounded-md border border-slate-300 bg-white px-2 text-xs text-slate-700 hover:border-slate-400 focus-visible:border-blue-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/20">
      {index < 0 && <option value="" disabled>Select a description</option>}
      {notes.map((note, position) => <option key={note.id} value={note.id}>{position + 1}. {title(note)}{spaceOmittedIds?.includes(note.id) ? ' · Not placed in flow' : ''}</option>)}
    </select>
    <span className="description-navigation-count shrink-0 px-1 text-[11px]" aria-label={`Note ${index + 1} of ${notes.length}`}>{index + 1} / {notes.length}</span>
    <button type="button" aria-label="Previous description" title="Previous description" disabled={index <= 0} onClick={() => onSelect(notes[index - 1].id)} className={button}><ChevronLeft className="h-3.5 w-3.5" aria-hidden="true" /></button>
    <button type="button" aria-label="Next description" title="Next description" disabled={index < 0 || index >= notes.length - 1} onClick={() => onSelect(notes[index + 1].id)} className={button}><ChevronRight className="h-3.5 w-3.5" aria-hidden="true" /></button>
    {actions}
    {searchable && <button ref={trigger} type="button" aria-label="Search flow notes" title="Search flow notes"
      aria-expanded={searchOpen} aria-controls={searchOpen ? searchId : undefined}
      onClick={() => searchOpen ? closeSearch() : setSearch({ open: true, query: '' })} className={button}>
      {searchOpen ? <X className="h-4 w-4" aria-hidden="true" /> : <Search className="h-4 w-4" aria-hidden="true" />}
    </button>}
  </div>
    {searchable && searchOpen && <div id={searchId} className="mt-2 max-w-lg border-b border-slate-200 pb-2">
      <input ref={search} type="search" aria-label="Find a description" placeholder="Search titles, text, or source…" value={query}
        onChange={event => setSearch({ open: true, query: event.currentTarget.value })} onKeyDown={event => {
          if (event.key === 'Enter' && matches.length === 1) { event.preventDefault(); selectMatch(matches[0].note.id); }
        }} className="h-8 w-full rounded-md border border-slate-300 bg-white px-2.5 text-xs text-slate-900 focus-visible:border-blue-600 focus-visible:outline-blue-600" />
      {words.length > 0 && <>
        <p role="status" className="mt-1.5 text-xs text-slate-600">{matches.length ? `${matches.length} ${matches.length === 1 ? 'match' : 'matches'}` : 'No matching descriptions'}</p>
        {matches.length > 0 && <ul aria-label="Matching descriptions" className="mt-1 max-h-32 overflow-y-auto overscroll-contain">
          {matches.map(({ note, position }) => <li key={note.id}><button type="button" onClick={() => selectMatch(note.id)}
            className="flex min-h-8 w-full gap-2 px-2 py-1.5 text-left text-xs leading-5 text-slate-800 hover:bg-slate-100 focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-blue-600">
            <span className="shrink-0 text-slate-600 tabular-nums">{position + 1}.</span>
            <span className="min-w-0 break-words"><span className="font-medium">{title(note)}</span>
              {note.annotation?.source && <span className="block text-slate-600">{note.annotation.source}</span>}</span>
          </button></li>)}
        </ul>}
      </>}
    </div>}
  </div>;
}

export function DescriptionActions({ stepId, canMoveUp, canMoveDown, onMove, onDuplicate, onDelete }: {
  stepId: string; canMoveUp: boolean; canMoveDown: boolean; onMove?: (id: string, direction: -1 | 1) => void; onDuplicate?: (id: string) => void; onDelete?: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const container = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const menuId = useId();
  useEffect(() => { setOpen(false); }, [stepId]);
  useEffect(() => {
    if (!open) return;
    const frame = requestAnimationFrame(() => menu.current?.querySelector<HTMLButtonElement>('button:not([disabled])')?.focus());
    const dismiss = (event: PointerEvent) => { if (!container.current?.contains(event.target as Node)) setOpen(false); };
    document.addEventListener('pointerdown', dismiss);
    return () => { cancelAnimationFrame(frame); document.removeEventListener('pointerdown', dismiss); };
  }, [open]);
  const actions = [
    ...(onMove ? [{ label: 'Move up', Icon: ArrowUp, disabled: !canMoveUp, run: () => onMove(stepId, -1) }, { label: 'Move down', Icon: ArrowDown, disabled: !canMoveDown, run: () => onMove(stepId, 1) }] : []),
    ...(onDuplicate ? [{ label: 'Duplicate', Icon: Copy, disabled: false, run: () => onDuplicate(stepId) }] : []),
    ...(onDelete ? [{ label: 'Delete note', Icon: Trash2, disabled: false, run: () => onDelete(stepId) }] : []),
  ];
  if (!actions.length) return null;
  return <div ref={container} className="relative shrink-0" onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false); }} onKeyDown={event => {
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); setOpen(false); trigger.current?.focus(); }
  }}>
    <button ref={trigger} type="button" aria-label="Note actions" title="Note actions" aria-haspopup="menu" aria-expanded={open} aria-controls={open ? menuId : undefined} onClick={() => setOpen(value => !value)} onKeyDown={event => {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); setOpen(true); }
    }} className="inline-flex h-8 w-8 items-center justify-center rounded text-slate-600 hover:bg-slate-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500"><MoreHorizontal className="h-4 w-4" aria-hidden="true" /></button>
    {open && <div ref={menu} id={menuId} role="menu" aria-label="Note actions" className="absolute right-0 top-full z-40 mt-1 w-40 rounded-md border border-slate-200 bg-white p-1 shadow-lg" onKeyDown={event => {
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not([disabled])'));
      const index = items.indexOf(document.activeElement as HTMLButtonElement);
      items[event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : (index + (event.key === 'ArrowUp' ? -1 : 1) + items.length) % items.length]?.focus();
    }}>{actions.map(({ label, Icon, disabled, run }) => <button key={label} type="button" role="menuitem" disabled={disabled} onClick={() => { setOpen(false); trigger.current?.focus(); run(); }} className={`flex w-full items-center gap-2 rounded px-2 py-2 text-left text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-500 disabled:text-slate-300 ${label === 'Delete note' ? 'text-red-700 hover:bg-red-50' : 'text-slate-700 hover:bg-slate-50'}`}><Icon className="h-3.5 w-3.5" aria-hidden="true" />{label}</button>)}</div>}
  </div>;
}

export function isFlowDescription(step: TestStep | null | undefined): step is GenericStep & { annotation: NonNullable<GenericStep['annotation']> } {
  return isFlowNote(step);
}

/** One contextual entry in the selected item's details, never a control on every diagram row. */
export function StepDescriptions({ steps, stepId, onOpenNote, onAddNote }: {
  steps: TestStep[];
  stepId: string;
  onOpenNote?: (id: string, trigger: HTMLButtonElement) => void;
  onAddNote?: (placement: 'steps' | 'between') => void;
}) {
  const notes = notesForStep(steps, stepId);
  if (!onAddNote && (!onOpenNote || !notes.length)) return null;
  const link = 'rounded text-left text-xs text-blue-700 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500';
  const directNotes = onAddNote ? [] : notes.filter(note => note.annotation.placement?.kind === 'steps' && note.annotation.placement.detailsOnly);
  const groupedNotes = notes.filter(note => !directNotes.includes(note));
  const showGroup = Boolean(onAddNote) || groupedNotes.length > 1;
  const visibleNotes = showGroup ? directNotes : notes;
  const openNote = (note: FlowNote) => <button key={note.id} data-step-description={note.id} type="button" className={`block ${link}`} onClick={event => onOpenNote?.(note.id, event.currentTarget)}>{note.title || 'Untitled description'}</button>;
  return <div key={stepId} data-step-descriptions={stepId} className="space-y-2 border-b border-slate-100 pb-2">
    {onOpenNote && visibleNotes.length > 0 && <div className="space-y-2">{visibleNotes.map(openNote)}</div>}
    {showGroup && <details>
      <summary className="cursor-pointer rounded py-1 text-xs text-slate-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500">Descriptions{groupedNotes.length ? ` · ${groupedNotes.length}` : ''}</summary>
      <div className="space-y-2 pt-2">
        {onOpenNote && groupedNotes.map(openNote)}
        {onAddNote && <div className="flex flex-wrap gap-x-4 gap-y-2">
          <button type="button" className={link} onClick={() => onAddNote('steps')}>Describe this step</button>
          <button type="button" disabled={!flowSteps(steps).some((step, index, list) => step.id === stepId && index < list.length - 1)} className={`${link} disabled:text-slate-400 disabled:no-underline`} onClick={() => onAddNote('between')}>Describe after this step</button>
        </div>}
      </div>
    </details>}
  </div>;
}

/** Shared canvas entries choose among original records in the existing reader. */
export function DescriptionLocationReader({ notes, steps, onSelect, onShowAll }: {
  notes: FlowNote[];
  steps: TestStep[];
  onSelect: (id: string, trigger: HTMLButtonElement) => void;
  onShowAll: () => void;
}) {
  const mixedOwners = new Set(notes.map(note => note.procedureInstanceId ?? null)).size > 1;
  const titles = notes.map(note => (note.title.trim() && note.title.trim() !== 'New description' ? note.title : note.annotation.text).trim() || 'Untitled description');
  const titleCounts = new Map<string, number>();
  titles.forEach(title => titleCounts.set(title, (titleCounts.get(title) ?? 0) + 1));
  return <div aria-label="Descriptions at this location" className="min-w-0 space-y-4">
    <button type="button" className="rounded text-xs text-blue-700 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500" onClick={onShowAll}>All flow notes</button>
    {notes[0] && <p className="break-words text-xs leading-5 text-slate-500">{noteScopeLabel(notes[0], steps)}</p>}
    {notes.length ? <ul className="divide-y divide-slate-100">
      {notes.map((note, index) => <li key={note.id}><button type="button" data-description-choice={note.id}
        className="block w-full rounded px-1 py-3 text-left hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500"
        onClick={event => onSelect(note.id, event.currentTarget)}>
        <span className="block break-words text-sm font-medium leading-5 text-slate-800">{titles[index]}</span>
        {mixedOwners && <span className="mt-1 block break-words text-xs leading-5 text-slate-500">{note.procedureInstanceId ? `Procedure · ${note.procedureTitle || 'Untitled procedure'}` : 'Case note'}</span>}
        {(titleCounts.get(titles[index]) ?? 0) > 1 && <span className="mt-1 block line-clamp-2 break-words text-xs leading-5 text-slate-500">{note.annotation.text}</span>}
      </button></li>)}
    </ul> : <p role="status" className="text-sm text-slate-500">These descriptions are no longer at this location. Open All flow notes to find them.</p>}
  </div>;
}

export function FlowNotesReader({ steps, projectedSteps, referenceSteps = projectedSteps ?? steps, ownerId, ownerTitle, onOpenStep, onOpenProcedureStep = onOpenStep, onOpenField, onShowAll, onAddNote, onEditNote, showTitle = true, preferredNoteId, selectedNoteId, focusedNote, proseFirst = false, onSelectNote, onActiveNoteChange, getLocation, spaceOmittedIds, searchState, onSearchChange }: {
  steps: TestStep[];
  projectedSteps?: TestStep[];
  referenceSteps?: readonly TestStep[];
  ownerId?: string | null;
  ownerTitle: string;
  onOpenStep?: (id: string) => void;
  onOpenProcedureStep?: (id: string) => void;
  onOpenField?: (stepId: string, path: string[]) => void;
  onShowAll?: () => void;
  onAddNote?: () => void;
  onEditNote?: (id: string) => void;
  showTitle?: boolean;
  preferredNoteId?: string;
  proseFirst?: boolean;
  selectedNoteId?: string;
  focusedNote?: FlowNote;
  onSelectNote?: (id: string) => void;
  onActiveNoteChange?: (id: string | undefined) => void;
  getLocation?: (id: string) => { count: number; locate: () => void; showAll: () => void } | undefined;
  spaceOmittedIds?: readonly string[];
  searchState?: NoteSearch;
  onSearchChange?: (state: NoteSearch) => void;
}) {
  const notes = focusedNote ? [focusedNote] : flowNotes(steps, ownerId);
  const [selectedId, setSelectedId] = useState(() => preferredNoteId ?? notes[0]?.id ?? '');
  const previousOwner = useRef(ownerId);
  const ownerChanged = previousOwner.current !== ownerId;
  useEffect(() => {
    if (previousOwner.current === ownerId) return;
    previousOwner.current = ownerId;
    setSelectedId(notes.some(note => note.id === preferredNoteId) ? preferredNoteId! : notes[0]?.id ?? '');
  }, [ownerId, notes, preferredNoteId]);
  useEffect(() => { if (preferredNoteId) setSelectedId(preferredNoteId); }, [preferredNoteId]);
  const requestedId = selectedNoteId ?? (ownerChanged ? notes[0]?.id : selectedId || notes[0]?.id);
  const selectedNote = focusedNote ?? notes.find(note => note.id === requestedId);
  const location = selectedNote ? getLocation?.(selectedNote.id) : undefined;
  useEffect(() => { onActiveNoteChange?.(selectedNote?.id); }, [selectedNote?.id, onActiveNoteChange]);
  useEffect(() => {
    if (!selectedId && selectedNote) setSelectedId(selectedNote.id);
  }, [selectedId, selectedNote?.id]);
  const byId = new Map(steps.filter(step => !isFlowNote(step)).map(step => [step.id, step]));
  const issue = selectedNote ? notePlacementIssue(selectedNote, steps) : undefined;
  const statusMessage = selectedNote ? issue || descriptionResolutionMessage(selectedNote, steps, projectedSteps ?? steps) : undefined;
  const linkedMessages = (selectedNote ? noteLinkedStepIds(selectedNote) : []).map(id => {
    const target = byId.get(id);
    return { id, target, label: target?.type === 'message' ? target.messageName : target?.title };
  });
  const linkLabelCounts = new Map<string, number>();
  for (const { target, label } of linkedMessages) {
    if (target?.type === 'message' && label) linkLabelCounts.set(label, (linkLabelCounts.get(label) ?? 0) + 1);
  }
  const fieldPath = selectedNote?.annotation.fieldPath;
  const fieldStepId = selectedNote?.annotation.targetStepIds?.[0];
  const suggestion = selectedNote?.annotation.captureSuggestion;
  const linkedEvidence = suggestion?.caseNoteStatus || suggestion?.nodePlacement || suggestion?.producer === 'capture-description-draft/1'
    || fieldPath?.length || (selectedNote?.annotation.targetStepIds?.length ?? 0) > 1
    ? suggestion : undefined;
  const destination = selectedNote?.annotation.placement?.kind === 'reference' ? selectedNote.annotation.reference : undefined;
  const destinationMembers = destination?.procedureInstanceId
    ? flowSteps(steps).filter(step => step.procedureInstanceId === destination.procedureInstanceId)
    : [];
  const destinationIds = destinationMembers.length ? projectNoteStepIds(destinationMembers.map(step => step.id), steps, referenceSteps) : undefined;
  const destinationStep = destinationIds && referenceSteps.find(step => !isFlowNote(step) && destinationIds.has(step.id)
    && (!step.procedureInstanceId || step.procedureInstanceId === destination?.procedureInstanceId));
  const destinationHref = descriptionReferenceHref(destination?.href);
  return <div aria-label="Flow notes" className="min-w-0 space-y-4">
    {!focusedNote && location && location.count > 1 ? <button type="button" className="rounded text-xs text-blue-700 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500" onClick={location.showAll}>All {location.count} descriptions here</button> : null}
    {(showTitle || onAddNote || (ownerId !== undefined && onShowAll)) && <header className="border-b border-slate-100 pb-3">
      <div className="flex items-center justify-between gap-3">
        {showTitle && <h2 className="text-sm font-semibold text-slate-900">{ownerTitle}</h2>}
        {onAddNote && <button type="button" className="text-xs font-medium text-blue-700 hover:underline" onClick={onAddNote}>Add note</button>}
      </div>
      {ownerId !== undefined && onShowAll && <button type="button" className="mt-2 text-xs text-blue-700 hover:underline" onClick={onShowAll}>All flow notes</button>}
    </header>}
    {notes.length === 0 ? <p className="text-sm text-slate-500">No notes for this item.</p> : <>
      {!focusedNote && (notes.length > 1 || !selectedNote) && <DescriptionNavigation notes={notes} selectedId={selectedNote?.id ?? ''} onSelect={id => { if (onSelectNote) onSelectNote(id); else setSelectedId(id); }} label="Select flow note" spaceOmittedIds={spaceOmittedIds} searchable={notes.length >= 12} searchState={searchState} onSearchChange={onSearchChange} />}
      {!selectedNote && <p role="status" className="text-sm text-slate-500">This description is no longer available.</p>}
      {selectedNote && <article key={selectedNote.id} data-note-id={selectedNote.id} className={proseFirst ? 'flow-note-reading space-y-4' : 'space-y-4'}>
        {!focusedNote && !proseFirst && location && <button type="button" className="text-xs text-blue-700 hover:underline" onClick={location.locate}>Show in flow</button>}
        <div>
          {!focusedNote && !proseFirst && <p className="mb-2 break-words text-xs font-medium text-slate-500">{noteScopeLabel(selectedNote, steps)}{selectedNote.annotation.sourceStep ? ` · Source step ${selectedNote.annotation.sourceStep}` : ''}</p>}
          {!focusedNote && selectedNote.title && !selectedNote.annotation.text.startsWith(selectedNote.title.replace(/…$/, '')) && <h3 className="mb-3 text-sm font-medium text-slate-800">{selectedNote.title}</h3>}
          <FlowDescription step={selectedNote} hideSourceStep sourceAfterText={!!focusedNote || proseFirst} deferOriginal />
          {(focusedNote || proseFirst) && <p className="mt-1 break-words text-xs leading-5 text-slate-600">{noteScopeLabel(selectedNote, steps)}{selectedNote.annotation.sourceStep ? ` · Source step ${selectedNote.annotation.sourceStep}` : ''}</p>}
        </div>
        {(focusedNote || proseFirst) && location && <div className="flex flex-wrap gap-x-4 gap-y-2">
          <button type="button" className="rounded text-xs text-blue-700 hover:underline" onClick={location.locate}>Show in flow</button>
          {location.count > 1 && <button type="button" className="rounded text-xs text-blue-700 hover:underline" onClick={location.showAll}>All {location.count} descriptions here</button>}
        </div>}
        {destination?.procedureInstanceId && (destinationStep && onOpenProcedureStep
          ? <button type="button" className="text-xs text-blue-700 hover:underline" onClick={() => onOpenProcedureStep(destinationStep.id)}>Open referenced procedure · {destinationMembers[0]?.procedureTitle || 'Procedure'}</button>
          : <p role="status" className="text-xs text-slate-500">{destinationMembers.length && !destinationStep ? 'Referenced procedure is not shown in this view.' : 'Referenced procedure unavailable.'}</p>)}
        {destination?.href && (destinationHref ? <a className="block text-xs text-blue-700 underline underline-offset-2" href={destinationHref} target="_blank" rel="noopener noreferrer">Open procedure reference ↗</a> : <p role="status" className="text-xs text-slate-500">Reference link unavailable. Edit the note to update its destination.</p>)}
        {statusMessage && <p role="status" className={`flow-note-status text-xs ${issue || notePlacement(selectedNote) !== 'owner' ? 'is-warning' : ''}`}>{statusMessage}</p>}
        {fieldStepId && fieldPath?.length && !issue && onOpenField && <button type="button" className="rounded text-xs text-blue-700 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500" onClick={() => onOpenField(fieldStepId, fieldPath)}>Show referenced field</button>}
        {spaceOmittedIds?.includes(selectedNote.id) && <p role="status" className="text-xs leading-5 text-slate-500">Not shown in flow: there is no clear space for all of this description’s labels. Its full text and linked steps remain available here.</p>}
        {linkedMessages.length ? <ul aria-label={selectedNote.annotation.evidenceStepIds ? 'Related messages' : undefined} className="flow-note-links space-y-2 border-t border-slate-100 pt-3">
          {linkedMessages.map(({ id, target, label }) => {
            let readableLabel = label;
            const capture = target?.type === 'message' ? target.capture : undefined;
            const fields = linkedEvidence && capture && capture.assetId === linkedEvidence.assetId
              && capture.pcapSha256 === linkedEvidence.pcapSha256 && capture.decodeRevision === linkedEvidence.decodeRevision
              && capture.messageIds.length === 1 && linkedEvidence.evidenceMessageIds.includes(capture.messageIds[0])
              ? linkedEvidence.fields.filter(field => field.messageId === capture.messageIds[0]) : [];
            const [witness] = fields;
            const isPrimaryField = id === fieldStepId && !issue && fieldPath?.length === witness?.path.length
              && fieldPath?.every((segment, index) => segment === witness.path[index]);
            const evidence = target?.type === 'message' && fields.length === 1 && capture?.frames.includes(witness.frame)
              && canOpenDescriptionField(target, witness.path) && !isPrimaryField ? witness : undefined;
            if (target?.type === 'message' && label && (linkLabelCounts.get(label) ?? 0) > 1) {
              const nas = messagePresentation(target).nas;
              if (nas && nas.basis !== 'decoder_label' && nas.basis !== 'undecoded_payload' && nas.messageName !== label) {
                readableLabel = `${label} · NAS ${nas.messageName}`;
              } else if (target.capture && target.source && target.target) {
                const route = applyCapturedScenarioRoute(target);
                readableLabel = `${label} · ${route.source} → ${route.target}`;
              }
            }
            return <li key={id}>{target && onOpenStep
              ? <button type="button" className="text-left text-xs text-blue-700 hover:underline" onClick={() => onOpenStep(id)}>Open {readableLabel}</button>
              : <span className="text-xs text-slate-500">{target ? readableLabel : 'Referenced step unavailable'}</span>}
              {evidence && onOpenField && <button type="button" className="ml-2 rounded text-xs text-blue-700 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500"
                aria-label={`Show evidence field from frame ${evidence.frame}`} onClick={() => onOpenField(id, evidence.path)}>Frame {evidence.frame}</button>}
            </li>;
          })}
        </ul> : null}
        <DescriptionOriginal step={selectedNote} hideSourceStep />
        {onEditNote && <button type="button" className="text-xs font-medium text-blue-700 hover:underline" onClick={() => onEditNote(selectedNote.id)}>Edit note</button>}
      </article>}
    </>}
  </div>;
}

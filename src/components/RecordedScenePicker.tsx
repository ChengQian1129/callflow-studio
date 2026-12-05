import { ArrowLeft, ArrowRight, BookOpen, Check, ChevronDown, ChevronRight, Flag, Search, SlidersHorizontal, X } from 'lucide-react';
import { useCallback, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { RecordedCondition, RecordedScene, RecordedScenarioSet } from '../utils/publicCase';

const sameCondition = (first: RecordedCondition, second: RecordedCondition) =>
  first.label === second.label && first.value === second.value;

const withCondition = (filters: RecordedCondition[], condition: RecordedCondition) =>
  [...filters.filter(filter => filter.label !== condition.label), condition];

export function matchingScenes(set: RecordedScenarioSet, filters: RecordedCondition[]) {
  const exclusion = set.exclusions?.find(rule => rule.when.every(condition => filters.some(filter => sameCondition(filter, condition))));
  if (exclusion) return { scenes: [], status: 'Incompatible', reason: `Incompatible conditions. ${exclusion.reason}` };
  const scenes = set.scenes ?? [];
  const matches = scenes.filter(scene => filters.every(filter => scene.conditions.some(condition => sameCondition(condition, filter))));
  if (matches.length) return { scenes: matches, status: '', reason: '' };
  const source = set.sourceCoverage?.find(rule => rule.conditions.length === filters.length
    && rule.conditions.every(condition => filters.some(filter => sameCondition(filter, condition))));
  if (source) return { scenes: [], status: 'Not recorded', reason: `${source.reason} No verified recording is attached for this selection.` };
  const missingRecordedConditions = scenes.some(scene => filters.every(filter =>
    !scene.conditions.some(condition => condition.label === filter.label && condition.value !== filter.value)));
  return { scenes: [], status: 'Unconfirmed', reason: missingRecordedConditions
    ? 'This selection is unconfirmed in the attached recordings.'
    : 'No recording matches. Source coverage for this selection is unconfirmed.' };
}

type PickerPage = { view: 'scenes' | 'conditions' } | { view: 'values'; label: string };

const focusRing = 'focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-blue-700';
const optionClass = `preview-scene-option flex min-h-10 w-full items-center gap-2 rounded-md px-2.5 py-2 text-left hover:bg-slate-50 ${focusRing}`;

export default function RecordedScenePicker({ set, active, activeRecordingId, onChoose, onReadSource, onInspect }: {
  set: RecordedScenarioSet;
  active: RecordedScene;
  activeRecordingId?: string;
  onChoose: (sceneId: string) => void;
  onReadSource: (noteId: string, returnFocusTo: HTMLButtonElement) => void;
  onInspect: (recordingId: string, stepId: string) => void;
}) {
  const singleRecording = active.recordingIds.length === 1 && set.items.find(recording => recording.id === activeRecordingId);
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const conditions = useRef<HTMLButtonElement>(null);
  const back = useRef<HTMLButtonElement>(null);
  const firstFocus = useRef<'search' | 'panel' | 'conditions'>('search');
  const [open, setOpen] = useState(false);
  const [page, setPage] = useState<PickerPage>();
  const [query, setQuery] = useState('');
  const [filters, setFilters] = useState<RecordedCondition[]>([]);

  const close = useCallback((restoreFocus: boolean) => {
    if (restoreFocus) trigger.current?.focus({ preventScroll: true });
    else if (document.activeElement instanceof HTMLElement && panel.current?.contains(document.activeElement)) document.activeElement.blur();
    setOpen(false);
  }, []);

  const show = (keyboard: boolean) => {
    firstFocus.current = keyboard || !window.matchMedia?.('(pointer: coarse)').matches ? 'search' : 'panel';
    setQuery('');
    setFilters([]);
    setPage({ view: 'scenes' });
    setOpen(true);
  };

  useLayoutEffect(() => {
    const surface = panel.current;
    const anchor = trigger.current;
    if (!surface || !anchor) return;
    surface.inert = !open;
    if (!open) return;
    const viewport = window.visualViewport;
    const place = () => {
      const bounds = anchor.getBoundingClientRect();
      const edge = 8;
      const gap = 6;
      const viewportLeft = viewport?.offsetLeft ?? 0;
      const viewportTop = viewport?.offsetTop ?? 0;
      const viewportRight = viewportLeft + (viewport?.width ?? window.innerWidth);
      const viewportBottom = viewportTop + (viewport?.height ?? window.innerHeight);
      const below = viewportBottom - bounds.bottom - gap - edge;
      const above = bounds.top - viewportTop - gap - edge;
      const flip = below < 208 && above > below;
      const width = Math.min(400, Math.max(0, viewportRight - viewportLeft - edge * 2));
      surface.dataset.side = flip ? 'above' : 'below';
      surface.style.width = `${width}px`;
      surface.style.left = `${Math.max(viewportLeft + edge, Math.min(bounds.left, viewportRight - width - edge))}px`;
      surface.style.top = flip ? 'auto' : `${bounds.bottom + gap}px`;
      surface.style.bottom = flip ? `${window.innerHeight - bounds.top + gap}px` : 'auto';
      surface.style.maxHeight = `${Math.max(0, Math.min(408, flip ? above : below))}px`;
    };
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !root.current?.contains(event.target)) close(false);
    };
    place();
    document.addEventListener('pointerdown', outside);
    window.addEventListener('resize', place);
    viewport?.addEventListener('resize', place);
    viewport?.addEventListener('scroll', place);
    return () => {
      document.removeEventListener('pointerdown', outside);
      window.removeEventListener('resize', place);
      viewport?.removeEventListener('resize', place);
      viewport?.removeEventListener('scroll', place);
    };
  }, [open, close]);

  useLayoutEffect(() => {
    if (!open || !page) return;
    if (body.current) body.current.scrollTop = 0;
    const target = page.view !== 'scenes' ? back.current
      : firstFocus.current === 'search' ? search.current : firstFocus.current === 'conditions' ? conditions.current : panel.current;
    target?.focus({ preventScroll: true });
  }, [open, page]);

  const facets = useMemo(() => {
    const groups = new Map<string, Set<string>>();
    const scenes = set.scenes ?? [];
    for (const condition of [...(set.conditionOptions ?? []), ...scenes.flatMap(scene => scene.conditions),
      ...(set.sourceCoverage ?? []).flatMap(rule => rule.conditions),
      ...(set.exclusions ?? []).flatMap(rule => rule.when)]) {
      const values = groups.get(condition.label) ?? new Set<string>();
      values.add(condition.value);
      groups.set(condition.label, values);
    }
    return [...groups].filter(([label, values]) => values.size > 1 || scenes.some(scene => !scene.conditions.some(row => row.label === label)));
  }, [set]);
  const matching = matchingScenes(set, filters);
  const words = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  const results = matching.scenes.filter(scene => {
    const text = [scene.label, ...scene.conditions.flatMap(condition => [condition.label, condition.value])].join(' ').toLowerCase();
    return words.every(word => text.includes(word));
  });
  const otherConditions = set.unavailable.filter(choice => choice.group === 'condition');
  const otherOutcomes = set.unavailable.filter(choice => choice.group === 'failure');
  const sourceAlternatives = (label: string, choices: RecordedScenarioSet['unavailable']) => choices.length > 0 && <details className="group">
    <summary className={`inline-flex min-h-7 max-w-full cursor-pointer list-none items-center gap-1 rounded-sm font-medium text-slate-700 hover:text-slate-900 [&::-webkit-details-marker]:hidden ${focusRing}`}>
      <ChevronRight className="h-3.5 w-3.5 shrink-0 group-open:rotate-90" aria-hidden="true" />{label}
    </summary>
    <dl className="space-y-2 pb-1 pl-[18px] pt-1 [overflow-wrap:anywhere]">{choices.map(choice => {
      const noteId = activeRecordingId && choice.noteIdsByRecording?.[activeRecordingId];
      return <div key={choice.label}>
        <dt className="font-medium text-slate-900">{choice.label}</dt>
        <dd><span>{choice.reason}</span>
          {noteId && <div><button type="button" aria-label={`Read source: ${choice.label}`}
            onClick={() => { if (trigger.current) { close(true); onReadSource(noteId, trigger.current); } }}
            className={`inline-flex min-h-8 max-w-full items-center gap-1.5 rounded-sm font-medium text-blue-700 hover:underline ${focusRing}`}>
            <BookOpen className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />Read source
          </button></div>}
        </dd>
      </div>;
    })}</dl>
  </details>;

  const returnToScenes = () => {
    firstFocus.current = 'conditions';
    setPage({ view: 'scenes' });
  };

  return <div ref={root} className="min-w-0 max-w-full" onBlur={event => {
    if (open && event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) close(false);
  }} onKeyDown={event => {
    if (event.key === 'Escape' && open) {
      event.preventDefault();
      event.stopPropagation();
      close(true);
    }
  }}>
    <button ref={trigger} type="button" aria-labelledby={`${id}-label ${id}-active`} aria-haspopup="dialog"
      aria-expanded={open} aria-controls={page ? id : undefined} onClick={event => open ? close(true) : show(event.detail === 0)}
      onKeyDown={event => { if (!open && event.key === 'ArrowDown') { event.preventDefault(); show(true); } }}
      className="preview-scene-trigger inline-flex min-h-8 max-w-full items-center gap-2 rounded-md border border-transparent px-2 py-1 text-left text-xs leading-4 text-slate-700 transition-colors hover:border-slate-200 hover:bg-slate-50 focus-visible:outline-blue-700 aria-expanded:border-slate-200 aria-expanded:bg-slate-100 motion-reduce:transition-none">
      <span id={`${id}-label`} className="shrink-0 text-slate-600">Scenario</span>
      <span id={`${id}-active`} className="min-w-0 font-semibold text-slate-900 [overflow-wrap:anywhere]">{active.label}</span>
      <ChevronDown className={`h-3.5 w-3.5 shrink-0 text-slate-600 transition-transform duration-150 motion-reduce:transition-none ${open ? 'rotate-180' : ''}`} aria-hidden="true" />
    </button>
    {page && <div ref={panel} id={id} role="dialog" aria-label="Case scenarios" aria-hidden={!open} tabIndex={-1} data-open={open}
      className="preview-scene-popup flex flex-col overflow-hidden rounded-lg border border-slate-200 bg-white focus:outline-none">
      {page.view === 'scenes' ? <div className="flex shrink-0 items-center gap-1.5 border-b border-slate-100 p-2">
        <label className={`flex min-h-9 min-w-0 flex-1 items-center gap-2 rounded-md border border-slate-300 px-2.5 text-slate-600 focus-within:border-blue-700 ${focusRing}`}>
          <Search className="h-4 w-4 shrink-0" aria-hidden="true" />
          <input ref={search} aria-label="Search scenarios" type="search" value={query} placeholder="Search scenarios…"
            onChange={event => { setQuery(event.currentTarget.value); if (body.current) body.current.scrollTop = 0; }}
            onKeyDown={event => {
              const result = body.current?.querySelector<HTMLButtonElement>('[data-scene-result]');
              if (event.key === 'ArrowDown' && result) { event.preventDefault(); result.focus(); }
            }}
            className="w-full min-w-0 bg-transparent text-sm text-slate-900 placeholder:text-slate-600 focus-visible:outline-none" />
        </label>
        {!!facets.length && <button ref={conditions} type="button" onClick={() => setPage({ view: 'conditions' })}
          className={`preview-scene-option inline-flex min-h-9 shrink-0 items-center gap-1.5 rounded-md px-2 text-xs font-medium text-slate-700 hover:bg-slate-100 ${focusRing}`}>
          <SlidersHorizontal className="h-3.5 w-3.5" aria-hidden="true" />Conditions
        </button>}
      </div> : <div className="flex shrink-0 items-center gap-2 border-b border-slate-100 p-2">
        <button ref={back} type="button" aria-label={page.view === 'values' ? 'Back to conditions' : 'Back to scenarios'}
          onClick={() => page.view === 'values' ? setPage({ view: 'conditions' }) : returnToScenes()}
          className={`preview-scene-option inline-flex min-h-9 min-w-9 shrink-0 items-center justify-center rounded-md text-slate-700 hover:bg-slate-100 ${focusRing}`}>
          <ArrowLeft className="h-4 w-4" aria-hidden="true" />
        </button>
        <h2 className="min-w-0 text-sm font-semibold text-slate-900 [overflow-wrap:anywhere]">{page.view === 'values' ? page.label : 'Filter by condition'}</h2>
      </div>}
      <div ref={body} className="custom-scrollbar min-h-0 overflow-y-auto overscroll-contain">
        {page.view === 'scenes' && <>
          {filters.length > 0 && <ul className="flex flex-wrap items-center gap-1.5 px-3 pt-2" aria-label="Applied conditions">
            {filters.map(condition => <li key={condition.label} className="max-w-full">
              <button type="button" aria-label={`Remove ${condition.label} filter`} onClick={() => {
                setFilters(previous => previous.filter(row => row.label !== condition.label));
                conditions.current?.focus({ preventScroll: true });
              }} className={`inline-flex min-h-7 max-w-full items-center gap-1 rounded border border-slate-300 bg-slate-50 px-1.5 py-0.5 text-left text-xs text-slate-700 hover:bg-slate-100 ${focusRing}`}>
                <span className="[overflow-wrap:anywhere]">{condition.label}: {condition.value}</span><X className="h-3 w-3 shrink-0" aria-hidden="true" />
              </button>
            </li>)}
            {filters.length > 1 && <li><button type="button" onClick={() => { setFilters([]); conditions.current?.focus({ preventScroll: true }); }}
              className={`min-h-7 rounded px-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100 ${focusRing}`}>Clear filters</button></li>}
          </ul>}
          <div className="p-1.5">
            {results.length ? <>
              <div role="status" className="flex items-center justify-between px-2.5 pb-1 pt-1.5 text-xs font-medium text-slate-600">
                <span>Recorded scenarios</span><span>{results.length}</span>
              </div>
              <ul aria-label="Recorded scenarios" className="space-y-0.5" onKeyDown={event => {
                if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
                const rows = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[data-scene-result]')];
                const index = rows.findIndex(row => row === document.activeElement);
                if (index === -1) return;
                event.preventDefault();
                if (event.key === 'ArrowUp' && index === 0) search.current?.focus();
                else rows[event.key === 'Home' ? 0 : event.key === 'End' ? rows.length - 1
                  : Math.max(0, Math.min(rows.length - 1, index + (event.key === 'ArrowDown' ? 1 : -1)))]?.focus();
              }}>
                {results.map(scene => <li key={scene.id}>
                  <button type="button" data-scene-result aria-current={scene.id === active.id ? 'true' : undefined}
                    aria-label={scene.label} aria-describedby={`${id}-${scene.id}-conditions`}
                    onClick={() => { close(true); onChoose(scene.id); }}
                    className={`${optionClass} aria-[current=true]:bg-blue-50/70`}>
                    <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                      <span className="block text-sm font-semibold leading-5 text-slate-900">{scene.label}</span>
                      <span id={`${id}-${scene.id}-conditions`} className="mt-0.5 block text-xs leading-5 text-slate-600">
                        {scene.conditions.map(condition => `${condition.label}: ${condition.value}`).join(' · ')}
                      </span>
                    </span>
                    {scene.id === active.id && <Check className="h-4 w-4 shrink-0 text-blue-700" aria-hidden="true" />}
                  </button>
                  {scene.id === active.id && singleRecording && <div className="flex flex-wrap gap-x-3 px-2.5 pb-1 text-xs text-blue-700" role="group" aria-label="Recorded checkpoints">
                    {([['result', ArrowRight], ['ending', Flag]] as const).map(([kind, Icon]) => <button key={kind} type="button"
                      aria-label={`Read recorded ${kind}`} title={singleRecording[kind]}
                      onClick={() => { close(true); onInspect(singleRecording.id, singleRecording[`${kind}StepId`]); }}
                      className={`inline-flex min-h-8 items-center gap-1.5 rounded-sm px-1 font-medium capitalize hover:underline ${focusRing}`}>
                      <Icon size={14} aria-hidden="true" />{kind}
                    </button>)}
                  </div>}
                </li>)}
              </ul>
            </> : <p role="status" className="px-2.5 py-3 text-sm leading-snug text-slate-700">
              {matching.status && <strong className="mb-1 block font-semibold text-slate-900">{matching.status}</strong>}
              {matching.reason || 'No recorded scenarios match this search.'}
            </p>}
          </div>
          {(set.scope || set.unavailable.length > 0) && <div className="border-t border-slate-100 px-3 py-2 text-xs leading-5 text-slate-600">
            {set.scope && <p className="[overflow-wrap:anywhere]">Recorded scope · {set.scope}</p>}
            {sourceAlternatives('Other source conditions', otherConditions)}
            {sourceAlternatives('Unrecorded source outcomes', otherOutcomes)}
          </div>}
        </>}
        {page.view === 'conditions' && <ul className="space-y-0.5 p-1.5" aria-label="Scenario conditions">
          {facets.map(([label]) => {
            const applied = filters.find(filter => filter.label === label)?.value;
            return <li key={label}><button type="button" onClick={() => setPage({ view: 'values', label })} className={optionClass}>
              <span className="min-w-0 flex-1 text-sm font-medium text-slate-900 [overflow-wrap:anywhere]">{label}</span>
              {applied && <span className="max-w-[45%] text-right text-xs text-slate-600 [overflow-wrap:anywhere]">{applied}</span>}
              <ChevronRight className="h-3.5 w-3.5 shrink-0 text-slate-600" aria-hidden="true" />
            </button></li>;
          })}
        </ul>}
        {page.view === 'values' && <ul className="space-y-0.5 p-1.5" aria-label={`${page.label} values`}>
          {[...(facets.find(([label]) => page.label === label)?.[1] ?? [])].map(value => {
            const filter = { label: page.label, value };
            const next = withCondition(filters, filter);
            const option = matchingScenes(set, next);
            return { filter, next, option };
          }).sort((first, second) => second.option.scenes.length - first.option.scenes.length).map(({ filter, next, option }) => <li key={filter.value}>
            <button type="button" onClick={() => { setFilters(next); returnToScenes(); }} className={optionClass}>
              <span className="min-w-0 flex-1 text-sm font-medium text-slate-900 [overflow-wrap:anywhere]">{filter.value}</span>
              <span className="shrink-0 text-right text-xs text-slate-600">{option.status || `${option.scenes.length} ${option.scenes.length === 1 ? 'scenario' : 'scenarios'}`}</span>
              {filters.some(row => sameCondition(row, filter)) && <Check className="h-3.5 w-3.5 shrink-0 text-blue-700" aria-label="Applied" />}
            </button>
          </li>)}
        </ul>}
      </div>
    </div>}
  </div>;
}

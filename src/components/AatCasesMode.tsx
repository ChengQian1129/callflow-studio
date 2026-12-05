import { useCallback, useContext, useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { Check, ChevronDown, Search, X } from 'lucide-react';
import clsx from 'clsx';
import type { AatCaseStudy, AatLocalTrace } from './publicCaseAdapterTypes';
import PublicCasePreview from './PublicCasePreview';
import { isPublicCase, type CaseMessageTarget, type PublicCase } from '../utils/publicCase';
import { isSourceCase, type SourceCase } from '../utils/sourceCase';
import SourceCaseOverview from './SourceCaseOverview';
import { useFocusTrap } from '../hooks/useFocusTrap';
import { AuthContext } from '../contexts/authContextBase';
import { readWalkthroughLink, type WalkthroughLink } from '../utils/walkthrough';
import { preloadWorkspaceMode } from '../utils/workspaceModules';



interface ReproducedCase {
  source_name?: string;
  display_name: string;
  source_object_id?: string;
  public_id?: string;
  source_member_sha256?: string;
  case_number?: number;
  status: 'flow_reproduced' | 'public_reviewed' | 'source_only';
  capture_id?: string;
  pcap_sha256?: string;
}

export interface CaseSelection {
  sourceObjectId: string;
  caseName: string;
  publicCase?: PublicCase;
  messageTarget?: CaseMessageTarget;
  walkthroughLink?: WalkthroughLink;
  sourceCase?: SourceCase;
  study?: AatCaseStudy;
  trace: AatLocalTrace | null;
  traceLoading: boolean;
  traceError: string | null;
  onClose: () => void;
  operationDetailRead?: boolean;
  scenePickerHost?: HTMLDivElement | null;
}

interface Props {
  renderCase?: (selection: CaseSelection) => ReactNode;
  defaultCase?: { id: string; name: string; content: ReactNode };
  activeSection?: string;
  sourceRead?: boolean;
  operationDetailRead?: boolean;
  sourceNameSearch?: boolean;
  /**
   * Explore's product model is one Case with an optional protected
   * operation-detail overlay.  This keeps the legacy source adapter available
   * for isolated migration tooling without allowing it to select a second
   * user-facing Case reader.
   */
  sharedCaseMode?: boolean;
}

function writeCaseRoute(caseId: string | null, sourceRead: boolean, history: 'push' | 'replace') {
  const url = new URL(window.location.href);
  const key = sourceRead ? 'ericssonCase' : 'case';
  if (caseId) url.searchParams.set(key, caseId);
  else url.searchParams.delete(key);
  url.searchParams.delete(sourceRead ? 'case' : 'ericssonCase');
  if (!sourceRead) url.searchParams.delete('caseSource');
  for (const param of ['recording', 'message', 'field', 'walkthrough', 'walkthroughStep', 'walkthroughRevision']) {
    url.searchParams.delete(param);
  }
  if (url.href !== window.location.href) {
    window.history[history === 'push' ? 'pushState' : 'replaceState'](window.history.state, '', url);
  }
}

function readMessageTarget(params: URLSearchParams): CaseMessageTarget | undefined {
  const captureId = params.get('recording');
  const stepId = params.get('message');
  const fieldId = params.get('field');
  return captureId !== null || stepId !== null ? { captureId: captureId ?? '', stepId: stepId ?? '',
    ...(fieldId && fieldId.length <= 1024 ? { fieldId } : {}) } : undefined;
}

function CasePickerRow({ name, status, number, selected, onClick }: {
  name: string;
  status?: string;
  number?: number;
  selected: boolean;
  onClick: () => void;
}) {
  return (
    <button type="button" data-case-picker-result aria-pressed={selected} onClick={onClick}
      className={clsx('flex min-h-11 w-full items-center gap-3 rounded-md px-3 py-2 text-left focus-visible:-outline-offset-2',
        selected ? 'bg-blue-50 text-blue-900 ring-1 ring-inset ring-blue-200' : 'text-slate-900 hover:bg-slate-100 focus-visible:bg-slate-100')}>
      <span className="min-w-0 flex-1">
        <span className="block break-words text-sm font-medium leading-5">{name}</span>
        {status && <span className="mt-0.5 block text-xs leading-4 text-slate-600">{status}</span>}
      </span>
      {number !== undefined && <span className="shrink-0 text-xs tabular-nums text-slate-600">#{number}</span>}
      <span className="w-4 shrink-0 text-blue-700" aria-hidden="true">{selected && <Check className="h-4 w-4" />}</span>
    </button>
  );
}

export default function AatCasesMode({ renderCase, defaultCase, activeSection, sourceRead = true, operationDetailRead = false, sourceNameSearch = false, sharedCaseMode = false }: Props = {}) {
  const auth = useContext(AuthContext);
  const token = auth?.token ?? null;
  const [linkedCaseId, setLinkedCaseId] = useState(() => {
    const params = new URLSearchParams(window.location.search);
    if (sharedCaseMode) return params.get('case');
    return params.get(sourceRead ? 'ericssonCase' : 'case') || params.get(sourceRead ? 'case' : 'ericssonCase');
  });
  const [messageTarget, setMessageTarget] = useState(() => sharedCaseMode && linkedCaseId
    ? readMessageTarget(new URLSearchParams(window.location.search)) : undefined);
  const [walkthroughLink, setWalkthroughLink] = useState(() => sharedCaseMode && linkedCaseId
    ? readWalkthroughLink(new URLSearchParams(window.location.search)) : undefined);
  const [cases, setCases] = useState<ReproducedCase[]>([]);
  const [loading, setLoading] = useState(true);
  const [listError, setListError] = useState<string | null>(null);
  const [catalogAttempt, setCatalogAttempt] = useState(0);
  const [routeError, setRouteError] = useState<string | null>(null);
  const [selected, setSelected] = useState<ReproducedCase | null>(null);
  const [scenePickerHost, setScenePickerHost] = useState<HTMLDivElement | null>(null);
  const [study, setStudy] = useState<AatCaseStudy>();
  const [publicCase, setPublicCase] = useState<PublicCase>();
  const [sourceCase, setSourceCase] = useState<SourceCase>();
  const [trace, setTrace] = useState<AatLocalTrace | null>(null);
  const [traceLoading, setTraceLoading] = useState(false);
  const [traceError, setTraceError] = useState<string | null>(null);
  const [pickerOpen, setPickerOpen] = useState(!defaultCase && !linkedCaseId);
  const [search, setSearch] = useState('');
  const [aliasResult, setAliasResult] = useState<{ query: string; ids: Set<string> }>();
  const searchText = search.trim();
  const searchAliases = (sharedCaseMode || sourceNameSearch) && searchText.length >= 3;
  const currentAliasResult = aliasResult?.query === searchText ? aliasResult : undefined;
  const pickerId = useId();
  const pickerTrigger = useRef<HTMLButtonElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const pickerResults = useRef<HTMLDivElement>(null);
  const closePicker = () => {
    setPickerOpen(false);
    pickerTrigger.current?.focus();
  };
  const pickerRef = useFocusTrap<HTMLElement>(pickerOpen, closePicker);

  function navigateCaseResults(event: KeyboardEvent<HTMLElement>) {
    if (event.defaultPrevented || event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    const results = Array.from(pickerResults.current?.querySelectorAll<HTMLButtonElement>('[data-case-picker-result]') ?? []);
    const fromSearch = event.target === searchInput.current;
    const currentIndex = results.findIndex(result => result === event.target);
    if (!results.length || (!fromSearch && currentIndex === -1)) return;

    const forward = event.key === 'ArrowDown';
    const next = fromSearch ? (forward ? results[0] : results[results.length - 1])
      : results[currentIndex + (forward ? 1 : -1)] ?? (forward ? undefined : searchInput.current);
    event.preventDefault();
    next?.focus({ preventScroll: true });
    next?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }

  const detailRequest = useRef(0);
  const [defaultSelected, setDefaultSelected] = useState(Boolean(defaultCase) && !linkedCaseId);
  const previousDefault = useRef(defaultCase?.id);
  const previousSection = useRef(activeSection);
  const hasDefaultCase = Boolean(defaultCase);
  const routeCaseId = useRef(linkedCaseId);
  routeCaseId.current = linkedCaseId;

  useEffect(() => {
    if (sharedCaseMode && linkedCaseId && (!activeSection || activeSection === 'preview')) {
      preloadWorkspaceMode('preview');
    }
  }, [sharedCaseMode, linkedCaseId, activeSection]);

  // The product route has one Case namespace.  Older deep links may still
  // contain the source-adapter key; drop it without resolving or confirming
  // the protected identifier.
  useEffect(() => {
    if (!sharedCaseMode) return;
    const url = new URL(window.location.href);
    if (!url.searchParams.has('ericssonCase') && !url.searchParams.has('caseSource')) return;
    url.searchParams.delete('ericssonCase');
    url.searchParams.delete('caseSource');
    window.history.replaceState(window.history.state, '', url);
  }, [sharedCaseMode]);

  useEffect(() => {
    setAliasResult(undefined);
    if (!searchAliases) return;
    const controller = new AbortController();
    const request = sharedCaseMode ? fetch('/api/cases/catalog?' + new URLSearchParams({ search: searchText }), {
      headers: token ? { Authorization: 'Bearer ' + token } : {},
      cache: 'no-store', signal: controller.signal,
    }) : fetch('/api/aat/case-aliases', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
      body: JSON.stringify({ search: searchText }), cache: 'no-store', signal: controller.signal,
    });
    void request.then(async response => response.ok ? response.json() : null).then(payload => {
      if (controller.signal.aborted) return;
      const matches = sharedCaseMode ? payload?.cases : payload?.aliases;
      const ids = Array.isArray(matches) ? matches.map((item: { id?: unknown }) => item.id).filter((id: unknown): id is string => typeof id === 'string') : [];
      setAliasResult({ query: searchText, ids: new Set(ids) });
    }).catch(() => { if (!controller.signal.aborted) setAliasResult({ query: searchText, ids: new Set() }); });
    return () => controller.abort();
  }, [searchAliases, searchText, sharedCaseMode, token]);

  useEffect(() => {
    const restore = () => {
      const params = new URLSearchParams(window.location.search);
      const id = sharedCaseMode
        ? params.get('case')
        : params.get(sourceRead ? 'ericssonCase' : 'case') || params.get(sourceRead ? 'case' : 'ericssonCase');
      setMessageTarget(sharedCaseMode && id ? readMessageTarget(params) : undefined);
      setWalkthroughLink(sharedCaseMode && id ? readWalkthroughLink(params) : undefined);
      if (id === routeCaseId.current) return;
      setLinkedCaseId(id);
      setRouteError(null);
      ++detailRequest.current;
      setSelected(null);
      setStudy(undefined);
      setPublicCase(undefined);
      setSourceCase(undefined);
      setTrace(null);
      setTraceError(null);
      setTraceLoading(Boolean(id));
      setDefaultSelected(!id && hasDefaultCase);
      setPickerOpen(!id && !hasDefaultCase);
    };
    window.addEventListener('popstate', restore);
    return () => window.removeEventListener('popstate', restore);
  }, [hasDefaultCase, sourceRead, sharedCaseMode]);

  useEffect(() => {
    if (!pickerOpen) return;
    const dismiss = () => setPickerOpen(false);
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !pickerRef.current?.contains(event.target)
          && !pickerTrigger.current?.contains(event.target)) dismiss();
    };
    document.addEventListener('pointerdown', outside);
    window.addEventListener('popstate', dismiss);
    return () => {
      document.removeEventListener('pointerdown', outside);
      window.removeEventListener('popstate', dismiss);
    };
  }, [pickerOpen, pickerRef]);

  useEffect(() => {
    if (activeSection !== previousSection.current && (selected || defaultSelected)) setPickerOpen(false);
    previousSection.current = activeSection;
  }, [activeSection, selected, defaultSelected]);

  useEffect(() => {
    if (previousDefault.current === defaultCase?.id) return;
    previousDefault.current = defaultCase?.id;
    ++detailRequest.current;
    setSelected(null);
    setStudy(undefined);
    setPublicCase(undefined);
    setSourceCase(undefined);
    setTrace(null);
    setDefaultSelected(true);
    setPickerOpen(false);
    setLinkedCaseId(null);
    setRouteError(null);
    setTraceError(null);
    setTraceLoading(false);
    writeCaseRoute(null, sharedCaseMode ? false : sourceRead, 'replace');
  }, [defaultCase?.id, sourceRead, sharedCaseMode]);

  const entryId = useCallback((entry: ReproducedCase | null) => {
    if (!entry) return undefined;
    return entry.public_id || (sharedCaseMode || !sourceRead ? undefined : entry.source_object_id);
  }, [sourceRead, sharedCaseMode]);
  const entryName = useCallback((entry: ReproducedCase | null) => {
    if (!entry) return '';
    return (sourceRead && !sharedCaseMode && !entry.public_id ? entry.source_name : entry.display_name)
      || entry.display_name || entry.source_name || `Case ${entry.case_number}`;
  }, [sourceRead, sharedCaseMode]);

  const openCase = useCallback(async (entry: ReproducedCase, history: 'push' | 'restore' = 'push') => {
    const requestId = ++detailRequest.current;
    const id = entryId(entry);
    if (!id) return;
    const sourceEntry = !sharedCaseMode && sourceRead && !entry.public_id;
    if (sharedCaseMode && entry.status !== 'source_only' && (!activeSection || activeSection === 'preview')) {
      preloadWorkspaceMode('preview');
    }
    if (history === 'push') {
      writeCaseRoute(id, sourceEntry, 'push');
      setMessageTarget(undefined);
      setWalkthroughLink(undefined);
    }
    setLinkedCaseId(id);
    setRouteError(null);
    setSelected(entry);
    setDefaultSelected(false);
    setPickerOpen(false);
    pickerTrigger.current?.focus();
    setStudy(undefined);
    setPublicCase(undefined);
    setSourceCase(undefined);
    setTrace(null);
    setTraceError(null);
    setTraceLoading(true);
    try {
      const path = sharedCaseMode
        ? `/api/cases/${encodeURIComponent(id)}?reading=directory`
        : sourceEntry ? `/api/aat/cases/${encodeURIComponent(id)}` : `/api/public/cases/${encodeURIComponent(id)}`;
      const response = await fetch(path, { headers: sourceEntry && token ? { Authorization: 'Bearer ' + token } : {}, cache: 'no-store' });
      const payload = await response.json();
      if (!response.ok || (sourceEntry && !payload.available)) throw new Error(sourceEntry ? payload.reason || 'Case data is unavailable' : 'Case data is unavailable');
      if (!sourceEntry) {
        if (entry.status === 'source_only') {
          if (!isSourceCase(payload) || payload.id !== id || payload.title !== entry.display_name) {
            throw new Error('Source descriptions do not match the selected case');
          }
          if (requestId === detailRequest.current) setSourceCase(payload);
          return;
        }
        if (!isPublicCase(payload) || payload.id !== id || payload.title !== entry.display_name) {
          throw new Error('Case data does not match the selected publication');
        }
        if (requestId === detailRequest.current) setPublicCase(payload);
        return;
      }
      const nextStudy = payload.study as AatCaseStudy;
      const nextTrace = payload.trace as AatLocalTrace;
      const identityMatches = nextStudy?.source_object_id === id && nextTrace?.source_object_id === id
          && nextStudy.source_name === entry.source_name && nextStudy.source_member_sha256 === entry.source_member_sha256
          && nextStudy.local_trace?.capture_id === entry.capture_id && nextTrace.capture_id === entry.capture_id
          && nextStudy.local_trace.pcap_sha256 === entry.pcap_sha256 && nextTrace.pcap_sha256 === entry.pcap_sha256;
      if (!identityMatches || nextStudy?.status !== 'flow_reproduced' || nextStudy.signaling_flow_reproduced !== true) {
        throw new Error('Case data does not match the selected recording');
      }
      if (requestId !== detailRequest.current) return;
      setStudy({ ...nextStudy, display_name: entryName(entry) });
      setTrace(nextTrace);
    } catch (error) {
      if (requestId === detailRequest.current) setTraceError(error instanceof Error ? error.message : 'Case data is unavailable');
    } finally {
      if (requestId === detailRequest.current) setTraceLoading(false);
    }
  }, [token, sourceRead, entryId, entryName, sharedCaseMode, activeSection]);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setListError(null);
    setCases([]);
    setSelected(null);
    setStudy(undefined);
    setPublicCase(undefined);
    setSourceCase(undefined);
    setTrace(null);
    const path = sharedCaseMode ? '/api/cases/catalog' : sourceRead ? '/api/aat/cases' : '/api/public/cases';
    void fetch(path, { headers: sourceRead && token ? { Authorization: 'Bearer ' + token } : {}, cache: 'no-store' }).then(async response => {
      const payload = await response.json();
      if (!response.ok || (sourceRead && !sharedCaseMode && !payload.available) || !Array.isArray(payload.cases)) throw new Error('Cases are unavailable');
      if (!active) return;
      const publicRows = sourceRead && !sharedCaseMode ? payload.public_cases || [] : payload.cases;
      const catalog: ReproducedCase[] = sharedCaseMode
        ? publicRows.map((item: { id: string; title: string; kind?: string }) => ({
          public_id: item.id, display_name: item.title, status: item.kind === 'source_case' ? 'source_only' as const : 'public_reviewed' as const,
        }))
        : [...(sourceRead ? payload.cases : []), ...publicRows.map((item: { id: string; title: string; kind?: string }) => ({
          public_id: item.id, display_name: item.title, status: item.kind === 'source_case' ? 'source_only' as const : 'public_reviewed' as const,
        }))];
      const entries = catalog
        .filter(entry => (entry.status === 'flow_reproduced' || entry.status === 'public_reviewed' || entry.status === 'source_only') && !!entryId(entry))
        .map(entry => ({ ...entry, display_name: entry.display_name || entry.source_name || `Case ${entry.case_number}` }));
      setCases(entries);
    }).catch(() => {
      if (active) setListError('Cases are unavailable. Check the backend connection.');
    }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; ++detailRequest.current; };
  }, [catalogAttempt, token, sourceRead, entryId, sharedCaseMode]);

  useEffect(() => {
    if (loading || listError || !linkedCaseId) return;
    const linked = cases.find(entry => entryId(entry) === linkedCaseId);
    if (linked) {
      if (entryId(selected) !== linkedCaseId) void openCase(linked, 'restore');
    } else {
      ++detailRequest.current;
      setSelected(null);
      setStudy(undefined);
      setPublicCase(undefined);
      setSourceCase(undefined);
      setTrace(null);
      setTraceLoading(false);
      setTraceError(null);
      setDefaultSelected(false);
      setRouteError(sourceRead && !sharedCaseMode ? 'The linked case is not in the verified reproduction catalog.' : 'The linked case is not available.');
      // The shared public reader must not retain a guessed source deep-link in
      // the address bar or browser history. Public selection uses only the
      // reviewed public Case ID; source aliases are resolved server-side and
      // are never promoted to a URL parameter.
      if (!sourceRead || sharedCaseMode) writeCaseRoute(null, false, 'replace');
      setPickerOpen(true);
    }
  }, [linkedCaseId, loading, listError, cases, selected, entryId, openCase, sourceRead, sharedCaseMode]);

  const closeCase = () => {
    ++detailRequest.current;
    setSelected(null);
    setStudy(undefined);
    setPublicCase(undefined);
    setSourceCase(undefined);
    setTrace(null);
    setTraceError(null);
    setTraceLoading(false);
    setPickerOpen(true);
    setDefaultSelected(false);
    setLinkedCaseId(null);
    setRouteError(null);
    writeCaseRoute(null, sharedCaseMode ? false : sourceRead, 'push');
  };

  const query = searchText.toLowerCase();
  const visibleCases = cases.filter(entry => !query
    || currentAliasResult?.ids.has(entryId(entry) || '')
    || (sourceRead && !sharedCaseMode && `${entry.source_name || ''} ${entry.display_name || ''}`.toLowerCase().includes(query))
    || (entry.case_number !== undefined && `#${entry.case_number}`.includes(query))
    || entryName(entry).toLowerCase().includes(query));
  const visibleDefault = defaultCase && defaultCase.name.toLowerCase().includes(query) ? defaultCase : undefined;
  const resultCount = visibleCases.length + Number(Boolean(visibleDefault));
  const caseCount = cases.length + Number(Boolean(defaultCase));
  const caseCountLabel = caseCount === 1 ? 'case' : 'cases';
  const waitingForMatches = searchAliases && !currentAliasResult && resultCount === 0;
  const currentCaseName = selected ? entryName(selected) : defaultSelected ? defaultCase?.name : undefined;
  const caseContext = currentCaseName || (linkedCaseId && loading ? 'Loading case…' : pickerOpen ? '' : 'Select a case');
  const showScenePicker = !!publicCase?.recordedScenarios?.scenes?.length && (!activeSection || activeSection === 'preview');

  return (
    <div className="cases-workspace relative flex h-full w-full flex-1 min-h-0 min-w-0 flex-col">
      <div className="shrink-0 border-b border-gray-200 bg-white">
        <div className={clsx('flex min-h-10 min-w-0 items-center gap-x-3 px-3 py-1', showScenePicker && 'mx-auto w-full max-w-[120rem] flex-wrap')}>
          <div className={showScenePicker ? 'flex min-w-0 max-w-full items-center gap-3' : 'contents'}>
            <button ref={pickerTrigger} type="button" aria-expanded={pickerOpen} aria-controls={pickerId} aria-haspopup="dialog"
              onClick={() => setPickerOpen(open => !open)} className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md border border-slate-300 bg-white px-2.5 text-xs font-medium text-slate-800 hover:bg-slate-100">
              Cases <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
            {caseContext && <>
              <span className="h-4 w-px shrink-0 bg-gray-200" aria-hidden="true" />
              <span className="min-w-0 flex-1 whitespace-normal break-words text-sm font-medium leading-snug text-slate-900" title={currentCaseName}>
                {caseContext}{selected?.case_number !== undefined && <> <span className="font-normal text-slate-600">#{selected.case_number}</span></>}
              </span>
            </>}
          </div>
          {showScenePicker && <div ref={setScenePickerHost} className="min-w-0 max-w-full sm:border-l sm:border-slate-200 sm:pl-3" />}
        </div>
      </div>
      <div className="relative flex min-h-0 min-w-0 flex-1">
      {pickerOpen && <div className="absolute inset-0 z-40 bg-slate-900/10" onPointerDown={() => setPickerOpen(false)} aria-hidden="true" />}
      <aside ref={pickerRef} id={pickerId} hidden={!pickerOpen} role="dialog" aria-modal={pickerOpen || undefined} onKeyDown={navigateCaseResults}
        className={clsx('cases-picker absolute inset-y-0 left-0 z-40 w-full max-w-full flex-col border-r border-slate-200 bg-white shadow-lg sm:w-96', pickerOpen ? 'flex' : 'hidden')} aria-label="Cases" tabIndex={-1}>
        <div className="relative shrink-0 border-b border-slate-200 px-4 pb-3 pt-4">
          <label htmlFor={`${pickerId}-search`} className="mb-2 block pr-10 text-sm font-semibold text-slate-900">Search cases</label>
          <div className="flex h-10 min-w-0 items-center gap-2 rounded-md border border-slate-300 bg-slate-50 pl-3 pr-1 has-[>input:focus-visible]:outline has-[>input:focus-visible]:outline-2 has-[>input:focus-visible]:outline-offset-2 has-[>input:focus-visible]:outline-blue-600">
            <Search className="pointer-events-none h-4 w-4 shrink-0 text-slate-500" aria-hidden="true" />
            <input ref={searchInput} id={`${pickerId}-search`} aria-label="Search cases" type="search" value={search} onChange={event => setSearch(event.target.value)} placeholder="Case title or number"
              className="h-full min-w-0 flex-1 appearance-none border-0 bg-transparent p-0 text-sm text-slate-900 placeholder:text-slate-600 focus-visible:![outline-style:none] [&::-webkit-search-cancel-button]:hidden" />
            {search && <button type="button" aria-label="Clear search" title="Clear search" onClick={() => { setSearch(''); searchInput.current?.focus(); }}
              className="grid h-8 w-8 shrink-0 place-items-center rounded text-slate-600 hover:bg-slate-200 focus-visible:-outline-offset-2"><X className="h-4 w-4" aria-hidden="true" /></button>}
          </div>
          <button type="button" onClick={closePicker} aria-label="Close case list" title="Close case list"
            className="absolute right-3 top-2 grid h-8 w-8 place-items-center rounded-md text-slate-600 hover:bg-slate-100"><X className="h-4 w-4" aria-hidden="true" /></button>
        </div>
        {!loading && !listError && caseCount > 0 && <p role="status" className="shrink-0 px-4 pb-1 pt-3 text-xs font-medium tabular-nums text-slate-600">
          {waitingForMatches ? 'Searching cases…' : query ? `${resultCount} of ${caseCount} ${caseCountLabel}` : `${caseCount} ${caseCountLabel}`}
        </p>}
        <div ref={pickerResults} className="min-h-0 flex-1 space-y-1 overflow-y-auto scroll-py-1 px-2 pb-3 pt-1" aria-busy={loading}>
          {visibleDefault && <CasePickerRow name={visibleDefault.name} status="Recorded flow" selected={defaultSelected && !selected}
            onClick={() => { closeCase(); setDefaultSelected(true); closePicker(); }} />}
          {loading && <p role="status" className="px-2 py-3 text-sm text-slate-600">Loading cases…</p>}
          {listError && <div role="alert" className="px-2 py-3 text-sm text-red-700"><p>{listError}</p>
            <button type="button" onClick={() => setCatalogAttempt(attempt => attempt + 1)} className="mt-2 rounded px-2 py-1 text-xs font-medium text-blue-700 hover:bg-blue-50 focus-visible:outline-blue-500">Retry catalog</button></div>}
          {routeError && <p role="alert" className="p-2 text-xs text-red-700">{routeError}</p>}
          {!loading && !listError && !caseCount && <p className="px-2 py-3 text-sm text-slate-600">No cases available.</p>}
          {visibleCases.map(entry => (
            <CasePickerRow key={entryId(entry)} name={entryName(entry)} number={entry.case_number} selected={entryId(selected) === entryId(entry)}
              status={entry.status === 'source_only' ? 'Source notes · recorded flow pending' : entry.status === 'flow_reproduced' ? 'Reproduced' : undefined}
              onClick={() => void openCase(entry)} />
          ))}
          {!loading && !listError && !waitingForMatches && caseCount > 0 && query && resultCount === 0 && <p className="px-2 py-3 text-sm text-slate-600">No cases match this search.</p>}
        </div>
        {resultCount > 0 && <div className="hidden shrink-0 items-center gap-4 border-t border-slate-200 bg-slate-50 px-4 py-2 text-xs text-slate-600 sm:flex">
          <span className="inline-flex items-center gap-1.5"><kbd className="rounded border border-slate-300 bg-white px-1 font-sans">↑ ↓</kbd> Navigate</span>
          <span className="inline-flex items-center gap-1.5"><kbd className="rounded border border-slate-300 bg-white px-1 font-sans">Enter</kbd> Open case</span>
        </div>}
      </aside>
      <section className="cases-preview flex-1 min-w-0 flex flex-col" aria-label="Case details">
          {selected ? renderCase ? renderCase({ sourceObjectId: entryId(selected)!, caseName: entryName(selected), publicCase, messageTarget, walkthroughLink, sourceCase, study, trace, traceLoading, traceError, onClose: closeCase, operationDetailRead, scenePickerHost: showScenePicker ? scenePickerHost : null }) : sourceCase ? <SourceCaseOverview key={sourceCase.id} item={sourceCase} /> : publicCase ? <PublicCasePreview key={JSON.stringify([publicCase.id, messageTarget, walkthroughLink])} item={publicCase} messageTarget={messageTarget} walkthroughLink={walkthroughLink} operationDetailRead={operationDetailRead} scenePickerHost={showScenePicker ? scenePickerHost : null} /> : <p role="status" className="p-4 text-xs">Case unavailable.</p>
          : defaultSelected && defaultCase ? defaultCase.content : linkedCaseId && listError
            ? <div role="alert" className="flex flex-1 flex-col items-center justify-center gap-2 p-4 text-xs text-gray-600">
              <p>{listError}</p><button type="button" onClick={() => setCatalogAttempt(attempt => attempt + 1)}
                className="rounded border border-blue-200 px-3 py-1.5 font-medium text-blue-700 hover:bg-blue-50 focus-visible:outline-blue-500">Retry catalog</button>
            </div>
            : <div role={loading ? 'status' : undefined} className="flex flex-1 items-center justify-center text-sm text-gray-500">{loading && linkedCaseId ? 'Loading linked case…' : 'Select a case'}</div>}
      </section>
      </div>
    </div>
  );
}

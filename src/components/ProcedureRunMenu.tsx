import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, Eye, Loader2, Network, Search } from 'lucide-react';
import { SearchField } from 'glisse';
import StudioActionButton from './StudioActionButton';
import { desktopEnvironment } from '../utils/desktopEnvironment';
import { useTransitionPresence } from '../hooks/useTransitionPresence';
import { labJson, loadLabRun, type LabRun, type LabRunSummary } from '../utils/labProcedure';
import { filterOpen5gsSourceCases, type Open5gsCaseEvidenceFilter, type Open5gsSourceCase, type Open5gsSourceCaseCatalog } from '../utils/open5gsCatalog';

type Evidence = 'packets' | 'radio' | 'mac' | 'f1' | 'lte-rrc';

function formatCapturedAt(value: unknown): string {
  if (typeof value !== 'string' && typeof value !== 'number') return 'Evidence record';
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toLocaleString() : 'Evidence record';
}

export default function ProcedureRunMenu({ onLoad, onOpenCatalog, sourceRead = false }: { onLoad: (run: LabRun) => void; onOpenCatalog?: () => void; sourceRead?: boolean }) {
  const [open, setOpen] = useState(false);
  const [activeTab, setActiveTab] = useState<'saved' | 'open5gs'>('saved');
  const [detailMode, setDetailMode] = useState<'focused' | 'expanded'>('focused');
  const [query, setQuery] = useState('');
  const [runs, setRuns] = useState<LabRunSummary[]>([]);
  const [open5gsCatalog, setOpen5gsCatalog] = useState<Open5gsSourceCaseCatalog | null>(null);
  const [open5gsSuite, setOpen5gsSuite] = useState('all');
  const [open5gsEvidence, setOpen5gsEvidence] = useState<Open5gsCaseEvidenceFilter>('all');
  const [expandedSourceCases, setExpandedSourceCases] = useState<Set<string>>(() => new Set());
  const [busy, setBusy] = useState(false);
  const [loadingCatalog, setLoadingCatalog] = useState(false);
  const [loadingOpen5gs, setLoadingOpen5gs] = useState(false);
  const [open5gsLoadAttempted, setOpen5gsLoadAttempted] = useState(false);
  const [open5gsError, setOpen5gsError] = useState('');
  const [error, setError] = useState('');
  const root = useRef<HTMLDivElement>(null);
  const windowsStudio = Boolean(desktopEnvironment()?.openFileMenu);
  const popup = useTransitionPresence(open && windowsStudio);

  useEffect(() => {
    if (!open) return;
    setError('');
    setLoadingCatalog(true);
    void labJson<LabRunSummary[]>('/api/lab/runs')
      .then(setRuns)
      .catch(e => setError(String(e)))
      .finally(() => setLoadingCatalog(false));

    const dismiss = (e: MouseEvent) => { if (!root.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener('mousedown', dismiss);
    return () => document.removeEventListener('mousedown', dismiss);
  }, [open]);

  useEffect(() => {
    if (!open || activeTab !== 'open5gs' || open5gsCatalog || open5gsLoadAttempted) return;
    setOpen5gsLoadAttempted(true);
    setLoadingOpen5gs(true);
    setOpen5gsError('');
    void labJson<Open5gsSourceCaseCatalog>('/api/lab/open5gs/source-cases')
      .then(setOpen5gsCatalog)
      .catch(e => setOpen5gsError(String(e)))
      .finally(() => setLoadingOpen5gs(false));
  }, [open, activeTab, open5gsCatalog, open5gsLoadAttempted]);

  const filteredRuns = useMemo(() => {
    const normalized = query.trim().toLocaleLowerCase();
    if (!normalized) return runs;
    return runs.filter(run => [run.title, run.runtime_title, run.runtime_label, run.procedure_id, run.id]
      .filter(Boolean).join(' ').toLocaleLowerCase().includes(normalized));
  }, [query, runs]);

  const sourceCases = open5gsCatalog?.entries || [];
  const filteredSourceCases = useMemo(
    () => filterOpen5gsSourceCases(sourceCases, query, open5gsSuite, open5gsEvidence),
    [sourceCases, query, open5gsSuite, open5gsEvidence],
  );
  const sourceSuites = useMemo(
    () => [...new Set(sourceCases.map(entry => entry.suite))].sort(),
    [sourceCases],
  );

  async function viewRun(id: string, evidence: Evidence = 'packets') {
    setBusy(true); setError('');
    try {
      const run = runs.find(item => item.id === id);
      onLoad(await loadLabRun(id, run?.include_sbi ?? true, detailMode, evidence));
      setOpen(false);
    } catch (e) { setError(String(e)); }
    finally { setBusy(false); }
  }

  async function viewOpen5gsCase(entry: Open5gsSourceCase) {
    if (!entry.capture_id || entry.verification_status !== 'verified_native_case_view') return;
    setBusy(true); setOpen5gsError('');
    try {
      onLoad(await loadLabRun(entry.capture_id, true, detailMode, 'packets'));
      setOpen(false);
    } catch (e) { setOpen5gsError(String(e)); }
    finally { setBusy(false); }
  }

  function toggleSourceOutline(id: string) {
    setExpandedSourceCases(current => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  const runtimeRuns = runs.filter(run => run.runtime_status);
  const nativeTestRuns = runs.filter(run => !run.runtime_status && run.coverage_status === 'native_test_only');
  const verifiedCount = runs.length - runtimeRuns.length - nativeTestRuns.length;
  return <div className="relative" ref={root} onKeyDown={event => {
    if (!open || event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    setOpen(false);
    root.current?.querySelector<HTMLButtonElement>('[aria-haspopup="dialog"]')?.focus();
  }}>
    <StudioActionButton type="button" onClick={() => setOpen(v => !v)} aria-expanded={open} aria-haspopup="dialog"
      className="flex items-center gap-2 rounded-md border border-blue-200 bg-blue-50 px-3 py-2 text-xs font-medium text-blue-700 hover:bg-blue-100">
      {busy ? <Loader2 size={14} className="animate-spin" /> : <Eye size={14} />}
      {busy ? 'Loading flows' : 'Browse saved flows'} <ChevronDown size={12} />
    </StudioActionButton>
    {(windowsStudio ? popup.present : open) && <div ref={windowsStudio ? popup.ref : undefined}
      role="dialog" aria-label="End-to-end flows" aria-hidden={!open || undefined} data-state={popup.state}
      className={`absolute right-0 top-full z-[60] mt-3 flex max-h-[min(78vh,720px)] w-[min(42rem,calc(100vw-2rem))] flex-col rounded-lg border border-slate-200 bg-white shadow-xl${windowsStudio ? ' studio-saved-flow-panel' : ''}`}>
      <div className="border-b border-slate-100 px-4 py-3">
        <div className="flex items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold text-slate-800">{activeTab === 'saved' ? 'Saved end-to-end flows' : `Open5GS ${open5gsCatalog?.open5gs_version || 'source cases'}`}</h2>
            <p className="mt-1 text-xs leading-5 text-slate-500">{activeTab === 'saved'
              ? `${verifiedCount} verified · ${runtimeRuns.length} RAN runs · ${nativeTestRuns.length} core-network tests`
              : open5gsCatalog
                ? `${open5gsCatalog.source_inventory.registered_case_count} source cases · ${open5gsCatalog.source_inventory.verified_native_case_view_count} native flows · ${open5gsCatalog.source_inventory.default_build_inactive_case_count} excluded from the default build`
                : 'Browse upstream ABTS registrations, default-build flows, and source-disabled branches'}</p>
          </div>
          <button type="button" onClick={() => { setOpen(false); onOpenCatalog?.(); }}
            className="shrink-0 rounded-md px-2 py-1.5 text-xs font-medium text-blue-700 hover:bg-blue-50">
            Standard flows and variants
          </button>
        </div>
        <div role="tablist" aria-label="Flow source" className="mt-3 flex border-b border-slate-200">
          <button type="button" id="saved-flow-tab" role="tab" aria-controls="saved-flow-panel" aria-selected={activeTab === 'saved'} onClick={() => setActiveTab('saved')}
            className={`border-b-2 px-3 py-2 text-xs font-medium ${activeTab === 'saved' ? 'border-blue-600 text-blue-700' : 'border-transparent text-slate-500 hover:text-slate-700'}`}>
            Saved flows
          </button>
          <button type="button" id="open5gs-case-tab" role="tab" aria-controls="open5gs-case-panel" aria-selected={activeTab === 'open5gs'} onClick={() => setActiveTab('open5gs')}
            className={`flex items-center gap-1.5 border-b-2 px-3 py-2 text-xs font-medium ${activeTab === 'open5gs' ? 'border-blue-600 text-blue-700' : 'border-transparent text-slate-500 hover:text-slate-700'}`}>
            <Network size={13} aria-hidden="true" /> Open5GS cases
          </button>
          {sourceRead && <a href="/?caseSource=ericsson" className="flex items-center gap-1.5 border-b-2 border-transparent px-3 py-2 text-xs font-medium text-blue-700 hover:border-blue-300">
            Ericsson cases
          </a>}
        </div>
        {windowsStudio ? <div data-theme="light" className="studio-saved-flow-search mt-3 flex items-center gap-3">
          <SearchField className="min-w-0 flex-1"
            aria-label={activeTab === 'saved' ? 'Search saved flows' : 'Search Open5GS cases'} value={query} onValueChange={setQuery}
            placeholder={activeTab === 'saved' ? 'Flow name or ID' : 'Suite, test function, or protocol'} />
          <span className="text-[11px] tabular-nums text-slate-500">{activeTab === 'saved' ? filteredRuns.length : filteredSourceCases.length}</span>
        </div> : <label className="mt-3 flex items-center gap-2 rounded-md border border-slate-200 px-3 py-2 text-slate-500 focus-within:border-blue-400">
          <Search size={14} aria-hidden="true" />
          <input type="search" aria-label={activeTab === 'saved' ? 'Search saved flows' : 'Search Open5GS cases'} value={query} onChange={e => setQuery(e.target.value)} placeholder={activeTab === 'saved' ? 'Flow name or ID' : 'Suite, test function, or protocol'}
            className="min-w-0 flex-1 bg-transparent text-sm text-slate-800 outline-none placeholder:text-slate-400" />
          <span className="text-[11px] tabular-nums text-slate-400">{activeTab === 'saved' ? filteredRuns.length : filteredSourceCases.length}</span>
        </label>}
        {activeTab === 'open5gs' && <div className="mt-2 flex flex-wrap items-center gap-2">
          <label className="flex items-center gap-2 text-[11px] text-slate-500">
            Suite
            <select aria-label="Filter Open5GS test suites" value={open5gsSuite} onChange={e => setOpen5gsSuite(e.target.value)}
              className="max-w-44 rounded border border-slate-200 bg-white px-2 py-1.5 text-xs text-slate-700">
              <option value="all">All suites</option>
              {sourceSuites.map(suite => <option key={suite} value={suite}>{suite}</option>)}
            </select>
          </label>
          <label className="flex items-center gap-2 text-[11px] text-slate-500">
            Evidence
            <select aria-label="Filter Open5GS evidence status" value={open5gsEvidence} onChange={e => setOpen5gsEvidence(e.target.value as Open5gsCaseEvidenceFilter)}
              className="rounded border border-slate-200 bg-white px-2 py-1.5 text-xs text-slate-700">
              <option value="all">All statuses</option>
              <option value="native">Default build · native flow</option>
              <option value="source-only">Source-disabled · outline only</option>
            </select>
          </label>
        </div>}
      </div>

      <div role="tabpanel" tabIndex={0} id={activeTab === 'saved' ? 'saved-flow-panel' : 'open5gs-case-panel'}
        aria-labelledby={activeTab === 'saved' ? 'saved-flow-tab' : 'open5gs-case-tab'}
        className="min-h-0 flex-1 overflow-y-auto px-4 py-2">
        {activeTab === 'saved' ? loadingCatalog && runs.length === 0 ? <div className="py-10 text-center text-sm text-slate-500">Loading flow records…</div>
          : filteredRuns.length === 0 ? <div className="py-10 text-center text-sm text-slate-500">{query ? 'No matching flows' : 'No captured runs available'}</div>
            : <div className="divide-y divide-slate-100">
              {filteredRuns.map(run => {
                const evidence: Evidence = run.lte_rrc_only ? 'lte-rrc' : run.f1_only ? 'f1' : 'packets';
                const label = run.runtime_status
                  ? run.runtime_label || 'Observed run · sustained operation unverified'
                  : run.coverage_status === 'native_test_only' ? run.evidence_grade || 'Core-network native test' : 'Verified flow';
                return <div key={run.id} className="py-2">
                  <div className="flex items-start gap-3">
                    <button type="button" onClick={() => void viewRun(run.id, evidence)} disabled={busy}
                      className="min-w-0 flex-1 rounded-md px-2 py-2 text-left hover:bg-slate-50 disabled:opacity-50">
                      <span className="flex min-w-0 items-center gap-2">
                        <span className="min-w-0 flex-1 truncate text-sm font-medium text-slate-800">{run.runtime_title || run.title}</span>
                        <span className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] ${run.runtime_status || run.coverage_status === 'native_test_only' ? 'bg-amber-50 text-amber-700' : 'bg-emerald-50 text-emerald-700'}`}>{label}</span>
                      </span>
                      <span className="mt-1 flex flex-wrap items-center gap-x-2 text-[11px] text-slate-500">
                        <span>{run.step_count} signaling steps</span><span aria-hidden="true">·</span><span>{formatCapturedAt(run.captured_at)}</span>
                      </span>
                      {run.coverage_status && <span className={`mt-1 block text-[11px] leading-4 ${run.coverage_status === 'certified_packet' ? 'text-slate-500' : 'text-amber-700'}`}>{run.evidence_boundary || 'Limited evidence; see flow details for scope.'}</span>}
                      {!!run.protocol_scope?.length && <span className="mt-1 block text-[10px] text-slate-400">Protocol evidence: {run.protocol_scope.join(' · ')}</span>}
                    </button>
                    {busy && <span className="mt-3 shrink-0 text-[11px] text-slate-400">Loading</span>}
                  </div>
                  {(run.f1_message_count || run.mac_message_count || run.radio_message_count) ? <div className="flex flex-wrap gap-1 px-2 pb-1">
                    {!!run.f1_message_count && <button type="button" onClick={() => void viewRun(run.id, 'f1')} disabled={busy} className="rounded px-2 py-1 text-[11px] text-blue-700 hover:bg-blue-50 disabled:opacity-50">F1 · {run.f1_message_count}</button>}
                    {!!run.mac_message_count && <button type="button" onClick={() => void viewRun(run.id, 'mac')} disabled={busy} className="rounded px-2 py-1 text-[11px] text-blue-700 hover:bg-blue-50 disabled:opacity-50">MAC/RRC · {run.mac_message_count}</button>}
                    {!!run.radio_message_count && <button type="button" onClick={() => void viewRun(run.id, 'radio')} disabled={busy} className="rounded px-2 py-1 text-[11px] text-blue-700 hover:bg-blue-50 disabled:opacity-50">RRC logs · {run.radio_message_count}</button>}
                  </div> : null}
                </div>;
              })}
            </div>
          : loadingOpen5gs && !open5gsCatalog ? <div className="py-10 text-center text-sm text-slate-500">Loading Open5GS source catalog…</div>
            : open5gsError && !open5gsCatalog ? <div className="py-8 text-center">
              <p role="alert" className="text-xs leading-5 text-red-600">{open5gsError}</p>
              <button type="button" onClick={() => { setOpen5gsLoadAttempted(false); setOpen5gsError(''); }} className="mt-2 rounded px-2 py-1.5 text-xs font-medium text-blue-700 hover:bg-blue-50">Retry</button>
            </div>
            : filteredSourceCases.length === 0 ? <div className="py-10 text-center text-sm text-slate-500">{query || open5gsSuite !== 'all' || open5gsEvidence !== 'all' ? 'No matching Open5GS cases' : 'No cases in this catalog'}</div>
              : <div className="divide-y divide-slate-100">
                {filteredSourceCases.map(entry => {
                  const hasNativeView = entry.verification_status === 'verified_native_case_view' && !!entry.capture_id;
                  const expanded = expandedSourceCases.has(entry.id);
                  const status = hasNativeView
                    ? 'Core-network native test'
                    : entry.verification_status === 'source_level_only'
                      ? 'Excluded from default build · source outline'
                      : entry.verification_status === 'native_artifacts_not_passed'
                        ? 'Native evidence failed'
                        : 'No native flow';
                  return <div key={entry.id} className="py-2">
                    <div className="flex min-w-0 items-start gap-2">
                      {hasNativeView ? <button type="button" onClick={() => void viewOpen5gsCase(entry)} disabled={busy}
                        className="min-w-0 flex-1 rounded px-2 py-2 text-left hover:bg-slate-50 disabled:opacity-50">
                        <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                          <span className="min-w-0 flex-1 text-sm font-medium text-slate-800">{entry.suite} / {entry.group}</span>
                          <span className="shrink-0 rounded bg-amber-50 px-1.5 py-0.5 text-[10px] text-amber-800">{status}</span>
                        </span>
                        <span className="mt-1 block break-all font-mono text-[11px] text-slate-700">{entry.source_function} · case {entry.native_case_index}</span>
                        <span className="mt-1 flex flex-wrap gap-x-2 text-[11px] text-slate-500">
                          <span>{entry.step_count} signaling steps</span><span>{entry.source_file}:{entry.source_registration_line ?? entry.source_definition_line ?? '—'}</span>
                        </span>
                        <span className="mt-1 block text-[10px] text-slate-400">{entry.protocols.join(' · ')}</span>
                      </button> : <div className="min-w-0 flex-1 rounded px-2 py-2">
                        <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                          <span className="min-w-0 flex-1 text-sm font-medium text-slate-800">{entry.suite} / {entry.group}</span>
                          <span className="shrink-0 rounded bg-slate-100 px-1.5 py-0.5 text-[10px] text-slate-600">{status}</span>
                        </span>
                        <span className="mt-1 block break-all font-mono text-[11px] text-slate-700">{entry.source_function}</span>
                        <span className="mt-1 block text-[11px] text-slate-500">{entry.source_file}:{entry.source_registration_line ?? entry.source_definition_line ?? '—'}</span>
                        {!!entry.protocols.length && <span className="mt-1 block text-[10px] text-slate-400">{entry.protocols.join(' · ')}</span>}
                      </div>}
                      {!hasNativeView && !!entry.flow_outline?.length && <button type="button" aria-expanded={expanded}
                        aria-label={`${expanded ? 'Collapse' : 'Expand'} source outline for ${entry.source_function}`}
                        onClick={() => toggleSourceOutline(entry.id)} className="mt-2 shrink-0 rounded p-1.5 text-slate-500 hover:bg-slate-100 hover:text-slate-800">
                        <ChevronDown size={15} className={expanded ? 'rotate-180 transition-transform' : 'transition-transform'} />
                      </button>}
                    </div>
                    {!hasNativeView && expanded && <div className="ml-2 mt-1 border-l-2 border-slate-200 py-1 pl-3">
                      {entry.reason && <p className="text-[11px] leading-5 text-slate-600">{entry.reason}</p>}
                      <ol className="mt-1 list-inside list-decimal space-y-1 text-[11px] leading-5 text-slate-600">
                        {entry.flow_outline?.map((step, index) => <li key={`${entry.id}-${index}`}>{step}</li>)}
                      </ol>
                    </div>}
                  </div>;
                })}
              </div>}
        {activeTab === 'saved' && error && <p role="alert" className="mt-2 text-xs leading-5 text-red-600">{error}</p>}
        {activeTab === 'open5gs' && open5gsError && open5gsCatalog && <p role="alert" className="mt-2 text-xs leading-5 text-red-600">{open5gsError}</p>}
      </div>

      <div className="border-t border-slate-200 px-4 py-3 text-[11px] leading-5 text-slate-500">
        {activeTab === 'saved'
          ? 'Saved records retain their protocol and evidence scope.'
          : 'Source-disabled entries show upstream flow outlines only; they are not runnable in the default build and have no native capture.'}
        <label className="mt-2 flex items-start gap-2 text-xs leading-5 text-slate-600">
          <input type="checkbox" checked={detailMode === 'expanded'} onChange={e => setDetailMode(e.target.checked ? 'expanded' : 'focused')} disabled={busy} />
          Show linked forwarding hops
        </label>
      </div>
    </div>}
  </div>;
}

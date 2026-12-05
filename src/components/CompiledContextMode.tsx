import { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Braces,
  Check,
  ChevronRight,
  Database,
  GitBranch,
  History,
  ListTree,
  Plus,
  RefreshCw,
  Route,
  Search,
  ShieldAlert,
} from 'lucide-react';
import clsx from 'clsx';
import type { IENode, TestStep } from '../types/ie';
import type {
  CompiledContext,
  CompiledOccurrence,
  ProductContext,
  ProductContextCatalogEntry,
  ProductL0IE,
  ProductOccurrence,
  ReadinessState,
} from '../types/compiledContext';
import { getProductContext, listProductContexts } from '../utils/compiledContextApi';


interface Props {
  onInsertToCase?: (steps: TestStep[], title: string) => void;
  onOpenLegacy: () => void;
}

const readinessTone: Record<ReadinessState, string> = {
  unavailable: 'border-zinc-200 bg-zinc-100 text-zinc-500',
  candidate: 'border-amber-200 bg-amber-50 text-amber-800',
  source_bound: 'border-sky-200 bg-sky-50 text-sky-800',
  reviewed: 'border-emerald-200 bg-emerald-50 text-emerald-800',
  runtime_verified: 'border-teal-200 bg-teal-50 text-teal-800',
  stale: 'border-orange-200 bg-orange-50 text-orange-800',
  contradicted: 'border-rose-200 bg-rose-50 text-rose-800',
};

const displayState = (state: string) => state.replace(/_/g, ' ');
const shortId = (value: string) => value.includes(':') ? value.split(':')[1].slice(0, 10) : value.slice(0, 18);

const legacyIEToNode = (ie: CompiledOccurrence['ies'][number]): IENode => ({
  id: ie.ie_id,
  label: ie.definition.name,
  mandatory: ie.definition.presence === 'mandatory',
  description: `Applicability: ${displayState(ie.applicability_state)}`,
  type: 'leaf',
  valueType: 'text',
  value: '',
});

// Kept for saved v1 context regression fixtures and case migrations.
export const compiledContextToTestSteps = (compiled: CompiledContext, generationId = ''): TestStep[] =>
  [...compiled.occurrences]
    .sort((a, b) => a.ordinal - b.ordinal)
    .map((occurrence, index) => {
      const ies = occurrence.ies.map(legacyIEToNode);
      return {
        id: occurrence.occurrence_id,
        type: 'message' as const,
        stepNumber: index + 1,
        protocol: occurrence.message.protocol,
        messageName: occurrence.message.message,
        messageId: occurrence.message.message_id,
        direction: /^(UE|gNB|eNB)/i.test(occurrence.message.from) ? 'uplink' : 'downlink',
        source: occurrence.message.from,
        target: occurrence.message.to,
        mandatoryIEs: ies.filter(ie => ie.mandatory),
        optionalIEs: ies.filter(ie => !ie.mandatory),
        isEnabled: true,
        summary: `Compiled occurrence ${occurrence.source_step_id}`,
        ieLoadState: 'ready' as const,
        compiled_context_id: compiled.compiled_context_id,
        compiled_context_generation_id: generationId || undefined,
        compiled_occurrence_id: occurrence.occurrence_id,
        compiled_source_step_id: occurrence.source_step_id,
        compiled_truth_profile: compiled.truth_profile,
        compiled_context_authority: compiled.authority,
      };
    });

const productIEToNode = (ie: ProductL0IE): IENode => ({
  id: ie.ie_ref,
  label: ie.name,
  mandatory: ie.presence === 'mandatory',
  description: [
    `Dallas presence: ${ie.presence}`,
    ie.constraints.enum_candidates.length
      ? `Values: ${ie.constraints.enum_candidates.map(value => value.symbolic_value).join(', ')}`
      : undefined,
    ie.constraints.encoded_component_bit_widths.length
      ? `Bit widths: ${ie.constraints.encoded_component_bit_widths.join(', ')}`
      : undefined,
  ].filter(Boolean).join('\n'),
  type: 'leaf',
  valueType: 'text',
  value: '',
});

export const productContextToTestSteps = (compiled: ProductContext, generationId = ''): TestStep[] =>
  [...compiled.occurrences]
    .sort((a, b) => a.ordinal - b.ordinal)
    .map((occurrence, index) => {
      const ies = occurrence.l0_message_shape.ies.map(productIEToNode);
      return {
        id: occurrence.occurrence_id,
        type: 'message' as const,
        stepNumber: index + 1,
        protocol: occurrence.message.protocol,
        messageName: occurrence.message.name,
        messageId: occurrence.message.truth_ref || occurrence.l0_message_shape.message_candidate_ref,
        direction: /^(UE|gNB|eNB)/i.test(occurrence.message.from) ? 'uplink' : 'downlink',
        source: occurrence.message.from,
        target: occurrence.message.to,
        mandatoryIEs: ies.filter(ie => ie.mandatory),
        optionalIEs: ies.filter(ie => !ie.mandatory),
        isEnabled: true,
        summary: `${occurrence.message.name} | ${occurrence.l0_message_shape.disposition} | ${occurrence.l1_behavior.disposition}`,
        ieLoadState: occurrence.l0_message_shape.disposition === 'ie_inventory_extracted' ? 'ready' as const : 'unloaded' as const,
        compiled_context_id: compiled.compiled_context_id,
        compiled_context_generation_id: generationId || undefined,
        compiled_occurrence_id: occurrence.occurrence_id,
        compiled_source_step_id: occurrence.source_node_ref,
        compiled_knowledge_stage: compiled.knowledge_stage,
        compiled_operational_authority: compiled.authority.implementation,
      };
    });

function StateBadge({ state }: { state: ReadinessState }) {
  return (
    <span className={clsx('inline-flex h-5 items-center border px-1.5 text-[10px] font-medium capitalize', readinessTone[state])}>
      {displayState(state)}
    </span>
  );
}

function ContextRow({ entry, selected, onSelect }: { entry: ProductContextCatalogEntry; selected: boolean; onSelect: () => void }) {
  return (
    <button
      type="button"
      onClick={onSelect}
      className={clsx(
        'group w-full border-b border-zinc-200 px-3 py-3 text-left transition-colors',
        selected ? 'bg-white' : 'bg-zinc-50/70 hover:bg-white',
      )}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="truncate text-xs font-semibold text-zinc-900">{entry.procedure_id}</div>
          <div className="mt-0.5 truncate text-[11px] text-zinc-500">{entry.profile_id}</div>
        </div>
        <ChevronRight className={clsx('mt-0.5 h-3.5 w-3.5 shrink-0', selected ? 'text-zinc-800' : 'text-zinc-300 group-hover:text-zinc-500')} />
      </div>
      <div className="mt-2 flex items-center gap-1.5">
        <span className="border border-amber-200 bg-amber-50 px-1.5 py-0.5 text-[9px] font-semibold uppercase text-amber-800">Bootstrap</span>
        <StateBadge state={entry.readiness_components.l1} />
        <span className="text-[10px] text-zinc-400">{entry.occurrence_count} msg</span>
      </div>
      <div className="mt-1.5 truncate text-[10px] text-zinc-400">{entry.deployment_template_key}</div>
    </button>
  );
}

function OccurrenceRow({ occurrence, selected, onSelect }: { occurrence: ProductOccurrence; selected: boolean; onSelect: () => void }) {
  const hasL0 = occurrence.l0_message_shape.disposition === 'ie_inventory_extracted';
  const hasL1 = occurrence.l1_behavior.transition_count > 0;
  return (
    <button
      type="button"
      onClick={onSelect}
      className={clsx(
        'grid w-full grid-cols-[34px_minmax(0,1fr)_auto] items-center gap-3 border-b border-zinc-200 px-4 py-3 text-left transition-colors',
        selected ? 'bg-amber-50/70' : 'bg-white hover:bg-zinc-50',
      )}
    >
      <span className="flex h-7 w-7 items-center justify-center border border-zinc-300 bg-zinc-50 text-[11px] font-semibold text-zinc-700">
        {occurrence.ordinal + 1}
      </span>
      <span className="min-w-0">
        <span className="flex items-center gap-2">
          <span className="truncate text-xs font-semibold text-zinc-900">{occurrence.message.name}</span>
          <span className="shrink-0 text-[10px] text-zinc-400">{occurrence.message.protocol}</span>
        </span>
        <span className="mt-1 flex items-center gap-1.5 text-[11px] text-zinc-500">
          <span>{occurrence.message.from}</span><ArrowRight className="h-3 w-3" /><span>{occurrence.message.to}</span>
        </span>
      </span>
      <span className="flex items-center gap-1">
        <span className={clsx('border px-1.5 py-0.5 text-[9px] font-semibold', hasL0 ? 'border-emerald-200 bg-emerald-50 text-emerald-800' : 'border-zinc-200 bg-zinc-50 text-zinc-400')}>L0 {occurrence.l0_message_shape.ie_count}</span>
        <span className={clsx('border px-1.5 py-0.5 text-[9px] font-semibold', hasL1 ? 'border-sky-200 bg-sky-50 text-sky-800' : 'border-zinc-200 bg-zinc-50 text-zinc-400')}>L1 {occurrence.l1_behavior.transition_count}</span>
      </span>
    </button>
  );
}

type InspectorTab = 'l0' | 'l1' | 'route';

function Inspector({ occurrence }: { occurrence: ProductOccurrence }) {
  const [tab, setTab] = useState<InspectorTab>('l0');
  useEffect(() => setTab('l0'), [occurrence.occurrence_id]);
  const tabs: Array<{ key: InspectorTab; label: string; icon: typeof Braces }> = [
    { key: 'l0', label: 'L0', icon: Braces },
    { key: 'l1', label: 'L1', icon: ListTree },
    { key: 'route', label: 'Route', icon: Route },
  ];
  return (
    <>
      <div className="border-b border-zinc-300 p-4">
        <div className="text-[10px] font-semibold uppercase text-zinc-500">Occurrence {occurrence.ordinal + 1}</div>
        <div className="mt-1 text-sm font-semibold text-zinc-950">{occurrence.message.name}</div>
        <div className="mt-1 flex items-center gap-1.5 text-[11px] text-zinc-500">
          <span>{occurrence.message.from}</span><ArrowRight className="h-3 w-3" /><span>{occurrence.message.to}</span>
        </div>
      </div>
      <div className="grid grid-cols-3 border-b border-zinc-300 bg-zinc-100 p-1">
        {tabs.map(item => {
          const Icon = item.icon;
          return (
            <button key={item.key} type="button" onClick={() => setTab(item.key)} className={clsx('flex h-7 items-center justify-center gap-1 text-[10px] font-semibold', tab === item.key ? 'bg-white text-zinc-900 shadow-sm' : 'text-zinc-500 hover:text-zinc-800')}>
              <Icon className="h-3 w-3" />{item.label}
            </button>
          );
        })}
      </div>
      {tab === 'l0' && (
        <div className="p-4">
          <div className="flex items-start justify-between gap-2">
            <div>
              <div className="text-[11px] font-semibold text-zinc-800">Dallas message shape</div>
              <div className="mt-1 text-[10px] text-zinc-500">{displayState(occurrence.l0_message_shape.disposition)}</div>
            </div>
            <span className="text-[10px] font-semibold text-zinc-500">{occurrence.l0_message_shape.ie_count} IE</span>
          </div>
          <div className="mt-3 divide-y divide-zinc-200 border-y border-zinc-200">
            {occurrence.l0_message_shape.ies.map(ie => (
              <div key={ie.ie_ref} className="py-2.5">
                <div className="flex items-start justify-between gap-2">
                  <span className="text-[11px] font-medium text-zinc-800">{ie.name}</span>
                  <span className={clsx('text-[9px] font-semibold uppercase', ie.presence === 'mandatory' ? 'text-rose-700' : 'text-zinc-500')}>{ie.presence}</span>
                </div>
                <div className="mt-1 text-[10px] text-zinc-500">
                  {ie.constraints.enum_candidates.length > 0
                    ? ie.constraints.enum_candidates.map(item => item.symbolic_value).join(', ')
                    : ie.constraints.encoded_component_bit_widths.length > 0
                      ? `${ie.constraints.encoded_component_bit_widths.join(' / ')} bit`
                      : displayState(ie.constraints.status)}
                </div>
              </div>
            ))}
            {!occurrence.l0_message_shape.ies.length && <div className="py-5 text-[11px] leading-4 text-zinc-500">{occurrence.l0_message_shape.reason}</div>}
          </div>
        </div>
      )}
      {tab === 'l1' && (
        <div className="p-4">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-semibold text-zinc-800">Dallas behavior fragments</span>
            <span className="text-[10px] font-semibold text-zinc-500">{occurrence.l1_behavior.transition_count}</span>
          </div>
          <div className="mt-3 border-y border-zinc-200 py-3">
            <div className="text-[10px] font-semibold uppercase text-amber-700">{displayState(occurrence.l1_behavior.network_e2e_composition_status)}</div>
            <p className="mt-2 text-[11px] leading-4 text-zinc-600">{occurrence.l1_behavior.reason}</p>
          </div>
          {!!occurrence.l1_behavior.simulator_candidates.length && (
            <dl className="mt-3 space-y-2 text-[11px]">
              <div><dt className="text-zinc-400">Simulators</dt><dd className="mt-0.5 text-zinc-700">{occurrence.l1_behavior.simulator_candidates.join(', ')}</dd></div>
              <div><dt className="text-zinc-400">Modules</dt><dd className="mt-0.5 break-words text-zinc-700">{occurrence.l1_behavior.module_candidates.join(', ')}</dd></div>
              <div><dt className="text-zinc-400">States</dt><dd className="mt-0.5 break-words text-zinc-700">{occurrence.l1_behavior.state_candidates.join(', ')}</dd></div>
            </dl>
          )}
          <dl className="mt-3 grid grid-cols-2 gap-2 border-t border-zinc-100 pt-3 text-[10px]">
            <div><dt className="text-zinc-400">Call links</dt><dd className="mt-0.5 font-semibold text-zinc-700">{occurrence.l1_behavior.resolved_call_link_count}/{occurrence.l1_behavior.call_link_count}</dd></div>
            <div><dt className="text-zinc-400">State links</dt><dd className="mt-0.5 font-semibold text-zinc-700">{occurrence.l1_behavior.resolved_state_link_count}/{occurrence.l1_behavior.state_link_count}</dd></div>
            <div><dt className="text-zinc-400">Transport traces</dt><dd className="mt-0.5 font-semibold text-zinc-700">{occurrence.l1_behavior.direct_transport_trace_count}/{occurrence.l1_behavior.transport_trace_count} direct</dd></div>
            <div><dt className="text-zinc-400">Local links</dt><dd className="mt-0.5 font-semibold text-zinc-700">{displayState(occurrence.l1_behavior.local_link_classification_status)}</dd></div>
            <div><dt className="text-zinc-400">Network E2E</dt><dd className="mt-0.5 font-semibold text-amber-700">not composed</dd></div>
            <div><dt className="text-zinc-400">Boundary candidates</dt><dd className="mt-0.5 font-semibold text-zinc-700">{occurrence.l1_behavior.boundary_candidate_count}</dd></div>
            <div><dt className="text-zinc-400">Bilateral strong</dt><dd className="mt-0.5 font-semibold text-zinc-700">{occurrence.l1_behavior.bilateral_strong_boundary_count}</dd></div>
            <div><dt className="text-zinc-400">Directional candidates</dt><dd className="mt-0.5 font-semibold text-zinc-700">{occurrence.l1_behavior.directional_boundary_candidate_count}</dd></div>
            <div><dt className="text-zinc-400">Transport-backed</dt><dd className="mt-0.5 font-semibold text-zinc-700">{occurrence.l1_behavior.transport_backed_boundary_count}</dd></div>
            <div><dt className="text-zinc-400">Transport direction</dt><dd className="mt-0.5 font-semibold text-amber-700">{displayState(occurrence.l1_behavior.boundary_transport_status)}</dd></div>
            <div><dt className="text-zinc-400">Boundary direction</dt><dd className="mt-0.5 font-semibold text-amber-700">{displayState(occurrence.l1_behavior.boundary_direction_status)}</dd></div>
            <div><dt className="text-zinc-400">Cross simulators</dt><dd className="mt-0.5 font-semibold text-zinc-700">{occurrence.l1_behavior.cross_simulator_candidates.join(', ') || 'none'}</dd></div>
          </dl>
        </div>
      )}
      {tab === 'route' && (
        <div className="p-4 text-[11px]">
          <div className="text-[11px] font-semibold text-zinc-800">Deployment route</div>
          <dl className="mt-3 space-y-2">
            <div><dt className="text-zinc-400">From</dt><dd className="mt-0.5 text-zinc-700">{occurrence.deployment_route.from_instance_ref}</dd></div>
            <div><dt className="text-zinc-400">To</dt><dd className="mt-0.5 text-zinc-700">{occurrence.deployment_route.to_instance_ref}</dd></div>
            <div><dt className="text-zinc-400">Visibility</dt><dd className="mt-0.5 capitalize text-zinc-700">{displayState(occurrence.deployment_route.visibility)}</dd></div>
            <div><dt className="text-zinc-400">Dallas coverage</dt><dd className="mt-0.5 capitalize text-zinc-700">{displayState(occurrence.dallas_coverage.status)} | {occurrence.dallas_coverage.confidence}</dd></div>
          </dl>
        </div>
      )}
    </>
  );
}

export default function CompiledContextMode({ onInsertToCase, onOpenLegacy }: Props) {
  const [entries, setEntries] = useState<ProductContextCatalogEntry[]>([]);
  const [selectedId, setSelectedId] = useState('');
  const [compiled, setCompiled] = useState<ProductContext | null>(null);
  const [generationId, setGenerationId] = useState('');
  const [selectedOccurrenceId, setSelectedOccurrenceId] = useState('');
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(true);
  const [contextLoading, setContextLoading] = useState(false);
  const [contextRetry, setContextRetry] = useState(0);
  const [catalogError, setCatalogError] = useState('');
  const [contextError, setContextError] = useState('');

  const refreshCatalog = async () => {
    setLoading(true);
    setCatalogError('');
    try {
      const catalog = await listProductContexts();
      setEntries(catalog.items);
      setGenerationId(catalog.generation_id);
      setSelectedId(current => catalog.items.some(item => item.compiled_context_id === current)
        ? current
        : catalog.default_context_id || catalog.items[0]?.compiled_context_id || '');
    } catch (reason) {
      setCatalogError(reason instanceof Error ? reason.message : 'Product contexts are unavailable.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { void refreshCatalog(); }, []);
  useEffect(() => {
    if (!selectedId) {
      setCompiled(null);
      setContextLoading(false);
      setContextError('');
      return;
    }
    let active = true;
    setCompiled(null);
    setContextLoading(true);
    setContextError('');
    getProductContext(selectedId)
      .then(response => {
        if (!active) return;
        setCompiled(response.compiled_context);
        setGenerationId(response.generation_id);
        setSelectedOccurrenceId(response.compiled_context.occurrences[0]?.occurrence_id || '');
      })
      .catch(reason => active && setContextError(reason instanceof Error ? reason.message : 'Context load failed.'))
      .finally(() => active && setContextLoading(false));
    return () => { active = false; };
  }, [selectedId, contextRetry]);

  const filteredEntries = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return entries;
    return entries.filter(entry => `${entry.procedure_id} ${entry.profile_id} ${entry.release_id} ${entry.deployment_template_key}`.toLowerCase().includes(needle));
  }, [entries, query]);
  const selectedOccurrence = compiled?.occurrences.find(item => item.occurrence_id === selectedOccurrenceId) || compiled?.occurrences[0];
  const steps = useMemo(() => compiled ? productContextToTestSteps(compiled, generationId) : [], [compiled, generationId]);

  return (
    <div className="flex h-full min-h-0 flex-col bg-[#f3f4f1] text-zinc-800">
      <header className="flex h-12 shrink-0 items-center justify-between border-b border-zinc-300 bg-[#f8f8f5] px-4">
        <div className="flex min-w-0 items-center gap-3">
          <Database className="h-4 w-4 text-zinc-700" />
          <div className="min-w-0">
            <div className="text-xs font-semibold text-zinc-900">Network procedure workbench</div>
            <div className="truncate text-[10px] text-zinc-500">Generation {loading || contextLoading ? 'loading' : catalogError || contextError ? 'unavailable' : generationId ? shortId(generationId) : 'unavailable'}</div>
          </div>
          <span className="hidden border border-amber-200 bg-amber-50 px-1.5 py-0.5 text-[10px] font-medium text-amber-800 sm:inline-flex">Dallas bootstrap</span>
        </div>
        <div className="flex items-center gap-1">
          <button type="button" onClick={() => void refreshCatalog()} disabled={loading} aria-label="Refresh generation" title="Refresh generation" className="flex h-8 w-8 items-center justify-center rounded-md text-zinc-500 hover:bg-zinc-200 hover:text-zinc-900 disabled:cursor-wait"><RefreshCw className={clsx('h-3.5 w-3.5', loading && 'animate-spin')} /></button>
          <button type="button" onClick={onOpenLegacy} className="flex h-8 items-center gap-1.5 rounded-md px-2 text-[11px] font-medium text-zinc-600 hover:bg-zinc-200 hover:text-zinc-900"><History className="h-3.5 w-3.5" /> Legacy explorer</button>
        </div>
      </header>
      <div className="grid min-h-0 flex-1 grid-cols-1 lg:grid-cols-[252px_minmax(420px,1fr)_330px]">
        <aside className="flex min-h-0 flex-col border-r border-zinc-300 bg-zinc-50">
          <div className="border-b border-zinc-200 p-3">
            <label className="flex h-9 items-center gap-2 rounded-md border border-gray-200 bg-white px-2 shadow-sm focus-within:border-blue-500 focus-within:ring-2 focus-within:ring-blue-500/10"><Search className="h-3.5 w-3.5 text-gray-400" /><input value={query} onChange={event => setQuery(event.target.value)} placeholder="Procedure, release, deployment" className="min-w-0 flex-1 bg-transparent text-xs text-gray-800 outline-none placeholder:text-gray-400" /></label>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto">
            {!loading && !catalogError && filteredEntries.map(entry => <ContextRow key={entry.compiled_context_id} entry={entry} selected={entry.compiled_context_id === selectedId} onSelect={() => setSelectedId(entry.compiled_context_id)} />)}
            {!loading && !catalogError && entries.length > 0 && !filteredEntries.length && <div className="px-4 py-8 text-center text-xs text-zinc-500">No context matches this search.</div>}
          </div>
        </aside>
        <main className="min-h-0 overflow-y-auto bg-white">
          {loading ? <div className="flex h-full items-center justify-center text-xs text-zinc-500">Loading product generation...</div>
          : catalogError ? <div role="alert" className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center text-xs text-rose-700"><AlertTriangle className="h-5 w-5" /><p>{catalogError}</p><button type="button" onClick={() => void refreshCatalog()} className="rounded-md border border-rose-200 px-3 py-1.5 font-medium hover:bg-rose-50">Retry</button></div>
          : contextLoading ? <div className="flex h-full items-center justify-center text-xs text-zinc-500">Loading product context...</div>
          : contextError ? <div role="alert" className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center text-xs text-rose-700"><AlertTriangle className="h-5 w-5" /><p>{contextError}</p><button type="button" onClick={() => setContextRetry(retry => retry + 1)} className="rounded-md border border-rose-200 px-3 py-1.5 font-medium hover:bg-rose-50">Retry</button></div>
          : compiled ? (
            <>
              <div className="border-b border-zinc-300 px-5 py-4">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2 text-[10px] font-medium uppercase text-zinc-500"><span>{compiled.selection.domain.release_id}</span><span>·</span><span>{compiled.selection.domain.profile_id}</span><span>·</span><span>{compiled.selection.deployment.template_key}</span></div>
                    <h2 className="mt-1 text-base font-semibold text-zinc-950">{compiled.selection.domain.procedure_id}</h2>
                    <p className="mt-0.5 truncate text-xs text-zinc-500">{shortId(compiled.selection.domain.path_id)} · {compiled.procedure.roles.join(' / ')}</p>
                  </div>
                  <button type="button" disabled={!compiled.readiness.eligible || !steps.length} onClick={() => onInsertToCase?.(steps, `${compiled.selection.domain.procedure_id} · ${compiled.selection.domain.profile_id}`)} title={compiled.readiness.eligible ? 'Create a case from this context' : 'L1 network E2E composition is not closed'} className="flex h-8 items-center gap-1.5 bg-zinc-900 px-3 text-[11px] font-semibold text-zinc-50 hover:bg-zinc-700 disabled:cursor-not-allowed disabled:opacity-40"><Plus className="h-3.5 w-3.5" />Add to case</button>
                </div>
                <div className="mt-4 grid grid-cols-3 gap-px border border-zinc-200 bg-zinc-200 sm:grid-cols-6">
                  {(['l0', 'l1', 'l2', 'l3', 'l4', 'runtime'] as const).map(layer => {
                    const component = compiled.readiness.components[layer];
                    return <div key={layer} className="bg-zinc-50 px-2 py-2"><div className="flex items-center justify-between gap-1"><span className="text-[10px] font-semibold uppercase text-zinc-600">{layer}</span><StateBadge state={component.status} /></div><div className="mt-1 text-[9px] text-zinc-400">{component.satisfied_items}/{component.required_items}</div></div>;
                  })}
                </div>
                {!compiled.readiness.eligible && <div className="mt-3 flex items-start gap-2 border-t border-amber-200 pt-3 text-[11px] leading-4 text-amber-900"><ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" /><span>{compiled.readiness.components.l1.summary}</span></div>}
              </div>
              <div className="flex items-center justify-between border-b border-zinc-200 bg-zinc-50 px-4 py-2"><div className="flex items-center gap-2 text-[11px] font-semibold text-zinc-700"><GitBranch className="h-3.5 w-3.5" />Network E2E target</div><div className="text-[10px] text-zinc-400">{compiled.occurrences.length} occurrences · {compiled.procedure.roles.length} roles</div></div>
              <div>{[...compiled.occurrences].sort((a, b) => a.ordinal - b.ordinal).map(occurrence => <OccurrenceRow key={occurrence.occurrence_id} occurrence={occurrence} selected={occurrence.occurrence_id === selectedOccurrence?.occurrence_id} onSelect={() => setSelectedOccurrenceId(occurrence.occurrence_id)} />)}</div>
            </>
          ) : <div className="flex h-full items-center justify-center text-xs text-zinc-500">{entries.length ? 'Select a product context.' : 'No product contexts available.'}</div>}
        </main>
        <aside aria-hidden={Boolean(loading || contextLoading || catalogError || contextError || !entries.length)} className={clsx('min-h-0 overflow-y-auto border-l border-zinc-300 bg-[#f8f8f5]', (loading || contextLoading || catalogError || contextError || !entries.length) && 'invisible')}>
          {selectedOccurrence && compiled ? <><Inspector occurrence={selectedOccurrence} />{!!compiled.open_work_items.length && <div className="border-t border-zinc-300 p-4"><div className="flex items-center gap-2 text-[11px] font-semibold text-zinc-800"><AlertTriangle className="h-3.5 w-3.5 text-amber-600" />Open work · {compiled.open_work_items.length}</div></div>}</> : <div className="flex h-full items-center justify-center px-6 text-center text-xs text-zinc-500"><Check className="mr-2 h-4 w-4" />Select an occurrence.</div>}
        </aside>
      </div>
    </div>
  );
}

import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import TraceView from "./TraceView";
import { ArrowLeft, Database, FileText, GitBranch, Network, Search, X } from 'lucide-react';
import clsx from 'clsx';
import { toast } from 'sonner';
import type { TestStep, IENode, GenericStep } from '../types/ie';
import TopologyView from './TopologyView';
import { normalizeServiceTopologies, type ServiceTopology } from '../utils/procedureTopology';
import { sanitizeParamOriginForDisplay } from '../utils/dataLoader';
import CompiledContextMode from './CompiledContextMode';
import { flowCounts } from '../utils/flowContent';

const LazyPreviewMode = lazy(() => import('./PreviewMode'));

interface ProcedureEntry {
  id: string;
  name: string;
  family?: string;
  dallas_case_id?: string;
  spec_ref?: string;
  message_exchanges?: number;
  keywords?: string;
}

interface ProcedureStep {
  step: string;
  type: 'message' | 'processing' | 'description' | 'action' | 'configuration' | 'wait' | 'generic';
  from?: string;
  to?: string;
  protocol?: string | null;
  description?: string;
  truth_ref?: string;
  title?: string;
  operation?: GenericStep['operation'];
  children?: IENode[];
  condition?: string;
  note?: string;
}

interface ProcedureData {
  id: string;
  name: string;
  family?: string;
  spec_ref?: string;
  dallas_case_id?: string;
  steps: ProcedureStep[];
  related?: string[];
}

interface Topology {
  id: string;
  name: string;
  family?: string;
  simulated_by_dallas: string[];
  sut_nodes: string[];
}

interface VariantSummary {
  id: string;
  name: string;
  step_count: number;
  ie_total?: number;
  ie_bound?: number;
  ie_not_impl?: number;
  effective_coverage_pct?: number;
  evidence?: VariantEvidence;
}

interface VariantEvidence {
  status: 'procedure_evidence' | 'catalog_only';
  capture_count: number;
  flow_ids: string[];
  exact_variant_capture_count: number;
  note: string;
}

interface VariantProcedure {
  procedure: string;
  name: string;
  spec_ref: string;
  nodes_involved: string[];
  variant_count: number;
  variants: VariantSummary[];
  evidence_summary?: {
    catalog_variant_count: number;
    procedure_evidence_variant_count: number;
    direct_variant_evidence_count: number;
    status: VariantEvidence['status'];
    capture_count: number;
    flow_ids: string[];
    note: string;
  };
}

interface VariantStep {
  type: 'message' | 'sub_procedure' | 'sub_procedure_expanded' | 'group' | 'processing' | 'description' | 'action' | 'configuration' | 'wait' | 'generic';
  protocol?: string;
  message?: string;
  from?: string;
  to?: string;
  truth_ref?: string;
  condition?: string;
  note?: string;
  name?: string;
  ref?: string;
  label?: string;
  steps?: VariantStep[];
  title?: string;
  description?: string;
  target?: string;
  operation?: GenericStep['operation'];
  children?: IENode[];
  configuration?: NonNullable<GenericStep['operation']>['configuration'];
  wait?: NonNullable<GenericStep['operation']>['wait'];
  ie_filter?: { mandatory?: string[]; conditional?: Array<{ie: string; condition: string}>; absent?: string[] };
}

interface ProcedureIE {
  name: string;
  presence?: string;
  description?: string;
  $ref?: string;
  children?: ProcedureIE[];
  depth?: number;
  param_origin?: unknown;
}

interface VariantDetail {
  procedure: string;
  procedure_name: string;
  nodes_involved: string[];
  ie_data?: Record<string, ProcedureIE[]>;
  variant: {
    id: string;
    name: string;
    spec_ref: string;
    condition: string;
    notes?: string;
    triggers?: { dallas_tm_profile?: string; dallas_config?: string; sut_config?: string; notes?: string };
    steps: VariantStep[];
    evidence?: VariantEvidence;
  };
}

interface Props {
  onInsertToCase?: (steps: TestStep[], title: string) => void;
}

function operationDescription(step: { description?: string; condition?: string; note?: string; operation?: GenericStep['operation'] }): string {
  return [step.operation?.description, step.description !== step.operation?.description ? step.description : '', step.condition ? `Condition: ${step.condition}` : '', step.note ? `Note: ${step.note}` : '']
    .filter(Boolean).join('\n');
}

function procedureOperationTitle(description?: string, fallback = 'Flow operation'): string {
  const firstLine = description?.split('\n')[0].trim() || fallback;
  // Periods in e.g., clause numbers and abbreviations are source content.
  // Make any length limit explicit; the complete prose remains in details.
  return firstLine.length > 100 ? `${firstLine.slice(0, 97).replace(/\s+\S*$/, '')}…` : firstLine;
}

/** Preserve explicitly described processing alongside message exchanges. */
export function toTestSteps(steps: ProcedureStep[], iesByRef: Record<string, ProcedureIE[]>, bindings?: any[], simNodes?: Set<string>): TestStep[] {
  // Build a lookup: ie_anchor or ie_name (lowercased) → binding chain
  const bindingMap = new Map<string, { lt_gui: string; dallas_config: string; runtime_field: string }>();
  if (bindings) {
    for (const b of bindings) {
      if (b.source_type === 'config' && b.chain) {
        const key = (b.ie_anchor || b.ie || '').toLowerCase().replace(/[^a-z0-9_]/g, '_');
        bindingMap.set(key, { lt_gui: b.chain.lt_gui || '', dallas_config: b.chain.dallas_config || '', runtime_field: b.chain.runtime_field || '' });
        // Also index by ie_name
        const nameKey = (b.ie_name || b.ie || '').toLowerCase().replace(/[^a-z0-9_ ]/g, '');
        if (nameKey) bindingMap.set(nameKey, { lt_gui: b.chain.lt_gui || '', dallas_config: b.chain.dallas_config || '', runtime_field: b.chain.runtime_field || '' });
      }
    }
  }

  return steps
    .filter(s => s.type !== 'message' || (s.from && s.to))
    .map((s, i) => {
      if (s.type !== 'message') {
        if (!s.operation && !['action', 'configuration', 'wait'].includes(s.type)) {
          return {
            id: `proc-step-${i}`, type: 'generic' as const, stepNumber: i + 1,
            title: s.title || procedureOperationTitle(s.description, 'Description'), children: s.children || [],
            annotation: { text: operationDescription(s), sourceStep: s.step },
          };
        }
        return {
          id: `proc-step-${i}`, type: 'generic' as const, stepNumber: i + 1,
          title: s.title || procedureOperationTitle(s.description),
          children: s.children || [],
          operation: {
            kind: s.type === 'configuration' || s.type === 'wait' ? s.type : 'action',
            phase: 'timeline', provenance: 'scenario',
            target: s.from || s.to,
            ...s.operation,
            description: operationDescription(s),
          },
        };
      }
      const rawIes = s.truth_ref ? (iesByRef[s.truth_ref] || []) : [];
      // Only show config chain for messages SENT by Dallas (sim nodes), not SUT
      const isDallasSender = simNodes ? simNodes.has(s.from!) : false;
      const enrichIeBase2 = (ie: ProcedureIE) => {
        let chain: { lt_gui: string; dallas_config: string; runtime_field: string } | undefined;
        if (isDallasSender && bindingMap.size) {
          const ref = (ie.$ref || '').toLowerCase().replace(/[^a-z0-9_]/g, '_');
          const nameKey = ie.name.toLowerCase().replace(/[^a-z0-9_ ]/g, '');
          chain = bindingMap.get(ref) || bindingMap.get(nameKey);
        }
        const paramOrigin = sanitizeParamOriginForDisplay(ie.param_origin, { protocol: s.protocol });
        return {
          id: ie.$ref || ie.name, label: ie.name,
          mandatory: ie.presence === 'M', description: ie.description || '',
          ...(chain ? { paramOrigin: `← ${chain.lt_gui}`, configChain: chain } : {}),
          ...(!chain && paramOrigin ? { paramOrigin } : {}),
        };
      };
      const buildTree2 = (ies: any[]): IENode[] => {
        const result: IENode[] = [];
        let i = 0;
        while (i < ies.length) {
          const ie = ies[i];
          const base = enrichIeBase2(ie);
          const depth = ie.depth || 0;
          const children: any[] = [];
          let j = i + 1;
          while (j < ies.length && (ies[j].depth || 0) > depth) { children.push(ies[j]); j++; }
          if (children.length > 0) {
            result.push({ ...base, type: 'container' as const, children: buildTree2(children), isExpanded: false });
          } else {
            result.push({ ...base, type: 'leaf' as const, valueType: 'text' as const, value: '' });
          }
          i = j;
        }
        return result;
      };
      const ieTree2 = buildTree2(rawIes);
      const mandatory: IENode[] = ieTree2.filter(ie => ie.mandatory);
      const optional: IENode[] = ieTree2.filter(ie => !ie.mandatory);
      return {
        id: `proc-step-${i}`,
        type: 'message' as const,
        protocol: s.protocol || '',
        messageName: extractMessageName(s.description || '', s.protocol || ''),
        direction: s.from === 'UE' ? 'uplink' as const : 'downlink' as const,
        source: s.from!,
        target: s.to!,
        mandatoryIEs: mandatory,
        optionalIEs: optional,
        isEnabled: true,
        stepNumber: i + 1,
        summary: [s.description, s.note].filter(Boolean).join('\n'),
        ieLoadState: 'ready' as const,
      };
    });
}

function extractMessageName(desc: string, protocol: string): string {
  // N2 is an abstract procedure label here, not an exact NGAP PDU name.
  const n2 = desc.match(/\b(N2 UE Context Release Request)\b/);
  if (n2) return n2[1];
  // Keep the LTE RRC envelope distinct from its carried NAS message.
  const rrc = desc.match(/^(RRC Connection (?:Reconfiguration Complete|Reconfiguration|Establishment|Release)|UL Information Transfer)\b/i);
  if (rrc) return rrc[1];
  // SBI: extract Nxxx_Service_Operation, shorten by dropping service prefix
  const sbi = desc.match(/N[a-z]+_(\w+?)_([\w]+)/);
  if (sbi) return sbi[2];
  const sbiShort = desc.match(/N[a-z]+_(\w+)/);
  if (sbiShort) return sbiShort[1];
  // "AN message (... Registration Request ...)" → extract from parens
  const parens = desc.match(/\(([^)]+)\)/);
  if (parens && /Request|Response|Command|Complete|Accept|Reject/i.test(parens[1])) {
    const inner = parens[1].match(/([\w\s]*(Request|Response|Command|Complete|Accept|Reject)[\w\s]*)/i);
    if (inner) return inner[1].trim().slice(0, 40);
  }
  // N4 Session X Request/Response
  const n4 = desc.match(/(N4 Session \w+ (?:Request|Response))/i);
  if (n4) return n4[1];
  // Known message names
  const known = desc.match(/((?:Initial UE|UE Context|Handover|E-RAB|Path Switch|Create Session|Delete Session|Modify Bearer|Authentication|Security Mode|Identity|Service|Detach|Registration|PDU Session|Measurement|RRC Connection)\s*\w*(?:\s*(?:Request|Response|Command|Complete|Accept|Reject|Report|Message|Notify|Establishment|Reconfiguration|Release))?)/i);
  if (known) return known[1].trim().slice(0, 45);
  // Fallback: first meaningful chunk
  return desc.split(/[.(,]/)[0].trim().slice(0, 40) || protocol;
}

/** Flatten variant steps (expand sub_procedure_expanded and groups) into TestStep[] for PreviewMode */
export function variantToTestSteps(detail: VariantDetail, bindings?: any[], simNodes?: Set<string>): TestStep[] {
  const steps: TestStep[] = [];
  let idx = 0;
  const ieData = detail.ie_data || {};

  // Build binding lookup
  const bindingMap = new Map<string, { lt_gui: string; dallas_config: string; runtime_field: string }>();
  if (bindings) {
    for (const b of bindings) {
      if (b.source_type === 'config' && b.chain) {
        const key = (b.ie_anchor || b.ie || '').toLowerCase().replace(/[^a-z0-9_]/g, '_');
        bindingMap.set(key, { lt_gui: b.chain.lt_gui || '', dallas_config: b.chain.dallas_config || '', runtime_field: b.chain.runtime_field || '' });
        const nameKey = (b.ie_name || b.ie || '').toLowerCase().replace(/[^a-z0-9_ ]/g, '');
        if (nameKey) bindingMap.set(nameKey, { lt_gui: b.chain.lt_gui || '', dallas_config: b.chain.dallas_config || '', runtime_field: b.chain.runtime_field || '' });
      }
    }
  }

  const flatten = (items: VariantStep[]) => {
    for (const s of items) {
      if (s.type === 'message') {
        const rawIes = s.truth_ref ? (ieData[s.truth_ref] || []) : [];
        const filter = s.ie_filter;
        const absentSet = new Set(filter?.absent || []);
        const filteredIes = absentSet.size ? rawIes.filter((ie: any) => !absentSet.has(ie.name) && !absentSet.has(ie.$ref || '')) : rawIes;

        // Only show config chain for messages SENT by Dallas sim nodes
        const isDallasSender = simNodes ? simNodes.has(s.from || '') : false;

        const enrichIeBase = (ie: any) => {
          let chain: { lt_gui: string; dallas_config: string; runtime_field: string } | undefined;
          if (isDallasSender && bindingMap.size) {
            const ref = (ie.$ref || '').toLowerCase().replace(/[^a-z0-9_]/g, '_');
            const nameKey = ie.name.toLowerCase().replace(/[^a-z0-9_ ]/g, '');
            chain = bindingMap.get(ref) || bindingMap.get(nameKey);
          }
          const rawParamOrigin = sanitizeParamOriginForDisplay(ie.param_origin, { protocol: s.protocol });
          const configOrigin = `← ${chain?.lt_gui || ''}`;
          const paramOrigin = chain
            ? (rawParamOrigin ? `${configOrigin}\n\n${rawParamOrigin}` : configOrigin)
            : rawParamOrigin;
          return {
            id: ie.$ref || ie.name, label: ie.name,
            mandatory: ie.presence === 'M', description: ie.description || '',
            ...(paramOrigin ? { paramOrigin } : {}),
            ...(chain ? { configChain: chain } : {}),
          };
        };

        // Build hierarchical tree: depth=0 are containers if they have children
        const buildIeTree = (ies: any[]): IENode[] => {
          const result: IENode[] = [];
          let i = 0;
          while (i < ies.length) {
            const ie = ies[i];
            const base = enrichIeBase(ie);
            const depth = ie.depth || 0;
            // Collect children (next items with depth > current)
            const children: any[] = [];
            let j = i + 1;
            while (j < ies.length && (ies[j].depth || 0) > depth) {
              children.push(ies[j]);
              j++;
            }
            if (children.length > 0) {
              result.push({ ...base, type: 'container' as const, children: buildIeTree(children), isExpanded: false });
            } else {
              result.push({ ...base, type: 'leaf' as const, valueType: 'text' as const, value: '' });
            }
            i = j;
          }
          return result;
        };

        const ieTree = buildIeTree(filteredIes);
        const mandatory: IENode[] = ieTree.filter(ie => ie.mandatory);
        const optional: IENode[] = ieTree.filter(ie => !ie.mandatory);
        steps.push({
          id: `var-step-${idx++}`, type: 'message' as const,
          protocol: s.protocol || '', messageName: s.message || '',
          direction: 'downlink' as const, source: s.from || '?', target: s.to || '?',
          mandatoryIEs: mandatory, optionalIEs: optional, isEnabled: true, stepNumber: idx,
          summary: [s.condition ? `[${s.condition}]` : '', s.note || ''].filter(Boolean).join(' '),
          ieLoadState: 'ready' as const,
        });
      } else if (s.type === 'processing' || s.type === 'description' || s.type === 'action' || s.type === 'configuration' || s.type === 'wait' || s.type === 'generic') {
        if (!s.operation && !['action', 'configuration', 'wait'].includes(s.type)) {
          steps.push({ id: `var-step-${idx++}`, type: 'generic', stepNumber: idx,
            title: s.title || s.name || s.label || procedureOperationTitle(s.description, 'Description'), children: s.children || [],
            annotation: { text: operationDescription(s), source: s.ref } });
          continue;
        }
        steps.push({
          id: `var-step-${idx++}`, type: 'generic', stepNumber: idx,
          title: s.title || s.name || s.label || procedureOperationTitle(s.description),
          children: s.children || [],
          operation: {
            kind: s.type === 'configuration' || s.type === 'wait' ? s.type : 'action',
            phase: 'timeline', provenance: 'scenario', target: s.target || s.from || s.to,
            ...(s.configuration ? { configuration: s.configuration } : {}),
            ...(s.wait ? { wait: s.wait } : {}),
            ...s.operation,
            description: operationDescription(s),
          },
        });
      } else if (s.type === 'sub_procedure_expanded') {
        steps.push({
          id: `var-step-${idx++}`, type: 'generic', stepNumber: idx,
          title: s.name || s.ref || 'Subflow', children: [],
          annotation: { source: s.ref, text: operationDescription(s) },
        });
        if (s.steps) flatten(s.steps);
      } else if (s.type === 'sub_procedure') {
        steps.push({
          id: `var-step-${idx++}`, type: 'generic', stepNumber: idx,
          title: s.name || s.ref || 'Subflow', children: [],
          annotation: { source: s.ref, text: [operationDescription(s), 'Subflow reference; message details are not expanded here.'].filter(Boolean).join('\n') },
        });
      } else if (s.type === 'group') {
        steps.push({
          id: `var-step-${idx++}`, type: 'generic', stepNumber: idx,
          title: s.label || s.name || 'Flow group', children: [],
          annotation: { text: operationDescription(s) },
        });
        if (s.steps) flatten(s.steps);
      }
    }
  };
  if (detail.variant.triggers?.sut_config?.trim()) {
    steps.push({
      id: `var-step-${idx++}`, type: 'generic', stepNumber: idx,
      title: 'SUT configuration precondition', children: [],
      operation: {
        kind: 'configuration', phase: 'precondition', provenance: 'scenario', target: 'SUT',
        description: detail.variant.triggers.sut_config,
        source: `${detail.procedure} / ${detail.variant.id} · triggers.sut_config`,
      },
    });
  }
  flatten(detail.variant.steps);
  return steps;
}

export default function ProcedureMode({ onInsertToCase }: Props) {
  // Keep the reference procedure browser as the default entry point. The compiled
  // product-context workbench is still available, but its generation path is not
  // built yet and should not block the Build → reference → Build workflow.
  const [productMode, setProductMode] = useState<'compiled' | 'legacy'>('legacy');
  const [mobilePanel, setMobilePanel] = useState<'list' | 'preview'>('list');
  const [notesOpen, setNotesOpen] = useState(false);
  const notesTriggerRef = useRef<HTMLButtonElement>(null);
  const [procedures, setProcedures] = useState<ProcedureEntry[]>([]);
  const [registryStatus, setRegistryStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [procedureSearch, setProcedureSearch] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [procedure, setProcedure] = useState<ProcedureData | null>(null);
  const [procedureError, setProcedureError] = useState('');
  const [procedureAttempt, setProcedureAttempt] = useState(0);
  const [topologies, setTopologies] = useState<Topology[]>([]);
  const [selectedTopo, setSelectedTopo] = useState('');
  const [dallasOnly, setDallasOnly] = useState(false);
  const [ltTopos, setLtTopos] = useState<ServiceTopology[]>([]);
  const [ltTopoLoading, setLtTopoLoading] = useState(false);
  const [ltTopoError, setLtTopoError] = useState('');
  const [showTopo, setShowTopo] = useState(false);
  const [selectedLtService, setSelectedLtService] = useState('');
  const [selectedLtTemplate, setSelectedLtTemplate] = useState('');
  const [contextBindings, setContextBindings] = useState<any[]>([]);

  // Phase A: Variant browsing mode
  const [variantMode, setVariantMode] = useState(false);
  const [variantProcs, setVariantProcs] = useState<VariantProcedure[]>([]);
  const [selectedVarProc, setSelectedVarProc] = useState<string>('');
  const [selectedVarId, setSelectedVarId] = useState<string>('');
  const [variantDetail, setVariantDetail] = useState<VariantDetail | null>(null);
  const [ieSearchResults, setIeSearchResults] = useState<any[] | null>(null);

  const loadLtTopologies = useCallback(async () => {
    setLtTopoLoading(true);
    setLtTopoError('');
    try {
      const response = await fetch('/api/procedures/lt-topologies');
      if (!response.ok) throw new Error('Topology templates could not be loaded.');
      const data = await response.json();
      if (!Array.isArray(data.services)) throw new Error('Topology template data is unavailable.');
      const services = normalizeServiceTopologies(data.services);
      if (data.services.length && !services.length) throw new Error('Topology template data could not be read.');
      setLtTopos(services);
    } catch (error) {
      setLtTopoError(error instanceof Error ? error.message : 'Topology templates could not be loaded.');
    } finally { setLtTopoLoading(false); }
  }, []);

  useEffect(() => {
    let active = true;
    fetch('/api/procedures/registry').then(async response => {
      if (!response.ok) throw new Error('Procedure registry is unavailable');
      const data: ProcedureEntry[] = await response.json();
      if (!Array.isArray(data)) throw new Error('Invalid procedure registry');
      if (!active) return;
      setProcedures(data);
      setSelectedId(current => current ?? data[0]?.id ?? null);
      setRegistryStatus('ready');
    }).catch(() => { if (active) setRegistryStatus('error'); });
    fetch('/api/procedures/topologies').then(r => r.ok ? r.json() : []).then(setTopologies).catch(() => {});
    void loadLtTopologies();
    fetch('/api/procedures/context-bindings').then(r => r.ok ? r.json() : { bindings: [] }).then(d => setContextBindings(d.bindings || [])).catch(() => {});
    fetch('/api/procedures/variants').then(r => r.ok ? r.json() : []).then((d: VariantProcedure[]) => { setVariantProcs(d); if (d.length) { setSelectedVarProc(d[0].procedure); if (d[0].variants.length) setSelectedVarId(d[0].variants[0].id); } }).catch(() => {});
    return () => { active = false; };
  }, [loadLtTopologies]);

  const [iesByRef, setIesByRef] = useState<Record<string, ProcedureIE[]>>({});

  // Load variant detail when selection changes
  useEffect(() => {
    if (!variantMode || !selectedVarProc || !selectedVarId) { setVariantDetail(null); return; }
    fetch(`/api/procedures/variants/${encodeURIComponent(selectedVarProc)}/${encodeURIComponent(selectedVarId)}`)
      .then(r => r.ok ? r.json() : null).then(setVariantDetail).catch(() => setVariantDetail(null));
  }, [variantMode, selectedVarProc, selectedVarId]);

  useEffect(() => {
    let cancelled = false;
    setProcedure(null);
    setIesByRef({});
    setProcedureError('');
    if (!selectedId) return;
    Promise.all([
      fetch(`/api/procedures/${encodeURIComponent(selectedId)}`).then(r => r.ok ? r.json() : null),
      fetch(`/api/procedures/${encodeURIComponent(selectedId)}/ies`).then(r => r.ok ? r.json() : {}),
    ]).then(([proc, ies]) => {
      if (cancelled) return;
      if (!proc) throw new Error('Procedure could not be loaded.');
      setProcedure(proc);
      setIesByRef(ies || {});
    }).catch(() => { if (!cancelled) setProcedureError('Procedure could not be loaded.'); });
    return () => { cancelled = true; };
  }, [selectedId, procedureAttempt]);

  const filtered = useMemo(() => {
    const terms = procedureSearch.trim().toLowerCase().split(/\s+/).filter(Boolean);
    return procedures.filter(entry => {
      const text = [entry.name, entry.id, entry.family, entry.dallas_case_id, entry.spec_ref, entry.keywords].filter(Boolean).join(' ').toLowerCase();
      return terms.every(term => text.includes(term));
    });
  }, [procedures, procedureSearch]);


  useEffect(() => {
    if (selectedId && procedures.length && !procedures.some(p => p.id === selectedId)) {
      setSelectedId(procedures[0].id);
    }
  }, [procedures, selectedId]);

  const grouped = useMemo(() => {
    const map: Record<string, ProcedureEntry[]> = {};
    for (const p of filtered) { (map[p.family || 'other'] ??= []).push(p); }
    return map;
  }, [filtered]);

  const selectedLtTopo = useMemo(() => ltTopos.find(s => s.id === selectedLtService), [ltTopos, selectedLtService]);
  const activeLtTemplate = selectedLtTopo?.templates.find(item => item.id === selectedLtTemplate) || selectedLtTopo?.templates[0];
  const simNodeSet = useMemo(() => {
    if (!activeLtTemplate) return undefined;
    return new Set(Object.entries(activeLtTemplate.simulator).filter(([, status]) => status === 'required').map(([name]) => name));
  }, [activeLtTemplate]);
  const previewSteps = useMemo(() => procedure ? toTestSteps(procedure.steps, iesByRef, selectedLtService ? contextBindings : undefined, simNodeSet) : [], [procedure, iesByRef, selectedLtService, contextBindings, simNodeSet]);

  const variantSteps = useMemo(() => variantDetail ? variantToTestSteps(variantDetail, selectedLtService ? contextBindings : undefined, simNodeSet) : [], [variantDetail, selectedLtService, contextBindings, simNodeSet]);
  const variantEvidenceTotals = useMemo(() => {
    const catalog = variantProcs.reduce((total, item) => total + item.variant_count, 0);
    const procedureEvidence = variantProcs.reduce((total, item) => total + (item.evidence_summary?.procedure_evidence_variant_count || 0), 0);
    const captures = variantProcs.reduce((total, item) => total + (item.evidence_summary?.capture_count || 0), 0);
    return { catalog, procedureEvidence, captures };
  }, [variantProcs]);

  const displaySteps = useMemo(() => {
    // In variant mode, use variant steps directly
    if (variantMode) return variantSteps;

    const topo = topologies.find(t => t.id === selectedTopo);
    let steps = previewSteps;
    if (topo && dallasOnly) {
      const sim = new Set(topo.simulated_by_dallas);
      steps = steps.filter(s => s.type === 'message' && (sim.has(s.source) || sim.has(s.target)));
    }
    if (topo) {
      const sutSet = new Set(topo.sut_nodes);
      const simSet = new Set(topo.simulated_by_dallas);
      steps = steps.map(s => {
        if (s.type !== 'message') return s;
        const isBoundary = (sutSet.has(s.source) && simSet.has(s.target)) || (simSet.has(s.source) && sutSet.has(s.target));
        return isBoundary ? { ...s, messageName: `⬤ ${s.messageName}` } : s;
      });
    }
    return steps;
  }, [previewSteps, selectedTopo, dallasOnly, topologies]);
  const displayCounts = useMemo(() => flowCounts(displaySteps), [displaySteps]);

  const topoOptions = useMemo(() => topologies.filter(t => !procedure || t.family === procedure.family), [topologies, procedure]);

  const [showTrace, setShowTrace] = useState(false);
  if (productMode === 'compiled') {
    return <CompiledContextMode onInsertToCase={onInsertToCase} onOpenLegacy={() => setProductMode('legacy')} />;
  }
  return (
    <div className="procedure-legacy flex h-full w-full min-w-0 flex-col" data-mobile-panel={mobilePanel}>
      <div role="toolbar" aria-label="Procedure tools" className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-b border-slate-200 bg-white px-3 py-2">
      <button type="button" onClick={() => setProductMode('compiled')} className="flex items-center gap-1.5 rounded border border-slate-200 px-2 py-1.5 text-xs text-slate-700 hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500">
        <Database className="h-3.5 w-3.5" /> Compiled workbench
      </button>
      {/* Trace toggle */}
      <button type="button" aria-pressed={showTrace} onClick={() => setShowTrace(!showTrace)} className="flex items-center gap-1.5 rounded border border-slate-200 px-2 py-1.5 text-xs text-slate-700 hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500">
        {showTrace ? <ArrowLeft className="h-3.5 w-3.5" /> : <GitBranch className="h-3.5 w-3.5" />}
        {showTrace ? 'Procedures' : 'IE Trace'}
      </button>
      </div>
      <div className="procedure-body flex min-h-0 min-w-0 flex-1">
      {showTrace ? <TraceView /> : <>
      {/* Left: Procedure list */}
      <div
        className="procedure-list w-64 shrink-0 border-r border-gray-200 flex flex-col bg-gray-50/50"
        tabIndex={0}
        onKeyDown={e => {
          if (e.target instanceof HTMLInputElement) return;
          if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
          e.preventDefault();
          const flat = filtered;
          if (!flat.length) return;
          const curIdx = flat.findIndex(p => p.id === selectedId);
          const next = e.key === 'ArrowDown' ? Math.min(curIdx + 1, flat.length - 1) : Math.max(curIdx - 1, 0);
          setSelectedId(flat[next].id);
          document.querySelector(`[data-proc-id="${flat[next].id}"]`)?.scrollIntoView({ block: 'nearest' });
        }}
      >
        <div className="px-3 py-2 border-b border-gray-100 space-y-2">
          <div className="text-[10px] font-bold uppercase tracking-wider text-slate-600">Procedures</div>
          <label className="flex min-w-0 items-center gap-2 rounded border border-slate-300 bg-white px-2 text-slate-500 focus-within:border-blue-500 focus-within:ring-1 focus-within:ring-blue-500">
            <Search className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <input type="search" aria-label="Search procedures" placeholder="Search procedures…" value={procedureSearch}
              onChange={event => setProcedureSearch(event.target.value)}
              onKeyDown={event => { if (event.key === 'Escape' && procedureSearch) { event.stopPropagation(); setProcedureSearch(''); } }}
              className="h-8 w-full min-w-0 bg-transparent text-xs text-slate-700 outline-none" />
            {procedureSearch && <button type="button" aria-label="Clear procedure search" title="Clear procedure search" onClick={() => setProcedureSearch('')} className="shrink-0 rounded p-1 text-slate-600 hover:bg-slate-100"><X className="h-3.5 w-3.5" /></button>}
          </label>
        </div>
        <div className="flex-1 overflow-y-auto px-2 py-2 space-y-3">
          {Object.entries(grouped).map(([family, procs]) => (
            <div key={family}>
              <div className="px-2 py-1 text-[10px] font-bold uppercase tracking-wider text-gray-400">{family.toUpperCase()}</div>
              <div className="space-y-0.5">
                {procs.map(p => (
                  <button
                    key={p.id}
                    data-proc-id={p.id}
                    aria-pressed={selectedId === p.id}
                    type="button"
                    onClick={() => { setSelectedId(p.id); setMobilePanel('preview'); }}
                    className={clsx(
                      'w-full text-left px-2.5 py-2 rounded-md text-xs transition-colors',
                      selectedId === p.id ? 'bg-blue-50 text-blue-800 border border-blue-200' : 'text-gray-700 hover:bg-white hover:shadow-sm border border-transparent',
                    )}
                  >
                    <div className="font-medium whitespace-normal break-words">{p.name}</div>
                    <div className="flex flex-wrap items-center gap-2 mt-0.5 text-[10px] text-slate-600">
                      <span className={clsx('rounded px-1 font-bold uppercase', p.family === '5gc' ? 'bg-blue-100 text-blue-600' : 'bg-amber-100 text-amber-600')}>{p.family}</span>
                      {p.dallas_case_id && <span className="max-w-full break-all font-mono bg-gray-100 rounded px-1">{p.dallas_case_id}</span>}
                    </div>
                  </button>
                ))}
              </div>
            </div>
          ))}
          {registryStatus === 'loading' && <p role="status" className="mt-8 text-center text-xs text-slate-600">Loading procedures…</p>}
          {registryStatus === 'ready' && filtered.length === 0 && <p role="status" className="mt-8 text-center text-xs text-slate-600">{procedureSearch.trim() ? 'No procedures match this search.' : 'No procedures found.'}</p>}
          {registryStatus === 'error' && <p role="alert" className="mt-8 text-center text-xs text-red-700">Could not load procedures. Try reloading the page.</p>}
        </div>
        {registryStatus === 'ready' && <div className="shrink-0 px-3 py-2 border-t border-gray-100 text-[10px] text-gray-600">
          <div className="flex items-center justify-between">
            <span role="status">{procedureSearch.trim() ? [filtered.length, 'of', procedures.length, 'procedures'].join(' ') : [procedures.length, 'procedures'].join(' ')}</span>
          </div>
        </div>}
      </div>

      {/* Right: PreviewMode swimlane */}
      <div className="procedure-preview flex-1 min-w-0 flex flex-col">
        <button type="button" className="procedure-mobile-back" aria-label="Back to flow list" onClick={() => setMobilePanel('list')}>
          <ArrowLeft className="h-4 w-4" /><span>Back to list</span>
        </button>
        {variantMode ? (
          <>
            {/* Variant mode toolbar */}
            <div className="flex items-center gap-2 px-4 py-2 border-b border-gray-100 bg-gray-50/70 shrink-0 flex-wrap">
              <select aria-label="Variant procedure" value={selectedVarProc} onChange={e => { setSelectedVarProc(e.target.value); const vp = variantProcs.find(p => p.procedure === e.target.value); if (vp?.variants.length) setSelectedVarId(vp.variants[0].id); }} className="rounded-md border border-gray-200 bg-white px-2 py-1 text-xs text-gray-700 font-medium">
                {variantProcs.map(vp => <option key={vp.procedure} value={vp.procedure}>{vp.name} ({vp.variant_count})</option>)}
              </select>
              <select aria-label="Procedure variant" value={selectedVarId} onChange={e => setSelectedVarId(e.target.value)} className="rounded-md border border-gray-200 bg-white px-2 py-1 text-xs text-gray-700">
                {(variantProcs.find(p => p.procedure === selectedVarProc)?.variants || []).map(v => <option key={v.id} value={v.id}>{v.name} ({v.step_count}) {v.effective_coverage_pct != null ? `[${v.effective_coverage_pct}%]` : ''}</option>)}
              </select>
              <span className="text-[10px] text-gray-400 ml-auto">
                {variantDetail ? `${variantDetail.variant.spec_ref} · ${variantSteps.length} steps` : ''}
              </span>
              <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] text-slate-600" title="Parent-flow evidence does not mean each variant was run separately.">
                Parent-flow evidence {variantEvidenceTotals.procedureEvidence}/{variantEvidenceTotals.catalog} · independent variants 0
              </span>
              <input type="text" aria-label="Search variant IEs" placeholder="IE search..." className="rounded-md border border-gray-200 bg-white px-2 py-1 text-[11px] text-gray-700 w-32"
                onKeyDown={e => {
                  if (e.key === 'Enter') {
                    const val = (e.target as HTMLInputElement).value.trim();
                    if (val.length >= 2) {
                      fetch(`/api/procedures/ie-search?q=${encodeURIComponent(val)}`)
                        .then(r => r.ok ? r.json() : null)
                        .then(d => { if (d) setIeSearchResults(d.results || []); });
                    } else { setIeSearchResults(null); }
                  }
                  if (e.key === 'Escape') setIeSearchResults(null);
                }}
              />
              {ltTopos.length > 0 && (
                <select aria-label="LT service" value={selectedLtService} onChange={e => { setSelectedLtService(e.target.value); setSelectedLtTemplate(''); }} className="rounded-md border border-emerald-200 bg-white px-2 py-1 text-[11px] text-gray-600">
                  <option value="">No LT service</option>
                  {ltTopos.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
                </select>
              )}
            </div>
            {/* Variant info bar */}
            {variantDetail && (
              <div className="px-4 py-2 border-b border-gray-100 bg-gray-50/50 text-[11px] space-y-1">
                <div className="flex items-center justify-between">
                  <span className="min-w-0"><span className="font-semibold text-gray-700">Condition:</span> {variantDetail.variant.condition}</span>
                  {variantDetail.variant.evidence?.status === 'procedure_evidence' ? (
                    <span className="shrink-0 rounded bg-emerald-50 px-1.5 py-0.5 text-[10px] text-emerald-700" title={variantDetail.variant.evidence.note}>Linked parent-flow PCAP · {variantDetail.variant.evidence.capture_count}</span>
                  ) : (
                    <span className="shrink-0 rounded bg-slate-100 px-1.5 py-0.5 text-[10px] text-slate-600" title={variantDetail.variant.evidence?.note || 'No local PCAP'}>Catalog model · not run independently</span>
                  )}
                  {variantDetail.variant.triggers && (
                    <div className="flex gap-1">
                      <button onClick={async () => {
                        const t = variantDetail.variant.triggers!;
                        let text = [`=== ${variantDetail.variant.name} ===`, `TM Profile: ${t.dallas_tm_profile || 'N/A'}`, `Dallas: ${t.dallas_config || 'N/A'}`, `SUT: ${t.sut_config || 'N/A'}`, t.notes ? `Notes: ${t.notes}` : ''].filter(Boolean).join('\n');
                        try {
                          const r = await fetch(`/api/procedures/variants/${selectedVarProc}/${selectedVarId}/test-guide`);
                          const guide = await r.json();
                          if (guide.required_gui_settings?.length) {
                            text += '\n\n--- Config Checklist ---\n';
                            text += guide.required_gui_settings.map((g: any) => `☐ ${g.gui_path}\n  → ${g.ie} (${g.message})`).join('\n');
                          }
                        } catch {}
                        navigator.clipboard.writeText(text);
                      }} className="rounded border border-gray-200 bg-white px-1.5 py-0.5 text-[10px] text-gray-600 hover:bg-gray-50">Copy Config</button>
                      <button onClick={() => window.open(`/api/procedures/variants/${selectedVarProc}/${selectedVarId}/test-guide`, '_blank')} className="rounded border border-blue-200 bg-white px-1.5 py-0.5 text-[10px] text-blue-600 hover:bg-blue-50">Test Guide</button>
                      <button onClick={() => window.open(`/api/procedures/variants/${selectedVarProc}/${selectedVarId}/export`, '_blank')} className="rounded border border-gray-200 bg-white px-1.5 py-0.5 text-[10px] text-gray-600 hover:bg-gray-50">Export MD</button>
                    </div>
                  )}
                </div>
                {variantDetail.variant.triggers && (
                  <div className="flex flex-wrap gap-x-4 gap-y-0.5 text-[10px] text-gray-500">
                    {variantDetail.variant.triggers.dallas_tm_profile && <span><span className="font-medium text-gray-600">TM:</span> <code className="bg-gray-100 px-1 rounded">{variantDetail.variant.triggers.dallas_tm_profile}</code></span>}
                    {variantDetail.variant.triggers.dallas_config && <span><span className="font-medium text-gray-600">Config:</span> {variantDetail.variant.triggers.dallas_config}</span>}
                    {variantDetail.variant.triggers.sut_config && <span><span className="font-medium text-gray-600">SUT:</span> {variantDetail.variant.triggers.sut_config}</span>}
                  </div>
                )}
                {variantDetail.variant.notes && (
                  <div className="text-[10px] text-gray-500 italic mt-0.5">💡 {variantDetail.variant.notes}</div>
                )}
                {variantDetail.variant.evidence && (
                  <div className="text-[10px] text-slate-500">{variantDetail.variant.evidence.note}{variantDetail.variant.evidence.flow_ids.length ? ` Related flows: ${variantDetail.variant.evidence.flow_ids.join(', ')}` : ''}</div>
                )}
              </div>
            )}
            {/* Swimlane */}
            <div className="flex-1 min-h-0">
              {ieSearchResults ? (
                <div className="h-full overflow-y-auto px-4 py-3 space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-semibold text-gray-700">IE Search Results ({ieSearchResults.length})</span>
                    <button onClick={() => setIeSearchResults(null)} className="text-[10px] text-gray-400 hover:text-gray-600">✕ Close</button>
                  </div>
                  {ieSearchResults.map((r, i) => (
                    <div key={i} className="border border-gray-100 rounded-md p-2 text-[11px]">
                      <div className="font-medium text-gray-800">{r.ie_name} <span className="text-gray-400">({r.message_count} msgs)</span>
                        {r.binding && <span className={`ml-1 text-[9px] px-1 rounded ${r.binding.source_type === 'config' ? 'bg-emerald-100 text-emerald-700' : r.binding.source_type === 'runtime' ? 'bg-blue-100 text-blue-600' : 'bg-gray-100 text-gray-500'}`}>{r.binding.source_type}</span>}
                      </div>
                      {r.binding?.chain && (
                        <div className="mt-1 space-y-0.5">
                          <div className="text-emerald-700 bg-emerald-50 rounded px-1.5 py-0.5 inline-block">⇐ {r.binding.chain.lt_gui}</div>
                          {r.binding.chain.dallas_config && <div className="text-gray-500 font-mono text-[9px]">Dallas: {r.binding.chain.dallas_config}</div>}
                        </div>
                      )}
                      {r.binding && !r.binding.chain && r.binding.origin && (
                        <div className="mt-1 text-blue-600 text-[10px]">{r.binding.origin.slice(0, 80)}</div>
                      )}
                      <div className="mt-1 space-y-0.5">
                        {r.messages.slice(0, 3).map((m: any, j: number) => (
                          <div key={j} className="text-gray-500 flex items-center gap-1 flex-wrap">
                            <span className="font-mono text-[9px] bg-gray-100 rounded px-1">{m.protocol}</span>
                            <span>{m.direction}: {m.message}</span>
                          </div>
                        ))}
                        {r.messages.length > 3 && <div className="text-gray-400 text-[9px]">+{r.messages.length - 3} more</div>}
                      </div>
                    </div>
                  ))}
                </div>
              ) : (
                <Suspense fallback={<div className="flex h-full items-center justify-center text-sm text-gray-400">Loading...</div>}>
                  <LazyPreviewMode key={`${selectedVarProc}-${selectedVarId}`} steps={variantSteps} useInstanceLanes={false} />
                </Suspense>
              )}
            </div>
          </>
        ) : procedure ? (
          <>
            {/* Toolbar */}
            <div className="procedure-flow-toolbar flex items-center justify-between px-4 py-2 border-b border-gray-100 bg-gray-50/30 shrink-0">
              <div className="procedure-flow-heading min-w-0 flex items-center gap-2">
                <span className={clsx('rounded px-1.5 py-0.5 text-[10px] font-bold uppercase', procedure.family === '5gc' ? 'bg-blue-100 text-blue-600' : 'bg-amber-100 text-amber-600')}>{procedure.family}</span>
                <span className="text-sm font-semibold text-gray-900">{procedure.name}</span>
                {displayCounts.notes > 0 && <button ref={notesTriggerRef} type="button" aria-label={`Open notes for ${procedure.name}`} title="Procedure notes" aria-expanded={notesOpen} onClick={() => setNotesOpen(true)} className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded text-slate-500 hover:bg-slate-100 hover:text-slate-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500"><FileText className="h-4 w-4" aria-hidden="true" /></button>}
                <span className="text-[11px] text-gray-600">{procedure.spec_ref} · {displayCounts.messages} message{displayCounts.messages === 1 ? '' : 's'}{displayCounts.operations ? ` · ${displayCounts.operations} operation${displayCounts.operations === 1 ? '' : 's'}` : ''}{displayCounts.notes ? ` · ${displayCounts.notes} note${displayCounts.notes === 1 ? '' : 's'}` : ''}</span>
              </div>
              <div className="procedure-flow-actions flex items-center gap-2">
                <select aria-label="SUT overlay" value={selectedTopo} onChange={e => { setSelectedTopo(e.target.value); if (!e.target.value) setDallasOnly(false); }} className="rounded-md border border-gray-200 bg-white px-2 py-1 text-[11px] text-gray-600">
                  <option value="">No SUT overlay</option>
                  {topoOptions.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}
                </select>
                {selectedTopo && (
                  <label className="flex items-center gap-1 text-[11px] text-gray-600 cursor-pointer">
                    <input type="checkbox" checked={dallasOnly} onChange={e => setDallasOnly(e.target.checked)} className="rounded border-gray-300" />
                    Dallas only
                  </label>
                )}
                <button type="button" aria-pressed={showTopo} onClick={() => setShowTopo(!showTopo)} className={clsx('rounded-md border px-2 py-1 text-[11px] font-medium', showTopo ? 'border-emerald-300 bg-emerald-50 text-emerald-700' : 'border-gray-200 bg-white text-gray-500 hover:bg-gray-50')}>
                  <Network className="mr-1 inline-block h-3.5 w-3.5" />Topology
                </button>
                {onInsertToCase && (
                  <button onClick={() => { onInsertToCase(displaySteps, procedure.name); toast.success(`Added ${displayCounts.messages} messages${displayCounts.notes ? ` and ${displayCounts.notes} notes` : ''} to the current flow`); }} className="rounded-md border border-blue-200 bg-white px-2.5 py-1 text-[11px] font-semibold text-blue-700 hover:bg-blue-50">
                    Add to current flow
                  </button>
                )}
                <button onClick={() => {
                  const text = `${procedure.name} (${procedure.spec_ref || ''})\n${'-'.repeat(40)}\n` +
                    displaySteps.filter(s => s.type === 'message').map((s, i) =>
                      `${i+1}. [${s.protocol}] ${s.source} → ${s.target}: ${s.messageName.replace('⬤ ','')}`
                    ).join('\n');
                  navigator.clipboard.writeText(text);
                  toast.success('Copied to clipboard');
                }} className="rounded-md border border-gray-200 bg-white px-2.5 py-1 text-[11px] font-medium text-gray-600 hover:bg-gray-50">
                  Copy
                </button>
              </div>
            </div>
            {/* Topology panel (collapsible) */}
            {showTopo && (
              <div className="border-b border-gray-200 px-4 py-2 bg-gray-50">
                <TopologyView
                  services={ltTopos}
                  selectedService={selectedLtService}
                  selectedTemplate={activeLtTemplate?.id}
                  onSelectService={id => { setSelectedLtService(id); setSelectedLtTemplate(''); }}
                  onSelectTemplate={setSelectedLtTemplate}
                  loading={ltTopoLoading}
                  error={ltTopoError}
                  onReload={loadLtTopologies}
                />
              </div>
            )}
            {/* SUT info bar */}
            {selectedTopo && (() => {
              const topo = topologies.find(t => t.id === selectedTopo);
              if (!topo) return null;
              const sutSet = new Set(topo.sut_nodes);
              const simSet = new Set(topo.simulated_by_dallas);
              const boundary = previewSteps.filter(s => s.type === 'message' && ((sutSet.has(s.source) && simSet.has(s.target)) || (simSet.has(s.source) && sutSet.has(s.target))));
              const dallasTx = boundary.filter(s => s.type === 'message' && simSet.has(s.source)).length;
              const dallasRx = boundary.length - dallasTx;
              return (
                <div className="flex items-center gap-4 px-4 py-1.5 border-b border-blue-100 bg-blue-50/40 text-[11px]">
                  <span><span className="font-semibold text-blue-700">SUT:</span> {topo.sut_nodes.join(', ')}</span>
                  <span><span className="font-semibold text-gray-500">Dallas:</span> {topo.simulated_by_dallas.join(', ')}</span>
                  <span className="ml-auto text-blue-600 font-medium">⬤ {boundary.length} boundary ({dallasTx}↑ {dallasRx}↓) · {displaySteps.length} shown</span>
                </div>
              );
            })()}
            {/* Related procedures */}
            {procedure.related && procedure.related.length > 0 && (
              <div className="flex flex-wrap items-center gap-2 px-4 py-1 border-b border-gray-100 text-[10px]">
                <span className="text-gray-400">Related:</span>
                {procedure.related.map(rid => {
                  const rp = procedures.find(x => x.id === rid);
                  return rp ? (
                    <button key={rid} type="button" onClick={() => setSelectedId(rid)} className="rounded border border-gray-200 bg-white px-1.5 py-0.5 text-gray-600 hover:bg-blue-50 hover:border-blue-200 hover:text-blue-700">
                      {rp.name}
                    </button>
                  ) : null;
                })}
              </div>
            )}
            {/* Swimlane */}
            <div className="flex-1 min-h-0">
              <Suspense fallback={<div className="flex h-full items-center justify-center text-sm text-gray-400">Loading...</div>}>
                <LazyPreviewMode key={selectedId} steps={displaySteps} useInstanceLanes={false}
                  notesOpen={notesOpen} onNotesOpenChange={setNotesOpen} notesOwnerTitle={procedure.name} notesTriggerRef={notesTriggerRef} />
              </Suspense>
            </div>
          </>
        ) : (
          <div className="flex h-full flex-col items-center justify-center gap-2 p-4 text-sm text-slate-600">
            {procedureError ? <div role="alert" className="text-center text-red-700">
              <p>{procedureError}</p>
              <button type="button" onClick={() => setProcedureAttempt(attempt => attempt + 1)} className="mt-2 rounded border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50">Retry procedure loading</button>
            </div> : <p role="status">{selectedId ? 'Loading procedure…' : 'Select a procedure to view its signaling flow'}</p>}
          </div>
        )}
      </div>
      </>}
      </div>
    </div>
  );
}

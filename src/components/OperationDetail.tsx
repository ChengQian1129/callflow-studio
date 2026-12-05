import { useEffect, useState } from 'react';
import type { GenericStep, TestStep } from '../types/ie';
import { ArrowRight, ArrowUpRight } from 'lucide-react';
import IERenderer from './ie-renderer/IERenderer';
import { operationWaitSummary } from '../utils/operationPresentation';
import OperationSource from './OperationSource';

interface ProtectedOperationDetail {
  original_name?: string;
  source_interface?: string;
  command?: string;
  execution?: string;
  source_parameters?: unknown;
  vendor_operations?: Array<{ source_interface?: string; command?: string; execution?: string;
    checks?: { expected_enabled?: boolean; expected_patterns?: string[]; unexpected_enabled?: boolean; unexpected_patterns?: string[] };
    saved_result_parsers?: Array<{ result_key?: string; parser?: string }>; [key: string]: unknown }>;
  assertions?: unknown;
  [key: string]: unknown;
}

function sourceOperationBlock(detail: ProtectedOperationDetail) {
  const operations = Array.isArray(detail.vendor_operations) ? detail.vendor_operations : [];
  const formatSourceValue = (value: unknown) => typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  const renderedTopLevel = new Set(['original_name', 'source_interface', 'command', 'execution',
    'expected_result', 'unexpected_result', 'execution_result', 'result', 'source_parameters',
    'vendor_operations', 'assertions']);
  const additionalTopLevel = Object.entries(detail).filter(([key]) => !renderedTopLevel.has(key));
  const topLevelEntries = ([
    ['Interface', detail.source_interface],
    ['Command', detail.command],
    ['Execution', detail.execution],
    ['Expected result', detail.expected_result],
    ['Unexpected result', detail.unexpected_result],
    ['Execution result', detail.execution_result],
    ['Result', detail.result],
  ] as Array<[string, unknown]>).filter(([, value]) => value !== undefined && value !== null && value !== '');
  return <section className="operation-source-detail">
    <h3>Source operation</h3>
    {detail.original_name && <p><strong>Original step:</strong> {detail.original_name}</p>}
    {topLevelEntries.map(([label, value]) => <div key={label}>
      <p><strong>{label}</strong></p>
      {typeof value === 'string' && !value.includes('\n') ? <p>{value}</p>
        : <pre className="whitespace-pre-wrap rounded bg-slate-50 p-2 text-[11px]">{formatSourceValue(value)}</pre>}
    </div>)}
    {operations.map((operation, index) => <div key={index} className="space-y-2 border-t border-slate-100 pt-3 first:border-t-0 first:pt-0">
      {operation.source_interface && <p><strong>Interface:</strong> {operation.source_interface}</p>}
      {operation.command && <><p><strong>Command</strong></p><pre className="whitespace-pre-wrap rounded bg-slate-50 p-2 text-[11px]">{operation.command}</pre></>}
      {operation.execution && <p><strong>Execution:</strong> {operation.execution}</p>}
      {operation.checks?.expected_enabled !== undefined && <p><strong>Expected result check:</strong> {operation.checks.expected_enabled ? 'enabled' : 'disabled'}</p>}
      {operation.checks?.expected_patterns?.length ? <><p><strong>Expected result</strong></p><pre className="whitespace-pre-wrap rounded bg-slate-50 p-2 text-[11px]">{operation.checks.expected_patterns.join('\n')}</pre></> : null}
      {operation.checks?.unexpected_enabled !== undefined && <p><strong>Unexpected result check:</strong> {operation.checks.unexpected_enabled ? 'enabled' : 'disabled'}</p>}
      {operation.checks?.unexpected_patterns?.length ? <><p><strong>Unexpected result</strong></p><pre className="whitespace-pre-wrap rounded bg-slate-50 p-2 text-[11px]">{operation.checks.unexpected_patterns.join('\n')}</pre></> : null}
      {!!operation.saved_result_parsers?.length && <><p><strong>Saved result parsers</strong></p><pre className="whitespace-pre-wrap rounded bg-slate-50 p-2 text-[11px]">{JSON.stringify(operation.saved_result_parsers, null, 2)}</pre></>}
      {Object.entries(operation).filter(([key]) => !['source_interface', 'command', 'execution', 'checks', 'saved_result_parsers'].includes(key)).map(([key, value]) => <div key={key}>
        <p><strong>{key}</strong></p><pre className="whitespace-pre-wrap rounded bg-slate-50 p-2 text-[11px]">{formatSourceValue(value)}</pre>
      </div>)}
    </div>)}
    {detail.source_parameters !== undefined && <><p><strong>Source parameters</strong></p><pre className="whitespace-pre-wrap rounded bg-slate-50 p-2 text-[11px]">{JSON.stringify(detail.source_parameters, null, 2)}</pre></>}
    {detail.assertions !== undefined && <><p><strong>Source assertions</strong></p><pre className="whitespace-pre-wrap rounded bg-slate-50 p-2 text-[11px]">{JSON.stringify(detail.assertions, null, 2)}</pre></>}
    {additionalTopLevel.map(([key, value]) => <div key={key}>
      <p><strong>{key}</strong></p><pre className="whitespace-pre-wrap rounded bg-slate-50 p-2 text-[11px]">{formatSourceValue(value)}</pre>
    </div>)}
  </section>;
}

export default function OperationDetail({ step, steps, onSelect, onOpenSpec, compactRecordedDetails = false, sourceDetail }: {
  step: GenericStep;
  steps: TestStep[];
  onSelect: (id: string) => void;
  onOpenSpec: (url: string) => void;
  compactRecordedDetails?: boolean;
  sourceDetail?: { publicCaseId: string; token: string };
}) {
  const operation = step.operation;
  const [protectedRequest, setProtectedRequest] = useState<{ key: string; state: 'loading' | 'unavailable' | 'loaded'; detail?: ProtectedOperationDetail } | null>(null);
  const actionId = operation?.publicActionId;
  const requestKey = actionId && sourceDetail
    ? JSON.stringify([sourceDetail.publicCaseId, actionId, sourceDetail.token]) : null;
  useEffect(() => {
    if (!actionId || !sourceDetail || !requestKey) {
      setProtectedRequest(null);
      return;
    }
    const controller = new AbortController();
    setProtectedRequest({ key: requestKey, state: 'loading' });
    void fetch(`/api/cases/${encodeURIComponent(sourceDetail.publicCaseId)}/actions/${encodeURIComponent(actionId)}/source-detail`, {
      headers: { Authorization: 'Bearer ' + sourceDetail.token }, cache: 'no-store', signal: controller.signal,
    }).then(async response => response.ok ? response.json() : null).then(payload => {
      if (!controller.signal.aborted && payload && typeof payload.detail === 'object' && payload.detail) {
        setProtectedRequest({ key: requestKey, state: 'loaded', detail: payload.detail as ProtectedOperationDetail });
      } else if (!controller.signal.aborted) {
        setProtectedRequest({ key: requestKey, state: 'unavailable' });
      }
    }).catch(() => { if (!controller.signal.aborted) setProtectedRequest({ key: requestKey, state: 'unavailable' }); });
    return () => controller.abort();
  }, [actionId, requestKey, sourceDetail?.publicCaseId, sourceDetail?.token]);
  // A grant, Case, or selected action may change before the effect cleanup runs.
  // Never paint a previous request's source detail during that render.
  const currentRequest = protectedRequest?.key === requestKey ? protectedRequest : null;
  const related = (operation?.relatedStepIds || []).map(id => steps.find(item => item.id === id)).filter((item): item is TestStep => !!item);
  const provenance = operation?.provenance === 'standard' ? 'Standard' : operation?.provenance === 'implementation' ? 'Implementation' : 'Scenario';
  // Case reading uses the original parameters; generated audit copy is not UI.
  const origin = <div className="operation-detail-origin"><span>{provenance}</span></div>;
  const facts = <dl className="operation-detail-facts">
    <div><dt>Target</dt><dd>{operation?.target || 'Not specified'}</dd></div>
    <div><dt>Position</dt><dd>{operation?.phase === 'precondition' ? 'Precondition · before the flow' : 'In the flow'}</dd></div>
  </dl>;
  const payloadFlow = operation?.payloadFlow;
  const description = operation?.description && <section><h3>Description</h3><p>{operation.description}</p></section>;
  const showFacts = !compactRecordedDetails || Boolean(operation?.publicActionId);
  return <div className="operation-detail">
    {!compactRecordedDetails && origin}
    {showFacts && <>{facts}{description}</>}
    {payloadFlow && <section data-payload-flow-detail>
      <h3>Payload path · {payloadFlow.direction === 'UL' ? 'Uplink' : 'Downlink'} · {payloadFlow.packetCount} packets</h3>
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-sm" aria-label={`${payloadFlow.direction} payload path`}>
        {payloadFlow.path.map((node, index) => <span key={`${node}-${index}`} className="inline-flex min-w-0 items-center gap-2">
          {index > 0 && <ArrowRight aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-slate-400" />}
          <span className="break-words">{node}</span>
        </span>)}
      </div>
    </section>}
    {!!operation?.configuration?.length && <section><h3>Configuration</h3><div className="operation-configuration">{operation.configuration.map((entry, index) => <div key={index}><code>{entry.path || 'Unnamed setting'}</code>{entry.previousValue != null && <p className="operation-previous">Previous: <span>{entry.previousValue}</span></p>}<p>Target: <strong>{entry.value || 'Not specified'}</strong></p></div>)}</div></section>}
    {operation?.kind === 'wait' && <section><h3>Wait rule</h3><p>{operationWaitSummary(step)}</p>{operation.wait?.mode !== 'duration' && operation.wait?.timeoutSeconds == null && <p className="operation-muted">Timeout not specified.</p>}</section>}
    {operation?.effect && <section><h3>Effect</h3><p>{operation.effect}</p></section>}
    {!!related.length && <section><h3>Related steps</h3><div className="operation-related">{related.map(item => <button type="button" key={item.id} onClick={() => onSelect(item.id)}><span>{item.type === 'message' ? item.messageName : item.title}</span><ArrowUpRight aria-hidden="true" /></button>)}</div></section>}
    {operation?.source && <section><h3>{provenance} source</h3><div className="operation-source"><OperationSource source={operation.source} onOpenSpec={onOpenSpec} /></div></section>}
    {actionId && sourceDetail && currentRequest?.state === 'loading' && <p role="status" className="operation-muted">Loading operation details…</p>}
    {actionId && sourceDetail && currentRequest?.state === 'unavailable' && <p role="status" className="operation-muted">Operation details unavailable.</p>}
    {currentRequest?.state === 'loaded' && currentRequest.detail && sourceOperationBlock(currentRequest.detail)}
    {!!step.children?.length && <section><h3>Step parameters</h3><IERenderer data={step.children} readOnly detailView /></section>}
    {!operation && !step.children?.length && <p className="operation-muted">No action, configuration, or wait rule defined.</p>}
  </div>;
}

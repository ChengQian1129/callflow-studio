import { useId } from 'react';
import { ArrowRight, ChevronRight, RotateCcw } from 'lucide-react';
import type { RecordedScenario, RecordedScenarioSet, RecordedScene } from '../utils/publicCase';

export type RecordedScenarioSelection = {
  set: RecordedScenarioSet;
  active: RecordedScenario;
  scene?: RecordedScene;
  onChange: (id: string, currentStepId?: string) => void;
  onInspect?: (id: string, stepId: string, checkpointLabel?: string) => void;
  locateRequest?: { stepId: string; intent: 'scene' | 'branch' | 'inspect'; usedFallback?: boolean; checkpointLabel?: string };
};

export default function RecordedScenarioControls({ set, active, onChange, onLocate }: RecordedScenarioSelection & {
  onLocate: (stepId: string) => void;
}) {
  const prefix = useId();
  const unavailable = (group: 'condition' | 'failure') => {
    const choices = set.unavailable.filter(row => row.group === group);
    if (!choices.length) return null;
    return <details className="group mt-1">
      <summary className="flex min-h-7 cursor-pointer list-none items-center gap-1 rounded-sm text-xs font-medium text-slate-600 hover:text-slate-900 focus-visible:outline-blue-500 [&::-webkit-details-marker]:hidden">
        <ChevronRight aria-hidden="true" className="h-3 w-3 group-open:rotate-90" />
        {choices.length} unavailable {group === 'condition' ? 'conditions' : 'failures'}
      </summary>
      {choices.map((row, index) => {
    const reasonId = `${prefix}-${group}-${index}`;
    return <div key={reasonId} className="py-1 text-xs text-slate-600">
      <span role="checkbox" aria-checked="false" aria-disabled="true" aria-describedby={reasonId} tabIndex={0}
        className="flex items-center gap-2 rounded-sm py-0.5 font-medium focus-visible:outline-blue-500">
        <span aria-hidden="true" className="h-3 w-3 shrink-0 rounded-sm border border-slate-400 bg-slate-100" />{row.label}
      </span>
      <p id={reasonId} className="pl-5 text-slate-600">{row.reason}</p>
    </div>;
      })}
    </details>;
  };
  return <div className="space-y-3 px-3 py-3">
    <div className="flex items-end gap-2">
      <label className="min-w-0 flex-1 text-xs font-medium text-slate-700" htmlFor={`${prefix}-scenario`}>
        Scenario
        <select id={`${prefix}-scenario`} data-scenario-initial-focus value={active.id}
          onChange={event => onChange(event.currentTarget.value)}
          className="mt-1 block min-h-9 w-full rounded-md border border-slate-300 bg-white px-2 text-sm text-slate-900 focus-visible:outline-blue-500">
          {set.items.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
        </select>
      </label>
      <button type="button" title="Reset scenario" aria-label="Reset scenario" aria-disabled={active.id === set.defaultId}
        onClick={() => { if (active.id !== set.defaultId) onChange(set.defaultId); }}
        className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-md border border-slate-300 text-slate-700 hover:bg-slate-50 focus-visible:outline-blue-500 aria-disabled:opacity-50">
        <RotateCcw className="h-4 w-4" aria-hidden="true" />
      </button>
    </div>
    <section aria-labelledby={`${prefix}-conditions`} className="border-t border-slate-200 pt-2">
      <h4 id={`${prefix}-conditions`} className="text-xs font-semibold text-slate-900">Scenario conditions</h4>
      <dl className="my-1 grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)] gap-x-3 gap-y-0.5 text-xs leading-5">
        {active.conditions.map(row => <div className="contents" key={row.label}>
          <dt className="text-slate-600">{row.label}</dt><dd className="m-0 font-medium text-slate-800">{row.value}</dd>
        </div>)}
      </dl>
      {unavailable('condition')}
    </section>
    <fieldset className="min-w-0 border-0 p-0">
      <legend className="mb-1 w-full border-t border-slate-200 pt-2 text-xs font-semibold text-slate-900">Failure</legend>
      {set.items.map(item => <label key={item.id} className={`flex min-h-8 cursor-pointer items-center gap-2 rounded-md px-1.5 py-1 text-sm ${item.id === active.id ? 'bg-blue-50 font-medium text-blue-800' : 'text-slate-700 hover:bg-slate-50'}`}>
        <input type="radio" className="accent-blue-700" name={`${prefix}-failure`} checked={item.id === active.id}
          onChange={() => onChange(item.id)} />{item.failure}
      </label>)}
      {unavailable('failure')}
    </fieldset>
    <section aria-label="Observed outcome" className="space-y-1 border-t border-slate-200 pt-2 text-xs leading-5 text-slate-700">
      <p aria-live="polite"><strong className="font-semibold text-slate-900">Result:</strong> {active.result}</p>
      <p><strong className="font-semibold text-slate-900">Ending:</strong> {active.ending}</p>
      <div className="flex flex-wrap gap-x-3 gap-y-1">
        {[['Result message', active.resultStepId], ['Ending message', active.endingStepId]].map(([label, stepId]) =>
          <button type="button" key={label} onClick={() => onLocate(stepId)}
            className="inline-flex min-h-7 items-center gap-1 rounded-sm font-medium text-blue-700 hover:underline focus-visible:outline-blue-500">
            {label}<ArrowRight className="h-3 w-3" aria-hidden="true" />
          </button>)}
      </div>
    </section>
  </div>;
}

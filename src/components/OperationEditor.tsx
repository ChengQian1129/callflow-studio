import type { ReactNode } from 'react';
import type { GenericStep, StepOperation, TestStep } from '../types/ie';

const control = 'w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-sm text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-500/30';

function Field({ label, children, hint }: { label: string; children: ReactNode; hint?: string }) {
    return <label className="block space-y-1.5"><span className="text-xs font-medium text-slate-600">{label}</span>{children}{hint && <span className="block text-xs leading-relaxed text-slate-500">{hint}</span>}</label>;
}

/** Edits the scenario definition only; no operation is executed by this form. */
export default function OperationEditor({ step, steps = [], onChange }: { step: GenericStep; steps?: TestStep[]; onChange: (step: GenericStep) => void }) {
    const operation = step.operation;
    const patch = (update: Partial<StepOperation>) => onChange({ ...step, operation: { kind: 'action', ...operation, ...update } });
    const seconds = (value: string) => value === '' ? undefined : Number.isFinite(Number(value)) && Number(value) >= 0 ? Number(value) : undefined;
    if (!operation) return <div className="space-y-3">
        <Field label="Step name"><input className={control} value={step.title} onChange={event => onChange({ ...step, title: event.target.value })} /></Field>
        <button type="button" className="text-sm font-medium text-blue-700 hover:underline" onClick={() => patch({ phase: 'timeline', provenance: 'scenario' })}>Add action, configuration, or wait step</button>
    </div>;

    const wait = operation.wait ?? { mode: 'duration' as const };
    const patchWait = (update: Partial<NonNullable<StepOperation['wait']>>) => patch({ wait: { ...wait, ...update } });
    return <section className="space-y-5" aria-label="Operation definition">
        <Field label="Step name"><input className={control} value={step.title} onChange={event => onChange({ ...step, title: event.target.value })} /></Field>
        <div className="grid grid-cols-2 gap-3">
            <Field label="Step type"><select className={control} value={operation.kind} onChange={event => {
                const kind = event.target.value as StepOperation['kind'];
                patch({ kind, wait: kind === 'wait' ? { mode: 'duration' } : undefined, configuration: kind === 'configuration' ? [{ path: '', value: '' }] : undefined });
            }}>
                <option value="action">Action</option><option value="configuration">Configuration</option><option value="wait">Wait</option>
            </select></Field>
            <Field label="Phase"><select className={control} value={operation.phase ?? 'timeline'} onChange={event => patch({ phase: event.target.value as StepOperation['phase'] })}>
                <option value="timeline">In flow</option><option value="precondition">Precondition</option>
            </select></Field>
        </div>
        <Field label="Target"><input className={control} value={operation.target ?? ''} placeholder="e.g. SMF" onChange={event => patch({ target: event.target.value })} /></Field>
        <Field label="Description"><textarea rows={3} className={control} value={operation.description ?? ''} onChange={event => patch({ description: event.target.value })} /></Field>
        {operation.kind === 'configuration' && <fieldset className="space-y-3">
            <legend className="mb-2 text-xs font-semibold text-slate-700">Settings</legend>
            {(operation.configuration ?? []).map((entry, index) => <div key={index} className="space-y-2 border-b border-slate-200 pb-3">
                <Field label={`Setting path ${index + 1}`}><input className={control} value={entry.path} onChange={event => patch({ configuration: operation.configuration!.map((item, i) => i === index ? { ...item, path: event.target.value } : item) })} /></Field>
                <div className="grid grid-cols-2 gap-3">
                    <Field label="Previous value (optional)"><input className={control} value={entry.previousValue ?? ''} onChange={event => patch({ configuration: operation.configuration!.map((item, i) => i === index ? { ...item, previousValue: event.target.value } : item) })} /></Field>
                    <Field label="New value"><input className={control} value={entry.value} onChange={event => patch({ configuration: operation.configuration!.map((item, i) => i === index ? { ...item, value: event.target.value } : item) })} /></Field>
                </div>
                <button type="button" className="text-xs text-red-700 hover:underline" onClick={() => patch({ configuration: operation.configuration!.filter((_, i) => i !== index) })}>Remove setting {index + 1}</button>
            </div>)}
            <button type="button" className="text-xs font-medium text-blue-700 hover:underline" onClick={() => patch({ configuration: [...(operation.configuration ?? []), { path: '', value: '' }] })}>+ Add setting</button>
        </fieldset>}
        {operation.kind === 'wait' && <fieldset className="space-y-3">
            <legend className="mb-2 text-xs font-semibold text-slate-700">Wait condition</legend>
            <Field label="Wait type"><select className={control} value={wait.mode} onChange={event => patch({ wait: { mode: event.target.value as typeof wait.mode } })}>
                <option value="duration">Duration</option><option value="event">Event</option><option value="timer">Protocol timer</option>
            </select></Field>
            {wait.mode === 'duration' && <Field label="Duration (seconds)"><input type="number" min="0" step="any" className={control} value={wait.durationSeconds ?? ''} onChange={event => patchWait({ durationSeconds: seconds(event.target.value) })} /></Field>}
            {wait.mode === 'timer' && <Field label="Timer name"><input className={control} value={wait.timerName ?? ''} placeholder="e.g. T3512" onChange={event => patchWait({ timerName: event.target.value })} /></Field>}
            {wait.mode !== 'duration' && <>
                <Field label="End or trigger condition"><textarea rows={2} className={control} value={wait.condition ?? ''} placeholder={wait.mode === 'timer' ? 'e.g. UE timer T3512 expires' : 'e.g. Registration Accept received'} onChange={event => patchWait({ condition: event.target.value })} /></Field>
                <Field label="Timeout (seconds, optional)"><input type="number" min="0" step="any" className={control} value={wait.timeoutSeconds ?? ''} onChange={event => patchWait({ timeoutSeconds: seconds(event.target.value) })} /></Field>
            </>}
        </fieldset>}
        <Field label="Effect"><textarea rows={2} className={control} value={operation.effect ?? ''} placeholder="e.g. Applies after restart" onChange={event => patch({ effect: event.target.value })} /></Field>
        {steps.some(item => item.id !== step.id) && <fieldset>
            <legend className="mb-2 text-xs font-medium text-slate-600">Related messages and steps</legend>
            <div className="max-h-44 space-y-1 overflow-y-auto rounded-md border border-slate-200 p-2">
                {steps.filter(item => item.id !== step.id).map(item => <label key={item.id} className="flex items-start gap-2 rounded px-1 py-1.5 text-xs leading-relaxed text-slate-700 hover:bg-slate-50">
                    <input type="checkbox" className="mt-0.5 shrink-0" checked={operation.relatedStepIds?.includes(item.id) ?? false} onChange={event => patch({ relatedStepIds: event.target.checked ? [...(operation.relatedStepIds ?? []), item.id] : (operation.relatedStepIds ?? []).filter(id => id !== item.id) })} />
                    <span className="min-w-0 break-words">{item.stepNumber}. {item.type === 'message' ? item.messageName : item.title}</span>
                </label>)}
            </div>
        </fieldset>}
        <div className="border-t border-slate-200 pt-4 space-y-3">
            <Field label="Source type"><select className={control} value={operation.provenance ?? 'scenario'} onChange={event => patch({ provenance: event.target.value as StepOperation['provenance'] })}>
                <option value="scenario">Scenario</option><option value="implementation">Implementation or script</option><option value="standard">Standard</option>
            </select></Field>
            <Field label="Source and clause" hint="For a standard, include the version and clause. An implementation wait is not a standards requirement."><textarea rows={2} className={control} value={operation.source ?? ''} placeholder="e.g. script file and line, or 3GPP TS, version, and clause" onChange={event => patch({ source: event.target.value })} /></Field>
        </div>
    </section>;
}

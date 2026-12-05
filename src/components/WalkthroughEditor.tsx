import { useMemo, useState } from 'react';
import { ArrowDown, ArrowUp, Plus, RefreshCw, Trash2, Upload } from 'lucide-react';
import type { MessageStep, TestStep } from '../types/ie';
import { descriptionFieldOptions, messageDescriptionFields } from '../utils/descriptionFields';
import { flowNotes } from '../utils/flowContent';
import { resolveWalkthroughTarget, type Walkthrough, type WalkthroughStep, type WalkthroughTarget } from '../utils/walkthrough';

const input = 'w-full min-w-0 rounded border border-slate-300 bg-white px-2 py-1.5 text-xs text-slate-800';
const action = 'inline-flex min-h-8 shrink-0 items-center gap-1 rounded px-2 text-xs text-slate-700 hover:bg-slate-100 disabled:opacity-40';

function TargetPicker({ steps, value, label, onChange }: {
  steps: TestStep[];
  value?: WalkthroughTarget;
  label: string;
  onChange: (value?: WalkthroughTarget) => void;
}) {
  const messages = useMemo(() => steps.filter((step): step is MessageStep =>
    step.type === 'message' && !!step.capture?.captureId && step.isEnabled !== false), [steps]);
  const notes = useMemo(() => flowNotes(steps), [steps]);
  const current = value?.kind === 'note' ? `note:${value.noteId}` : value?.stepId ?? '';
  const message = messages.find(step => step.id === current);
  const group = message?.capture && resolveWalkthroughTarget({ steps }, {
    kind: 'group', captureId: message.capture.captureId, stepId: message.id,
  });
  const fields = useMemo(() => message ? descriptionFieldOptions(messageDescriptionFields(message)) : [], [message]);
  const focusAvailable = !value || !!resolveWalkthroughTarget({ steps }, value);
  return <div className="space-y-1">
    <select aria-label={label} className={input} value={current} onChange={event => {
      const selection = event.target.value;
      const target = messages.find(step => step.id === selection);
      if (target?.capture) onChange({ kind: 'message', captureId: target.capture.captureId, stepId: target.id });
      else if (selection.startsWith('note:')) onChange({ kind: 'note', noteId: selection.slice('note:'.length) });
      else onChange();
    }}>
      <option value="">Select a message or description</option>
      {current && !message && !notes.some(note => `note:${note.id}` === current) && <option value={current}>Unavailable target</option>}
      {messages.length > 0 && <optgroup label="Messages">{messages.map(step =>
        <option key={step.id} value={step.id}>{step.stepNumber}. {step.messageName} · {step.source} → {step.target}</option>)}</optgroup>}
      {notes.length > 0 && <optgroup label="Descriptions">{notes.map(note =>
        <option key={note.id} value={`note:${note.id}`}>{note.title}</option>)}</optgroup>}
    </select>
    {message?.capture && value && value.kind !== 'note' && (fields.length > 0 || group || value.kind !== 'message') && <select
      className={input} aria-label={`${label} field or group`}
      value={value.kind === 'field' ? JSON.stringify(value.path) : value.kind} onChange={event => {
        if (!message.capture) return;
        const selected = event.target.value;
        const identity = { captureId: message.capture.captureId, stepId: message.id };
        const field = fields.find(candidate => JSON.stringify(candidate.path) === selected);
        if (field) onChange({ kind: 'field', ...identity, path: field.path });
        else if (selected === 'message' || selected === 'group') onChange({ kind: selected, ...identity });
      }}>
      <option value="message">Entire message</option>
      {group?.kind === 'group' && <option value="group">{group.label}</option>}
      {value.kind === 'group' && !group && <option value="group">Unavailable group</option>}
      {value.kind === 'field' && !fields.some(field => JSON.stringify(field.path) === JSON.stringify(value.path)) &&
        <option value={JSON.stringify(value.path)}>Unavailable field</option>}
      {fields.map(field => <option key={JSON.stringify(field.path)} value={JSON.stringify(field.path)}>{field.label}</option>)}
    </select>}
    {!focusAvailable && <p role="status" className="text-xs text-slate-600">This target is unavailable in the current flow.</p>}
  </div>;
}

export default function WalkthroughEditor({ guides, steps, recordingId, edit, onImportProposal, onRebindSource }: {
  guides: Walkthrough[];
  steps: TestStep[];
  recordingId?: string;
  edit: (change: (current: Walkthrough[]) => Walkthrough[], coalesceKey?: string) => void;
  onImportProposal?: (file: File) => Promise<string | undefined>;
  onRebindSource?: () => Promise<string | undefined>;
}) {
  const [guideId, setGuideId] = useState('');
  const [stepId, setStepId] = useState('');
  const [importStatus, setImportStatus] = useState('');
  const [importing, setImporting] = useState(false);
  const guide = guides.find(item => item.id === guideId) ?? guides[0];
  const step = guide?.steps.find(item => item.id === stepId) ?? guide?.steps[0];
  const editGuide = (change: (current: Walkthrough) => Walkthrough, key?: string) =>
    edit(current => current.map(item => item.id === guide?.id ? change(item) : item), key);
  const editStep = (change: Partial<WalkthroughStep>, key?: string) =>
    editGuide(current => ({ ...current, steps: current.steps.map(item => item.id === step?.id
      ? { ...item, ...change } : item) }), key);
  const addGuide = () => {
    const id = crypto.randomUUID();
    setGuideId(id);
    edit(current => [...current, { version: 1, id, title: 'New walkthrough',
      ...(recordingId ? { recordingId } : {}), steps: [] }]);
  };
  const addStep = () => {
    const id = crypto.randomUUID();
    setStepId(id);
    editGuide(current => ({ ...current, steps: [...current.steps, { id, title: 'New step' }] }));
  };
  const moveStep = (delta: number) => editGuide(current => {
    const index = current.steps.findIndex(item => item.id === step?.id);
    if (index < 0 || index + delta < 0 || index + delta >= current.steps.length) return current;
    const next = [...current.steps];
    [next[index], next[index + delta]] = [next[index + delta], next[index]];
    return { ...current, steps: next };
  });
  const index = guide && step ? guide.steps.indexOf(step) : -1;
  return <section aria-label="Walkthrough editor" className="space-y-3">
    <div className="flex min-w-0 flex-wrap items-center gap-1">
      {guide && <select aria-label="Select walkthrough to edit" className={input} value={guide.id}
        onChange={event => { setGuideId(event.target.value); setStepId(''); }}>
        {guides.map(item => <option key={item.id} value={item.id}>{item.title || 'Untitled walkthrough'}</option>)}
      </select>}
      <button type="button" className={action} onClick={addGuide}><Plus size={14} aria-hidden="true" />New walkthrough</button>
      {onImportProposal && <label className={`${action} cursor-pointer focus-within:outline focus-within:outline-blue-700`}>
        <Upload size={14} aria-hidden="true" />Import AI draft
        <input className="sr-only" type="file" accept=".json,application/json" disabled={importing}
          onChange={async event => {
            const file = event.currentTarget.files?.[0];
            event.currentTarget.value = '';
            if (!file) return;
            setImportStatus('');
            setImporting(true);
            try {
              const id = await onImportProposal(file);
              if (id) { setGuideId(id); setStepId(''); }
            } catch (error) {
              setImportStatus(error instanceof Error ? error.message : 'Walkthrough draft could not be imported.');
            } finally {
              setImporting(false);
            }
          }} />
      </label>}
      {onRebindSource && <button type="button" className={action} disabled={importing} onClick={async () => {
        setImportStatus('');
        setImporting(true);
        try { setImportStatus(await onRebindSource() ?? ''); }
        catch (error) { setImportStatus(error instanceof Error ? error.message : 'Recording binding could not be checked.'); }
        finally { setImporting(false); }
      }}><RefreshCw size={14} aria-hidden="true" />Update recording binding</button>}
      {guide && <button type="button" className={action} aria-label="Delete walkthrough" title="Delete walkthrough"
        onClick={() => edit(current => current.filter(item => item.id !== guide.id))}><Trash2 size={14} /></button>}
    </div>
    {importStatus && <p role="status" className="text-xs text-slate-700">{importStatus}</p>}
    {guide && <>
      <label className="block space-y-1 text-xs text-slate-600">Walkthrough title
        <input className={input} value={guide.title} onChange={event => {
          const title = event.target.value;
          editGuide(current => ({ ...current, title }), `walkthrough:${guide.id}:title`);
        }} />
      </label>
      <div className="flex min-w-0 items-center gap-1">
        {step && <select aria-label="Select walkthrough step to edit" className={input} value={step.id}
          onChange={event => setStepId(event.target.value)}>
          {guide.steps.map((item, i) => <option key={item.id} value={item.id}>{i + 1}. {item.title || 'Untitled step'}</option>)}
        </select>}
        <button type="button" className={action} onClick={addStep}><Plus size={14} aria-hidden="true" />Add step</button>
        {step && <>
          <button type="button" className={action} aria-label="Move walkthrough step up" title="Move step up"
            disabled={index <= 0} onClick={() => moveStep(-1)}><ArrowUp size={14} /></button>
          <button type="button" className={action} aria-label="Move walkthrough step down" title="Move step down"
            disabled={index >= guide.steps.length - 1} onClick={() => moveStep(1)}><ArrowDown size={14} /></button>
          <button type="button" className={action} aria-label="Delete walkthrough step" title="Delete step"
            onClick={() => editGuide(current => ({ ...current, steps: current.steps.filter(item => item.id !== step.id) }))}>
            <Trash2 size={14} />
          </button>
        </>}
      </div>
      {step && <>
        <label className="block space-y-1 text-xs text-slate-600">Step title
          <input className={input} value={step.title} onChange={event => editStep({ title: event.target.value }, `walkthrough-step:${step.id}:title`)} />
        </label>
        <label className="block space-y-1 text-xs text-slate-600">Step explanation
          <textarea className={input} rows={3} value={step.text ?? ''} onChange={event => editStep({ text: event.target.value }, `walkthrough-step:${step.id}:text`)} />
        </label>
        <TargetPicker steps={steps} label="Walkthrough step focus" value={step.focus} onChange={focus => editStep({ focus })} />
        <div className="space-y-2 border-t border-slate-100 pt-2">
          {(step.related ?? []).map((target, i) => <TargetPicker key={i} steps={steps} label={`Related item ${i + 1}`}
            value={target} onChange={value => editStep({ related: step.related!.flatMap((item, j) => j !== i ? [item] : value ? [value] : []) })} />)}
          <TargetPicker steps={steps} label="Add related item" onChange={target => {
            if (target) editStep({ related: [...(step.related ?? []), target] });
          }} />
        </div>
      </>}
    </>}
  </section>;
}

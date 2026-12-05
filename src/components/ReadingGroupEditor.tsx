import { useState } from 'react';
import { ChevronDown } from 'lucide-react';
import type { MessageStep, TestStep } from '../types/ie';
import { flowNotes, flowSteps } from '../utils/flowContent';
import { authoredReadingGroup, readingGroupBlockingNote, readingGroupRun } from '../utils/previewMessageGroups';

type Props = {
  step: MessageStep;
  steps: TestStep[];
  onChange: (updated: MessageStep) => void;
  onSelectStep?: (id: string) => void;
};

function ReadingGroupFields({ step, steps, onChange }: Props) {
  const group = step.readingGroup;
  const [title, setTitle] = useState(typeof group?.title === 'string' ? group.title : '');
  const [end, setEnd] = useState(Array.isArray(group?.memberIds) ? group.memberIds.at(-1) ?? '' : '');
  const run = readingGroupRun(steps, step);
  const endIndex = run.findIndex(member => member.id === end);
  const timeline = flowSteps(steps);
  const firstNumber = timeline.findIndex(message => message.id === step.id) + 1;
  const lastOptions = run.slice(1);
  const invalid = group && !authoredReadingGroup(steps, step);
  const memberIds = endIndex > 0 ? run.slice(0, endIndex + 1).map(member => member.id) : [];
  const blockingNote = memberIds.length ? readingGroupBlockingNote(flowNotes(steps), memberIds) : undefined;
  const canSave = !!title.trim() && endIndex > 0 && !blockingNote;
  const control = 'block w-full rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-slate-800 focus-visible:outline-blue-600';
  const save = () => {
    if (!canSave) return;
    onChange({ ...step, readingGroup: { title: title.trim(), memberIds } });
  };

  return <div className="space-y-2.5 px-3 pb-3 text-xs">
    <p className="text-slate-600">Group consecutive messages from this recording. The group starts at message {firstNumber}. It only changes how Preview reads.</p>
    {invalid && <p role="status" className="text-amber-800">The saved members are no longer consecutive. Choose the last message again or remove the group.</p>}
    {blockingNote && <p role="status" className="text-amber-800">{blockingNote.title?.trim() ? `“${blockingNote.title.trim()}”` : 'A description'} needs its own position in the diagram. Choose a different group ending or leave these messages unfolded.</p>}
    <label className="block space-y-1">Group name
      <input className={control} value={title} maxLength={80} onChange={event => setTitle(event.target.value)} />
    </label>
    <label className="block space-y-1">Last message in group
      <select className={control} value={endIndex > 0 ? end : ''} onChange={event => setEnd(event.target.value)}>
        <option value="">Choose a message</option>
        {lastOptions.map((member, offset) => <option key={member.id} value={member.id}>{firstNumber + offset + 1}. {member.messageName}</option>)}
      </select>
    </label>
    <div className="flex flex-wrap items-center gap-3">
      <button type="button" disabled={!canSave} onClick={save}
        className="rounded-md bg-blue-600 px-2.5 py-1.5 font-medium text-white hover:bg-blue-700 focus-visible:outline-blue-600 disabled:opacity-50">{group ? 'Update group' : 'Create group'}</button>
      {group && <button type="button" onClick={() => onChange({ ...step, readingGroup: undefined })}
        className="rounded px-1 py-1 text-slate-600 hover:text-slate-900 focus-visible:outline-blue-600">Remove group</button>}
      {endIndex > 0 && <span className="text-slate-600">{endIndex + 1} messages · {firstNumber}–{firstNumber + endIndex}</span>}
    </div>
  </div>;
}

export default function ReadingGroupEditor(props: Props) {
  const { step, steps, onSelectStep } = props;
  const owner = !step.readingGroup ? steps.find(candidate => candidate.type === 'message' && candidate.readingGroup
    && authoredReadingGroup(steps, candidate)?.memberIds.includes(step.id)) : undefined;
  if (owner?.type === 'message') return onSelectStep ? <button type="button" onClick={() => onSelectStep(owner.id)}
    className="self-start rounded px-1 text-xs text-blue-700 hover:underline focus-visible:outline-blue-600">Edit group: {owner.readingGroup?.title}</button> : null;
  if (!step.readingGroup && readingGroupRun(steps, step).length < 2) return null;

  return <details className="description-disclosure" key={step.id}>
    <summary className="description-disclosure-summary flex cursor-pointer list-none items-center justify-between gap-2 rounded px-3 py-2 text-xs font-medium focus-visible:outline-blue-600 [&::-webkit-details-marker]:hidden">
      <span className="truncate">{typeof step.readingGroup?.title === 'string' ? step.readingGroup.title : 'Reading group'}</span>
      <ChevronDown className="description-disclosure-chevron h-3.5 w-3.5 shrink-0" aria-hidden="true" />
    </summary>
    <ReadingGroupFields key={JSON.stringify(step.readingGroup)} {...props} />
  </details>;
}

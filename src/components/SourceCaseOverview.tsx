import { useMemo, useRef, useState } from 'react';
import type { SourceCase } from '../utils/sourceCase';
import type { GenericStep } from '../types/ie';
import { FlowNotesReader } from './FlowDescription';

/** No timeline exists here: only reviewed source prose and unavailable choices. */
export default function SourceCaseOverview({ item }: { item: SourceCase }) {
  const [selectedNoteId, setSelectedNoteId] = useState(item.notes[0]?.id);
  const notesRef = useRef<HTMLElement>(null);
  const notes = useMemo<GenericStep[]>(() => item.notes.map((note, index) => ({
    id: note.id, type: 'generic', stepNumber: index + 1, title: note.title, children: [],
    annotation: { text: note.text, source: note.reference, documentOrder: index },
  })), [item]);
  return <div className="h-full min-h-0 min-w-0 flex-1 overflow-y-auto bg-white text-slate-700" aria-label="Source case overview">
    <div className="mx-auto max-w-6xl p-4 [overflow-wrap:anywhere]">
      <header className="border-b border-slate-200 pb-3">
        <h1 className="text-sm font-semibold text-slate-900">{item.title}</h1>
        <p className="mt-2 text-xs leading-5">{item.description}</p>
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <button type="button" disabled aria-describedby="source-recording-reason" className="rounded border border-slate-300 bg-slate-100 px-3 py-1.5 text-xs text-slate-600 disabled:cursor-not-allowed">View recorded flow</button>
          <p id="source-recording-reason" className="text-xs leading-5 text-slate-600">{item.reason}</p>
        </div>
      </header>
      <div className="grid min-w-0 gap-5 pt-4 md:grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)]">
        <div className="min-w-0 space-y-5">
          {(['condition', 'failure'] as const).map(axis => <section key={axis} aria-label={axis === 'condition' ? 'Scenario conditions' : 'Failure branches'}>
            <h2 className="border-b border-slate-100 pb-2 text-xs font-semibold text-slate-800">{axis === 'condition' ? 'Scenario conditions' : 'Failure branches'}</h2>
            <ul className="divide-y divide-slate-100">{item.choices.filter(choice => choice.axis === axis).map(choice => <li key={choice.id} className="py-3">
              <label className="flex items-start gap-2 text-xs text-slate-600">
                <input type="checkbox" disabled aria-describedby={`reason-${choice.id}`} className="mt-0.5 shrink-0" />
                <span className="min-w-0 leading-5">{choice.label}</span>
              </label>
              <p id={`reason-${choice.id}`} className="ml-5 mt-1 text-xs leading-5 text-slate-600">{choice.reason}</p>
              {choice.noteIds.length > 0 && <button type="button" onClick={() => {
                setSelectedNoteId(choice.noteIds[0]);
                notesRef.current?.focus();
              }} className="ml-5 mt-1 rounded text-xs text-blue-700 hover:underline focus-visible:outline-blue-500">Read source explanation</button>}
            </li>)}</ul>
          </section>)}
          <p className="text-xs leading-5 text-slate-600">No recording selected. Unchecked options do not describe an observed network configuration.</p>
        </div>
        <section ref={notesRef} tabIndex={-1} aria-label="Visio source descriptions" className="min-w-0 focus-visible:outline-blue-500 md:border-l md:border-slate-200 md:pl-5">
          <p className="mb-3 text-xs leading-5 text-slate-600">Source descriptions · partial import ({item.coverage.imported} of {item.coverage.inventoried} candidate text shapes). Original wording and qualifications are retained. These are source notes, not protocol Truth.</p>
          <FlowNotesReader key={item.id} steps={notes} ownerTitle="Flow notes" selectedNoteId={selectedNoteId} onSelectNote={setSelectedNoteId} />
        </section>
      </div>
    </div>
  </div>;
}

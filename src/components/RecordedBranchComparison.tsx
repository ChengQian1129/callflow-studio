import { ArrowUpRight, Check, ChevronDown, GitFork, X } from 'lucide-react';
import { useCallback, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import type { RecordedScenarioSelection } from './RecordedScenarioControls';

type Comparison = NonNullable<RecordedScenarioSelection['set']['comparison']>;
type Checkpoint = Comparison['checkpoints'][number];
type BranchProps = Pick<RecordedScenarioSelection, 'set' | 'active'>;

export function RecordedBranchSummary({ set, active, onChoose, onCompare }: BranchProps & {
  onChoose: (id: string) => void;
  onCompare: (trigger: HTMLButtonElement) => void;
}) {
  const summaryId = useId();
  return <section aria-label="Recorded branches" title={set.comparison?.context} className="flex-none border-b border-slate-200 bg-white">
    <div className="grid max-h-56 grid-cols-2 overflow-y-auto">
    {set.items.map((scenario, index) => {
      const selected = scenario.id === active.id;
      return <button type="button" key={scenario.id} aria-pressed={selected}
        aria-label={scenario.label} aria-describedby={`branch-summary-${summaryId}-${index}`} onClick={() => onChoose(scenario.id)}
        className={`flex min-w-0 flex-col items-start border-b-2 px-2.5 py-2 text-left leading-snug [overflow-wrap:anywhere] odd:border-r odd:border-r-slate-200 focus-visible:outline focus-visible:-outline-offset-2 focus-visible:outline-blue-700 ${selected ? 'border-b-blue-700 bg-blue-50/60' : 'border-b-transparent hover:bg-slate-50'}`}>
        <span className={`block text-xs font-medium ${selected ? 'text-blue-700' : 'text-slate-600'}`}>{scenario.label}</span>
        <span id={`branch-summary-${summaryId}-${index}`} className="mt-0.5 block">
          <span className="block text-[13px] font-semibold text-slate-900">{scenario.result}</span>
          <span className="block text-xs text-slate-600">{scenario.ending}</span>
        </span>
      </button>;
    })}
    </div>
    <button type="button" onClick={event => onCompare(event.currentTarget)}
      className="flex min-h-8 items-center gap-1 px-2.5 text-xs font-medium text-blue-700 hover:underline focus-visible:outline-blue-700">
      <GitFork className="h-3.5 w-3.5" aria-hidden="true" />Compare recorded messages
    </button>
  </section>;
}

export function RecordedBranchSelector({ set, active, decision, checkpoint, notes, onChoose, onReadNote, onCompare }: BranchProps & {
  decision: string;
  checkpoint: Checkpoint;
  notes: ReadonlyArray<{ id: string; title: string }>;
  onChoose: (id: string) => void;
  onReadNote: (id: string, trigger: HTMLButtonElement) => void;
  onCompare: (trigger: HTMLButtonElement) => void;
}) {
  const menuId = useId();
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const decisionIndex = set.comparison?.checkpoints.indexOf(checkpoint) ?? -1;
  const prior = decisionIndex > 0 ? set.comparison?.checkpoints[decisionIndex - 1] : undefined;
  const close = useCallback((restoreFocus: boolean) => {
    if (restoreFocus) trigger.current?.focus({ preventScroll: true });
    else if (document.activeElement instanceof HTMLElement && panel.current?.contains(document.activeElement)) {
      document.activeElement.blur();
    }
    setOpen(false);
  }, []);

  useLayoutEffect(() => {
    const anchor = trigger.current;
    const surface = panel.current;
    if (!open || !anchor || !surface) return;
    const canvas = anchor.closest('.callflow-diagram-scroll');
    const place = () => {
      const rect = anchor.getBoundingClientRect();
      const clip = canvas?.getBoundingClientRect();
      const { innerWidth, innerHeight } = window;
      if (rect.bottom <= Math.max(0, clip?.top ?? 0) || rect.top >= Math.min(innerHeight, clip?.bottom ?? innerHeight)
        || rect.right <= Math.max(0, clip?.left ?? 0) || rect.left >= Math.min(innerWidth, clip?.right ?? innerWidth)) {
        close(false);
        return false;
      }
      const edge = 8;
      const gap = 6;
      const height = Math.min(384, surface.scrollHeight + surface.offsetHeight - surface.clientHeight);
      const above = Math.max(0, rect.top - gap - edge);
      const below = Math.max(0, innerHeight - rect.bottom - gap - edge);
      const flip = below < height && above > below;
      const available = flip ? above : below;
      surface.dataset.side = flip ? 'above' : 'below';
      surface.style.left = `${Math.max(edge, Math.min(rect.left, innerWidth - surface.offsetWidth - edge))}px`;
      surface.style.top = `${flip ? rect.top - gap - Math.min(height, available) : rect.bottom + gap}px`;
      surface.style.maxHeight = `${Math.min(height, available)}px`;
      return true;
    };
    if (!place()) return;
    const focusFrame = window.requestAnimationFrame(() => {
      if (!surface.contains(document.activeElement)) surface.querySelector<HTMLButtonElement>('[aria-checked="true"]')?.focus();
    });
    const dismiss = (event: PointerEvent) => {
      if (event.target instanceof Node && !surface.contains(event.target) && !anchor.contains(event.target)) close(false);
    };
    const followScroll = (event: Event) => { if (event.target !== surface) place(); };
    const observer = typeof ResizeObserver === 'undefined' || !canvas ? null : new ResizeObserver(place);
    if (canvas) observer?.observe(canvas);
    document.addEventListener('pointerdown', dismiss);
    window.addEventListener('resize', place);
    window.addEventListener('scroll', followScroll, true);
    return () => {
      window.cancelAnimationFrame(focusFrame);
      observer?.disconnect();
      document.removeEventListener('pointerdown', dismiss);
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', followScroll, true);
    };
  }, [open, close]);

  const navigate = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close(true);
    } else if (event.key === 'Tab') {
      close(true);
    } else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
      event.preventDefault();
      event.stopPropagation();
      const choices = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"], [role="menuitem"]')];
      const index = choices.indexOf(document.activeElement as HTMLButtonElement);
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? choices.length - 1
        : (index + (event.key === 'ArrowDown' ? 1 : -1) + choices.length) % choices.length;
      choices[next]?.focus();
    }
  };

  return <section aria-label="Recorded branches" className="min-w-0 max-w-full" title={set.comparison?.context}>
    <button ref={trigger} type="button" aria-label={`Switch branch: ${active.label}`} aria-haspopup="menu"
      aria-expanded={open} aria-controls={menuId} onClick={() => open ? close(true) : setOpen(true)}
      onKeyDown={event => {
        if (open && event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          close(true);
          return;
        }
        if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
        event.preventDefault();
        event.stopPropagation();
        setOpen(true);
      }}
      className="preview-branch-trigger pointer-events-auto inline-flex min-h-8 max-w-full items-center gap-1.5 rounded-full border border-slate-300 bg-white px-2.5 py-1 text-left text-xs font-medium leading-4 text-slate-700 transition-colors hover:border-slate-400 hover:bg-slate-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-700 aria-expanded:border-slate-400 aria-expanded:bg-slate-100 motion-reduce:transition-none">
      <GitFork className="h-3.5 w-3.5 shrink-0 text-slate-500" aria-hidden="true" />
      <span className="min-w-0 [overflow-wrap:anywhere]">{active.label}</span>
      <ChevronDown className={`h-3 w-3 shrink-0 text-slate-600 transition-transform duration-150 motion-reduce:transition-none ${open ? 'rotate-180' : ''}`} aria-hidden="true" />
    </button>
    {createPortal(<div ref={panel} className="preview-branch-menu overflow-y-auto overscroll-contain rounded-lg border border-slate-200 bg-white p-1 shadow-lg shadow-slate-900/10"
      data-open={open} aria-hidden={!open} onBlur={event => {
        if (event.relatedTarget && event.relatedTarget !== trigger.current && !event.currentTarget.contains(event.relatedTarget)) setOpen(false);
      }}>
      <div id={`${menuId}-label`} className="px-2.5 pb-1 pt-1.5 text-xs font-medium text-slate-600">{decision}</div>
      <div id={menuId} role="menu" aria-labelledby={`${menuId}-label`} onKeyDown={navigate} className="grid gap-0.5">
        {set.items.map((scenario, index) => {
          const selected = scenario.id === active.id;
          const detailId = `${menuId}-detail-${index}`;
          const reply = checkpoint.readings[scenario.id];
          return <button key={scenario.id} type="button" role="menuitemradio" tabIndex={-1} aria-checked={selected}
            aria-label={scenario.label} aria-describedby={detailId} onClick={() => { close(true); onChoose(scenario.id); }}
            className={`grid w-full grid-cols-[minmax(0,1fr)_1rem] gap-x-2 rounded-md px-2.5 py-2 text-left text-xs leading-4 text-slate-700 [overflow-wrap:anywhere] focus-visible:bg-slate-100 focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-blue-700 ${selected ? 'bg-blue-50/70 hover:bg-blue-50' : 'hover:bg-slate-50'}`}>
            <span className="text-[13px] font-semibold text-slate-900">{scenario.label}</span>
            {selected && <Check className="col-start-2 row-start-1 h-4 w-4 text-blue-700" aria-hidden="true" />}
            <span id={detailId} className="col-span-2 mt-0.5 block">
              {prior && <span className="block text-slate-600">{prior.label}: {prior.readings[scenario.id].value}</span>}
              <span className="block text-slate-600">{checkpoint.label}: {reply.value}{reply.detail ? ` · ${reply.detail}` : ''}</span>
              <span className="mt-1 block font-medium text-slate-900">{scenario.result}</span>
              <span className="block text-slate-600">{scenario.ending}</span>
            </span>
          </button>;
        })}
        <div role="group" aria-label="Branch evidence" className="mt-1 border-t border-slate-200 pt-1">
          <button type="button" role="menuitem" tabIndex={-1} onClick={() => {
            close(true);
            if (trigger.current) onCompare(trigger.current);
          }} className="w-full rounded px-2.5 py-1.5 text-left text-xs font-medium text-blue-700 hover:bg-slate-50 focus-visible:outline focus-visible:-outline-offset-2 focus-visible:outline-blue-700">
            Compare recorded messages
          </button>
          {notes.map(note => <button key={note.id} type="button" role="menuitem" tabIndex={-1} onClick={() => {
            close(true);
            if (trigger.current) onReadNote(note.id, trigger.current);
          }} className="w-full rounded px-2.5 py-1.5 text-left text-xs leading-4 text-slate-700 hover:bg-slate-50 focus-visible:outline focus-visible:-outline-offset-2 focus-visible:outline-blue-700">
            {note.title}
          </button>)}
        </div>
      </div>
    </div>, document.body)}
  </section>;
}

export default function RecordedBranchComparison({ set, active, checkpoint, headingRef, onCheckpoint, onInspect, onClose }: BranchProps & {
  checkpoint: Checkpoint;
  headingRef: RefObject<HTMLHeadingElement>;
  onCheckpoint: (checkpoint: Checkpoint) => void;
  onInspect: (scenarioId: string, stepId: string) => void;
  onClose: () => void;
}) {
  return <>
    <div className="flex flex-none items-start justify-between gap-2 border-b border-slate-100 bg-white px-6 py-5">
      <div>
        <p className="text-xs font-medium text-slate-600">Recorded comparison</p>
        <h2 ref={headingRef} tabIndex={-1} aria-label={`Compare recorded branches: ${checkpoint.label}`} className="mt-1 text-lg font-bold leading-tight text-slate-900">{checkpoint.label}</h2>
      </div>
      <button type="button" aria-label="Close comparison" title="Close comparison" onClick={onClose}
        className="rounded p-2 text-slate-600 hover:bg-slate-100 focus-visible:outline-blue-700"><X className="h-4 w-4" aria-hidden="true" /></button>
    </div>
    <div className="preview-detail-scroll min-h-0 flex-1 overflow-y-auto custom-scrollbar p-6">
      <section aria-label={`${checkpoint.label} comparison`} className="grid divide-y divide-slate-200 border-y border-slate-200 min-[801px]:grid-cols-2 min-[801px]:divide-x min-[801px]:divide-y-0">
        {set.items.map(scenario => {
          const reading = checkpoint.readings[scenario.id];
          const action = scenario.id === active.id ? 'Show message' : `Open ${scenario.label} recording`;
          return <button type="button" key={scenario.id} onClick={() => onInspect(scenario.id, reading.stepId)}
            aria-label={`${action}: ${checkpoint.label}, ${reading.value}${reading.detail ? `, ${reading.detail}` : ''}`}
            className="group flex min-w-0 flex-col items-start gap-1 px-3 py-3 text-left text-xs [overflow-wrap:anywhere] hover:bg-slate-50 focus-visible:outline focus-visible:-outline-offset-2 focus-visible:outline-blue-700">
            <span className={`font-medium ${scenario.id === active.id ? 'text-blue-700' : 'text-slate-600'}`}>
              {scenario.label}
            </span>
            <span className="text-sm font-semibold text-slate-900">{reading.value}</span>
            {reading.detail && <span className="text-slate-600">{reading.detail}</span>}
            <span className="mt-1 inline-flex items-center gap-1 font-medium text-blue-700 group-hover:underline">{action}<ArrowUpRight className="h-3 w-3 shrink-0" aria-hidden="true" /></span>
          </button>;
        })}
      </section>
      <nav aria-label="Comparison checkpoints" className="mt-3 flex flex-wrap gap-x-3 gap-y-1 text-xs">
        {set.comparison?.checkpoints.map(point => <button key={point.label} type="button" aria-pressed={point === checkpoint}
          onClick={() => onCheckpoint(point)} className={`border-b-2 py-1.5 font-medium focus-visible:outline-blue-700 ${point === checkpoint ? 'border-blue-700 text-blue-700' : 'border-transparent text-slate-600 hover:text-slate-900'}`}>
          {point.label}
        </button>)}
      </nav>
    </div>
  </>;
}

import { ChevronLeft, ChevronRight, ListChecks, Link2, Undo2, X } from 'lucide-react';
import type { ResolvedWalkthroughTarget, Walkthrough, WalkthroughStep } from '../utils/walkthrough';

export type WalkthroughSelection = { id: string; stepId: string };

export type WalkthroughPage = {
  step: WalkthroughStep;
  focus?: ResolvedWalkthroughTarget;
  related: Array<ResolvedWalkthroughTarget | undefined>;
};

export type WalkthroughReadingEntry =
  | { noteId: string; revision: number }
  | { stepId: string; revision: number; inspect: boolean; fieldPath?: string[]; groupId?: string; revealFlow?: boolean };

export function walkthroughReadingEntry(target: ResolvedWalkthroughTarget, inspect: boolean, revision: number): WalkthroughReadingEntry {
  if (target.kind === 'note') return { noteId: target.note.id, revision };
  return {
    stepId: target.message.id,
    revision,
    inspect,
    ...(target.kind === 'group' ? { groupId: `reading:${target.message.id}` } : {}),
    fieldPath: target.kind === 'field' && inspect ? target.path : undefined,
    revealFlow: !inspect || target.kind === 'group',
  };
}

export function targetLabel(target: ResolvedWalkthroughTarget): string {
  if (target.kind === 'note') return target.note.title;
  if (target.kind === 'field' || target.kind === 'group') return target.label;
  const { messageName, source, target: receiver } = target.message;
  return `${messageName} · ${source} → ${receiver}`;
}

const iconButton = 'inline-flex h-8 w-8 shrink-0 items-center justify-center rounded text-slate-700 hover:bg-slate-100 focus-visible:outline-blue-700 disabled:opacity-40';

export default function WalkthroughPlayer({ guides, guide, page, onStart, onStep, onClose, onInspect, onReturn, onShare }: {
  guides: readonly Walkthrough[];
  guide?: Walkthrough;
  page?: WalkthroughPage;
  onStart: (guideId: string) => void;
  onStep: (stepId: string) => void;
  onClose: () => void;
  onInspect: (target: ResolvedWalkthroughTarget) => void;
  onReturn?: () => void;
  onShare?: () => void;
}) {
  if (!guide || !page) {
    if (!guides.length) return null;
    return <div className="flex min-w-0 shrink-0 items-center gap-2 border-b border-slate-200 bg-white px-3 py-1 text-xs">
      <ListChecks size={15} className="text-slate-600" aria-hidden="true" />
      {guides.length === 1
        ? <button type="button" data-walkthrough-launch className="min-h-8 break-words text-left text-blue-700 hover:underline"
            onClick={() => onStart(guides[0].id)}>Walkthrough · {guides[0].title}</button>
        : <select data-walkthrough-launch aria-label="Start walkthrough" className="min-h-8 min-w-0 max-w-full rounded border border-slate-200 bg-white px-2"
            value="" onChange={event => onStart(event.target.value)}>
            <option value="" disabled>Walkthroughs</option>
            {guides.map(item => <option key={item.id} value={item.id}>{item.title}</option>)}
          </select>}
    </div>;
  }
  const index = guide.steps.findIndex(step => step.id === page.step.id);
  const links = [page.focus, ...page.related];
  return <section aria-label={guide.title} className="shrink-0 border-b border-slate-200 bg-white px-3 py-1 text-xs">
    <div className="flex min-w-0 items-center gap-1">
      <button type="button" aria-label="Previous walkthrough step" title="Previous step" className={iconButton}
        disabled={index <= 0} onClick={() => onStep(guide.steps[index - 1].id)}><ChevronLeft size={16} /></button>
      <select aria-label="Walkthrough step" className="h-8 min-w-0 flex-1 rounded border border-slate-200 bg-white px-2 text-slate-900"
        value={page.step.id} onChange={event => onStep(event.target.value)}>
        {guide.steps.map((step, i) => <option key={step.id} value={step.id}>{i + 1} / {guide.steps.length} · {step.title}</option>)}
      </select>
      <button type="button" aria-label="Next walkthrough step" title="Next step" className={iconButton}
        disabled={index >= guide.steps.length - 1} onClick={() => onStep(guide.steps[index + 1].id)}><ChevronRight size={16} /></button>
      {onShare && <button type="button" aria-label="Copy walkthrough step link" title="Copy step link" className={iconButton} onClick={onShare}><Link2 size={15} /></button>}
      <button type="button" aria-label="Exit walkthrough" title="Exit walkthrough" className={iconButton} onClick={onClose}><X size={15} /></button>
    </div>
    <div className="max-h-24 overflow-y-auto pb-1">
      {page.step.text && <p className="py-1 leading-5 text-slate-700 [overflow-wrap:anywhere]">{page.step.text}</p>}
      <div className="flex flex-wrap gap-x-4 gap-y-1">
        {onReturn && <button type="button" className="inline-flex min-h-7 items-center gap-1 text-blue-700 hover:underline" onClick={onReturn}>
          <Undo2 size={14} aria-hidden="true" />Return to step focus
        </button>}
        {links.map((target, i) => target
          ? <button key={i} type="button" className="min-h-7 text-left text-blue-700 hover:underline [overflow-wrap:anywhere]"
              onClick={() => onInspect(target)}>{targetLabel(target)}</button>
          : <span key={i} role="status" className="py-1 text-slate-600">{i === 0 ? 'Step target unavailable' : 'Related item unavailable'}</span>)}
      </div>
    </div>
  </section>;
}

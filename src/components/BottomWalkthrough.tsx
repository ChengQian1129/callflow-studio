import { ArrowLeft, ArrowRight, ChevronLeft, Crosshair, Link2, List, PanelRightOpen, X } from 'lucide-react';
import { useLayoutEffect, useRef, type ComponentProps, type RefObject } from 'react';
import type WalkthroughPlayer from './WalkthroughPlayer';
import { targetLabel } from './WalkthroughPlayer';

type Props = Pick<ComponentProps<typeof WalkthroughPlayer>, 'guide' | 'page' | 'onStep' | 'onClose' | 'onInspect' | 'onReturn' | 'onShare'>
  & { inspecting: boolean; draft?: boolean; menuRef: RefObject<HTMLElement> };

const icon = 'grid size-9 shrink-0 place-items-center rounded text-slate-700 hover:bg-slate-100 focus-visible:outline-blue-600 disabled:opacity-35';
const action = 'inline-flex min-h-9 min-w-0 items-center gap-1.5 rounded px-2 text-xs font-medium text-blue-700 hover:bg-blue-50 focus-visible:outline-blue-600';
const primary = 'inline-flex min-h-9 min-w-0 items-center gap-1.5 rounded bg-blue-700 px-2.5 text-left text-xs font-semibold text-white hover:bg-blue-800 focus-visible:outline-blue-600';

export default function BottomWalkthrough({ guide, page, inspecting, draft, menuRef, onStep, onClose, onInspect, onReturn, onShare }: Props) {
  const fieldButton = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef(false);
  useLayoutEffect(() => {
    if (!inspecting && returnFocus.current) {
      returnFocus.current = false;
      const frame = requestAnimationFrame(() => {
        (fieldButton.current ?? menuRef.current)?.focus({ preventScroll: true });
      });
      return () => cancelAnimationFrame(frame);
    }
  }, [inspecting, menuRef]);
  if (!guide || !page) return null;
  const index = guide.steps.indexOf(page.step);
  const related = [page.focus, ...page.related].filter(target => target !== undefined);
  const field = page.focus ? related.find(target => target.kind === 'field') : undefined;
  const missingRelated = page.related.some(target => !target);
  const fieldName = field?.label.split(':', 1)[0];
  const last = index === guide.steps.length - 1;
  const nextLabel = last ? 'Finish walkthrough' : 'Next walkthrough step';
  const hasEvidenceAction = (inspecting && onReturn) || field;

  return <section aria-label={guide.title} data-bottom-walkthrough
    className="relative z-20 shrink-0 border-t border-blue-200 bg-slate-50 pb-[env(safe-area-inset-bottom)] has-[details[open]]:z-[47]">
    <div className="flex h-0.5 gap-px bg-white" aria-hidden="true">
      {guide.steps.map((step, i) => <span key={step.id} className={`flex-1 ${i < index ? 'bg-blue-300' : i === index ? 'bg-blue-700' : 'bg-slate-200'}`} />)}
    </div>
    <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-4 gap-y-1 px-3 py-2 sm:px-4">
      <div className="min-w-0 flex-[1_1_20rem] text-slate-900" aria-live="polite">
        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
          <span className="whitespace-nowrap text-xs font-semibold tabular-nums text-blue-800">{index + 1} / {guide.steps.length}</span>
          <h2 className="break-words text-sm font-semibold leading-tight">{page.step.title}</h2>
          {draft && <span className="text-xs text-slate-600">AI draft</span>}
        </div>
        {page.focus && page.step.text && <p className="mt-0.5 max-w-3xl break-words text-xs leading-4 text-slate-700" data-walkthrough-summary>{page.step.text}</p>}
        {!page.focus ? <p role="status" className="mt-0.5 text-xs text-slate-700">Primary evidence is unavailable for this step.</p>
          : missingRelated && <p role="status" className="mt-0.5 text-xs text-slate-700">Some related evidence is unavailable.</p>}
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-x-1 gap-y-0.5">
        {inspecting && onReturn
          ? <button type="button" className={primary} aria-label="Return to step focus" onClick={event => {
              returnFocus.current = event.detail === 0 || event.currentTarget === document.activeElement;
              onReturn();
            }}>
              <ArrowLeft size={15} aria-hidden="true" /> Back to step
            </button>
          : field && <button ref={fieldButton} type="button" className={primary} aria-label={`Inspect ${fieldName}`} onClick={() => onInspect(field)}>
              <span className="hidden sm:inline">Inspect</span>{fieldName}<PanelRightOpen size={15} aria-hidden="true" />
            </button>}
        <details key={page.step.id}>
          <summary ref={menuRef} className={`${icon} cursor-pointer list-none`} aria-label="Steps and evidence" title="Steps and evidence">
            <List size={17} aria-hidden="true" />
          </summary>
          <div className="absolute inset-x-2 bottom-full mb-2 max-h-[min(52vh,25rem)] max-w-lg overflow-y-auto rounded-md border border-slate-200 bg-white p-3 shadow-md sm:left-auto sm:right-4 sm:w-[28rem]">
            <h3 className="mb-1 text-xs font-semibold text-slate-900">Evidence for this step</h3>
            {related.length ? <ul className="border-b border-slate-200 pb-2">
              {related.map((target, i) => <li key={i}><button type="button" className={action} onClick={event => {
                event.currentTarget.closest('details')?.removeAttribute('open');
                onInspect(target);
              }}>{targetLabel(target)}</button></li>)}
            </ul> : <p className="text-sm text-slate-600">No evidence available for this step.</p>}
            <label className="mt-2 flex items-center gap-2 text-xs text-slate-700">
              Step
              <select aria-label="Walkthrough step" className="min-h-9 min-w-0 flex-1 rounded border border-slate-300 bg-white px-1.5"
                value={page.step.id} onChange={event => onStep(event.target.value)}>
                {guide.steps.map((step, i) => <option key={step.id} value={step.id}>{i + 1} · {step.title}</option>)}
              </select>
            </label>
            <div className="mt-1 flex flex-wrap items-center">
              {onReturn && !inspecting && <button type="button" className={action} onClick={event => {
                event.currentTarget.closest('details')?.removeAttribute('open');
                menuRef.current?.focus({ preventScroll: true });
                onReturn();
              }}>
                <Crosshair size={15} aria-hidden="true" />Return to step focus
              </button>}
              {onShare && page.focus && !missingRelated && <button type="button" className={action} onClick={onShare}><Link2 size={15} aria-hidden="true" />Copy step link</button>}
            </div>
          </div>
        </details>
        <button type="button" className={icon} aria-label="Previous walkthrough step" title="Previous step" disabled={index === 0}
          onClick={() => onStep(guide.steps[index - 1].id)}><ChevronLeft size={18} /></button>
        <button type="button" className={hasEvidenceAction ? action : primary} aria-label={nextLabel} title={nextLabel}
          onClick={() => last ? onClose() : onStep(guide.steps[index + 1].id)}>
          <span className={hasEvidenceAction ? 'max-[360px]:sr-only' : undefined}>{last ? 'Finish' : 'Next'}</span>
          <ArrowRight size={15} aria-hidden="true" />
        </button>
        <button type="button" aria-label="Exit walkthrough" title="Exit walkthrough" className={icon}
          onClick={onClose}><X size={17} /></button>
      </div>
    </div>
  </section>;
}

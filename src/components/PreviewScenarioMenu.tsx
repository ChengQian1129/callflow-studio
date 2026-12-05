import { useEffect, useId, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { MoreHorizontal, Route, Check, ArrowRight, Copy } from 'lucide-react';
import type { PreviewScenarioOptions } from '../utils/previewScenario';
import RecordedScenarioControls, { type RecordedScenarioSelection } from './RecordedScenarioControls';

// Additional node/feature options belong here; transformations live in previewScenario.
const options = [{ key: 'useScp', title: 'Use SCP', description: 'Route SBI requests and responses through SCP', Icon: Route }] as const;

export interface PreviewDisplayOption {
  id: string;
  label: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
}

export default function PreviewScenarioMenu({ value, onChange, sbiCount, unresolvedScpCount, retainedScpCount = 0, captureView = false, displayOptions = [], variantControls, recordedScenario, hasRecordedScp = false, onLocateRecordedStep, onCopyRecording, onCopyWalkthroughOutlines }: {
  value: PreviewScenarioOptions;
  onChange: (value: PreviewScenarioOptions) => void;
  sbiCount: number;
  unresolvedScpCount: number;
  retainedScpCount?: number;
  captureView?: boolean;
  displayOptions?: PreviewDisplayOption[];
  variantControls?: ReactNode;
  recordedScenario?: RecordedScenarioSelection;
  hasRecordedScp?: boolean;
  onLocateRecordedStep?: (stepId: string) => void;
  onCopyRecording?: () => void;
  onCopyWalkthroughOutlines?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [menuStyle, setMenuStyle] = useState<CSSProperties>();
  const root = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const id = useId();
  const hasRecordings = Boolean(recordedScenario);
  const grouped = Boolean(recordedScenario?.scene);
  const legacyRecording = grouped ? undefined : recordedScenario;
  const title = grouped ? 'View options' : 'Scenario settings';
  const showRoute = !hasRecordings || hasRecordedScp;
  const activeDot = (showRoute && value.useScp) || (hasRecordings && displayOptions.some(option => option.checked))
    || (legacyRecording && legacyRecording.active.id !== legacyRecording.set.defaultId);
  const itemRole = hasRecordings ? 'checkbox' : 'menuitemcheckbox';
  useEffect(() => {
    if (!open) return;
    const placeMenu = () => {
      const bounds = trigger.current?.getBoundingClientRect();
      if (!bounds) return;
      const viewportWidth = Number.isFinite(window.innerWidth) && window.innerWidth > 0 ? window.innerWidth : 1024;
      const viewportHeight = Number.isFinite(window.innerHeight) && window.innerHeight > 0 ? window.innerHeight : 768;
      const triggerRight = Number.isFinite(bounds.right) ? bounds.right : viewportWidth;
      const width = Math.min(hasRecordings ? 336 : 304, Math.max(0, viewportWidth - 16));
      const left = Math.max(8, Math.min(triggerRight - width, viewportWidth - width - 8));
      const below = (Number.isFinite(bounds.bottom) ? bounds.bottom : 0) + 8;
      const top = hasRecordings ? Math.max(8, Math.min(below, viewportHeight - 440)) : below;
      setMenuStyle({ position: 'fixed', left, top, width, maxHeight: Math.max(hasRecordings ? 0 : 120, viewportHeight - top - 8), overflowY: 'auto' });
    };
    placeMenu();
    const firstControl = grouped ? '[role="checkbox"]' : hasRecordings ? '[data-scenario-initial-focus]' : '[role="menuitemcheckbox"]';
    (panel.current?.querySelector<HTMLElement>(firstControl) ?? panel.current)?.focus();
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !root.current?.contains(event.target) && !panel.current?.contains(event.target)) setOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { setOpen(false); trigger.current?.focus(); }
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape);
    window.addEventListener('resize', placeMenu);
    window.addEventListener('scroll', placeMenu, true);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', escape);
      window.removeEventListener('resize', placeMenu);
      window.removeEventListener('scroll', placeMenu, true);
    };
  }, [open, hasRecordings, grouped]);
  const popover = open && <div ref={panel} id={id} tabIndex={-1} role={hasRecordings ? 'dialog' : 'menu'} aria-label={title} style={menuStyle} className="z-50 overflow-x-hidden rounded-xl border border-slate-200 bg-white shadow-[0_16px_48px_-12px_rgba(15,23,42,0.24)]"
      onKeyDown={event => {
        if (!hasRecordings && ['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
          event.preventDefault();
          const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitemcheckbox"]'));
          const index = items.indexOf(document.activeElement as HTMLButtonElement);
          const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : (index + (event.key === 'ArrowUp' ? -1 : 1) + items.length) % items.length;
          items[next]?.focus();
        }
      }}>
      <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 border-b border-slate-100 px-3 py-3">
        <h3 className="text-sm font-semibold text-slate-900">{title}</h3>
        {legacyRecording?.set.scope && <span className="text-xs text-slate-600">{legacyRecording.set.scope}</span>}
      </div>
      {legacyRecording && <RecordedScenarioControls {...legacyRecording} onLocate={stepId => {
        setOpen(false);
        trigger.current?.focus();
        onLocateRecordedStep?.(stepId);
      }} />}
      {legacyRecording && <h4 className="border-t border-slate-200 px-3 pt-2 text-xs font-semibold text-slate-900">View</h4>}
      <div className="p-2">{showRoute && options.map(({ key, title, description, Icon }) => <button key={key} type="button" role={itemRole} aria-checked={value[key]}
        onClick={() => onChange({ ...value, [key]: !value[key] })}
        className="flex w-full items-start gap-3 rounded-xl px-2.5 py-3 text-left transition-colors hover:bg-slate-50 focus-visible:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-500">
        <Icon className={`mt-0.5 h-4 w-4 shrink-0 ${value[key] ? 'text-blue-600' : 'text-slate-400'}`} />
        <span className="min-w-0 flex-1"><span className="block text-sm font-medium text-slate-800">{hasRecordings ? 'Show SCP relays' : title}</span><span className="mt-1 block text-xs leading-5 text-slate-500">{captureView ? 'Show the SCP relay observed in the capture' : description}</span></span>
        <span className={`mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded border ${value[key] ? 'border-blue-600 bg-blue-600 text-white' : 'border-slate-300'}`}>{value[key] && <Check className="h-3 w-3" />}</span>
      </button>)}{displayOptions.map(option => <button key={option.id} type="button" role={itemRole} aria-checked={option.checked}
        onClick={() => option.onChange(!option.checked)}
        className="flex w-full items-center gap-3 rounded-xl px-2.5 py-3 text-left text-sm text-slate-800 hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-500">
        <span className="min-w-0 flex-1">{option.label}</span>
        <span className={`flex h-4 w-4 shrink-0 items-center justify-center rounded border ${option.checked ? 'border-blue-600 bg-blue-600 text-white' : 'border-slate-300'}`}>{option.checked && <Check className="h-3 w-3" />}</span>
      </button>)}{variantControls}</div>
      {onCopyRecording && <div className="border-t border-slate-100 p-2">
        <button type="button" onClick={() => { setOpen(false); trigger.current?.focus(); onCopyRecording(); }}
          className="flex w-full items-center gap-3 rounded-md px-2.5 py-2.5 text-left text-sm text-slate-800 hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500">
          <Copy className="h-4 w-4 text-slate-500" aria-hidden="true" />Copy recording to Studio
        </button>
        {onCopyWalkthroughOutlines && <button type="button" onClick={() => { setOpen(false); trigger.current?.focus(); onCopyWalkthroughOutlines(); }}
          className="flex w-full items-center gap-3 rounded-md px-2.5 py-2.5 text-left text-sm text-slate-800 hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500">
          <Copy className="h-4 w-4 shrink-0 text-slate-500" aria-hidden="true" />Copy with Studio walkthrough outlines
        </button>}
      </div>}
      {showRoute && <div role="status" className="border-t border-slate-100 bg-slate-50/70 px-4 py-3 text-xs text-slate-600">
        <span className="flex items-center gap-2 font-medium"><span>NF</span><ArrowRight className="h-3 w-3" />{value.useScp && <><span className="text-blue-700">SCP</span><ArrowRight className="h-3 w-3" /></>}<span>NF</span><span className="ml-auto text-[11px] text-slate-400">{captureView ? value.useScp ? 'Captured route' : 'Relay collapsed · default' : value.useScp ? 'Routed through SCP' : 'Direct route · default'}</span></span>
        {sbiCount === 0 && <p className="mt-2 leading-5 text-slate-500">This flow has no SBI messages to switch.</p>}
        {!value.useScp && retainedScpCount > unresolvedScpCount && <p className="mt-2 leading-5 text-slate-500">SCP registration, subscription, and discovery exchanges from the capture remain available.</p>}
        {unresolvedScpCount > 0 && <p className="mt-2 leading-5 text-amber-800">{unresolvedScpCount} relay messages lack pairing evidence; the original route is retained.</p>}
      </div>}
    </div>;
  return <div className="preview-scenario-menu relative" ref={root} onBlur={event => {
    if ((!hasRecordings || event.relatedTarget) && !event.currentTarget.contains(event.relatedTarget)
      && !panel.current?.contains(event.relatedTarget)) setOpen(false);
  }}>
    <button ref={trigger} type="button" aria-label={title} aria-description={legacyRecording ? `${legacyRecording.active.label}: ${legacyRecording.active.failure}` : undefined}
      title={legacyRecording ? `${legacyRecording.active.label}: ${legacyRecording.active.failure}` : title} aria-haspopup={hasRecordings ? 'dialog' : 'menu'} aria-expanded={open} aria-controls={open ? id : undefined}
      onClick={() => setOpen(current => !current)} onKeyDown={event => { if (event.key === 'ArrowDown') { event.preventDefault(); setOpen(true); } }}
      className={`relative flex h-9 w-9 items-center justify-center rounded-xl border shadow-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 ${open || activeDot ? 'border-blue-200 bg-blue-50 text-blue-700' : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50'}`}>
      <MoreHorizontal className="h-5 w-5" />
      {activeDot && <span className="absolute right-1 top-1 h-1.5 w-1.5 rounded-full bg-blue-600" />}
    </button>
    {hasRecordings && popover ? createPortal(popover, document.body) : popover}
  </div>;
}

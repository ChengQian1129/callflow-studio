import { useEffect, useId, useMemo, useRef, useState, type CSSProperties } from 'react';
import { ChevronDown, Network, Search } from 'lucide-react';
import type { PreviewPerspectiveOption } from '../utils/previewPerspective';

export default function PreviewPerspectiveMenu({
  options,
  value,
  totalMessageCount,
  visibleMessageCount,
  onChange,
}: {
  options: PreviewPerspectiveOption[];
  value: string[];
  totalMessageCount: number;
  visibleMessageCount: number;
  onChange: (value: string[]) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [menuStyle, setMenuStyle] = useState<CSSProperties>();
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const id = useId();
  const selected = useMemo(() => new Set(value), [value]);
  const selectedLabels = options.filter(option => selected.has(option.id)).map(option => option.label);
  const filteredOptions = options.filter(option => option.label.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
  const label = selectedLabels.length === 0 ? 'E2E'
    : selectedLabels.length <= 2 ? selectedLabels.join(' + ')
      : `${selectedLabels[0]} +${selectedLabels.length - 1}`;

  useEffect(() => {
    if (!open) return;
    // Match the existing Scenario menu's fixed placement, but keep this menu
    // inside its flow pane. In compact Draft Preview the toolbar starts at the
    // left, so a right-aligned absolute menu is clipped by the pane overflow.
    const placeMenu = () => {
      const bounds = trigger.current?.getBoundingClientRect();
      if (!bounds) return;
      const pane = root.current?.closest('[data-preview-pane="flow"]')?.getBoundingClientRect();
      const viewportWidth = window.innerWidth || 1024;
      const leftEdge = Math.max(8, (pane?.left ?? 0) + 8);
      const rightEdge = Math.min(viewportWidth - 8, Number.isFinite(pane?.right) ? pane!.right - 8 : viewportWidth - 8);
      const width = Math.min(320, Math.max(0, rightEdge - leftEdge));
      const right = Number.isFinite(bounds.right) ? bounds.right : rightEdge;
      const top = (Number.isFinite(bounds.bottom) ? bounds.bottom : 0) + 8;
      const footer = root.current?.closest('[data-walkthrough-preview]')?.querySelector('[data-bottom-walkthrough]');
      const usableBottom = Math.min(window.innerHeight || 768, footer?.getBoundingClientRect().top ?? Infinity);
      setMenuStyle({ position: 'fixed', left: Math.max(leftEdge, Math.min(right - width, rightEdge - width)), top, width,
        maxHeight: Math.max(80, Math.min(560, usableBottom - top - 8)) });
    };
    placeMenu();
    search.current?.focus();
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !root.current?.contains(event.target)) setOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOpen(false);
        trigger.current?.focus();
      }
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
  }, [open]);

  return <div ref={root} className="preview-perspective-menu relative" onBlur={event => {
    // Clicking checkbox label text can briefly blur the search to the body
    // (relatedTarget=null) before the label focuses its input. Outside pointer
    // dismissal handles actual clicks away; real keyboard focus exits close here.
    if (event.relatedTarget instanceof Node && !event.currentTarget.contains(event.relatedTarget)) setOpen(false);
  }}>
    <button ref={trigger} type="button" aria-label={`Signaling view: ${label}`} title={`Signaling view: ${label}`}
      aria-haspopup="dialog" aria-expanded={open} aria-controls={open ? id : undefined}
      onClick={() => setOpen(current => !current)}
      onKeyDown={event => { if (event.key === 'ArrowDown') { event.preventDefault(); setOpen(true); } }}
      className={`flex h-9 max-w-[260px] items-center gap-2 rounded-lg border px-2.5 text-xs font-medium shadow-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 ${open || value.length ? 'border-blue-200 bg-blue-50 text-blue-700' : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'}`}>
      <Network className="h-4 w-4 shrink-0" aria-hidden="true" />
      <span className="truncate">{label}</span>
      {value.length > 0 && <span className="shrink-0 tabular-nums text-[11px] text-blue-600">{visibleMessageCount}/{totalMessageCount}</span>}
      <ChevronDown className="h-3.5 w-3.5 shrink-0 text-slate-400" aria-hidden="true" />
    </button>
    {open && <section id={id} role="dialog" aria-label="Select signaling view"
      style={menuStyle}
      className="fixed z-50 flex max-h-[min(72vh,560px)] w-[320px] max-w-[calc(100vw-16px)] flex-col overflow-hidden rounded-lg border border-slate-200 bg-white shadow-lg">
      <div className="flex items-center justify-between border-b border-slate-100 px-3.5 py-3">
        <div className="min-w-0">
          <h2 className="text-sm font-semibold text-slate-900">Signaling view</h2>
        </div>
        <button type="button" onClick={() => onChange([])} disabled={value.length === 0}
          className="shrink-0 rounded px-2 py-1 text-xs font-medium text-blue-700 hover:bg-blue-50 disabled:cursor-default disabled:text-slate-400">
          E2E
        </button>
      </div>
      <label className="mx-3.5 my-3 flex h-9 items-center gap-2 rounded-md border border-slate-200 px-2.5 text-slate-400 focus-within:border-blue-400 focus-within:ring-2 focus-within:ring-blue-100">
        <Search className="h-4 w-4 shrink-0" aria-hidden="true" />
        <input ref={search} type="search" value={query} onChange={event => setQuery(event.currentTarget.value)}
          placeholder="Search nodes" aria-label="Search nodes" className="min-w-0 flex-1 bg-transparent text-sm text-slate-800 outline-none placeholder:text-slate-400" />
      </label>
      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2" role="group" aria-label="Nodes">
        {filteredOptions.map(option => {
          const checked = selected.has(option.id);
          return <label key={option.id} className="flex min-h-10 cursor-pointer items-center gap-2.5 rounded-md px-2.5 text-sm text-slate-700 hover:bg-slate-50 focus-within:bg-slate-50">
            <input type="checkbox" checked={checked} onChange={() => {
              onChange(checked ? value.filter(id => id !== option.id) : [...value, option.id]);
            }} className="h-4 w-4 shrink-0 rounded border-slate-300 text-blue-600 focus:ring-blue-500" />
            <span className="min-w-0 flex-1 truncate">{option.label}</span>
            <span className="tabular-nums text-xs text-slate-400">{option.messageCount}</span>
          </label>;
        })}
        {filteredOptions.length === 0 && <p className="px-2.5 py-6 text-center text-sm text-slate-500">No matching nodes</p>}
      </div>
      <div role="status" aria-live="polite" className="border-t border-slate-100 bg-slate-50 px-3.5 py-2.5 text-xs text-slate-600">
        Showing {visibleMessageCount} of {totalMessageCount} messages
      </div>
    </section>}
  </div>;
}

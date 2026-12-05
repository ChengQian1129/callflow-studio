import { useEffect, useId, useRef, useState } from 'react';
import { Clock3, MoreHorizontal, SlidersHorizontal, Terminal } from 'lucide-react';
import type { StepOperation } from '../types/ie';

const actions = [
  { kind: 'action', label: 'Add action', Icon: Terminal },
  { kind: 'configuration', label: 'Add configuration', Icon: SlidersHorizontal },
  { kind: 'wait', label: 'Add wait', Icon: Clock3 },
] as const;

export default function FlowStepMenu({ onAdd }: { onAdd: (kind: StepOperation['kind']) => void }) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuId = useId();

  useEffect(() => {
    if (!open) return;
    const closeOutside = (event: PointerEvent) => {
      if (event.target instanceof Node && !rootRef.current?.contains(event.target)) setOpen(false);
    };
    document.addEventListener('pointerdown', closeOutside);
    return () => document.removeEventListener('pointerdown', closeOutside);
  }, [open]);

  return (
    <div
      ref={rootRef}
      className="relative shrink-0"
      onPointerEnter={event => { if (event.pointerType === 'mouse') setOpen(true); }}
      onPointerLeave={event => { if (event.pointerType === 'mouse') setOpen(false); }}
      onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false); }}
      onKeyDown={event => {
        if (event.key === 'Escape') {
          event.preventDefault();
          setOpen(false);
          triggerRef.current?.focus();
        }
      }}
    >
      <button
        ref={triggerRef}
        type="button"
        title="Add flow step"
        aria-label="Add flow step"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onClick={() => setOpen(true)}
        onKeyDown={event => {
          if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
          event.preventDefault();
          setOpen(true);
          const last = event.key === 'ArrowUp';
          window.requestAnimationFrame(() => {
            const items = menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]');
            items?.[last ? items.length - 1 : 0]?.focus();
          });
        }}
        className="inline-flex h-8 w-8 items-center justify-center rounded-md border border-slate-200 bg-white text-slate-500 transition-colors duration-150 hover:border-blue-300 hover:bg-blue-50/50 hover:text-blue-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-400 focus-visible:ring-offset-2 aria-expanded:border-blue-200 aria-expanded:bg-blue-50/50 aria-expanded:text-blue-600"
      >
        <MoreHorizontal className="h-4 w-4" strokeWidth={1.75} aria-hidden="true" />
      </button>
      {open && (
        <div className="absolute right-0 top-full z-50 w-40 pt-2">
          <div
            ref={menuRef}
            id={menuId}
            role="menu"
            aria-label="Add flow step"
            aria-orientation="vertical"
            className="rounded-lg border border-slate-200 bg-white p-1 shadow-lg shadow-slate-900/10"
            onKeyDown={event => {
              if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
              event.preventDefault();
              const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'));
              const current = items.indexOf(document.activeElement as HTMLButtonElement);
              const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
                : (current + (event.key === 'ArrowUp' ? -1 : 1) + items.length) % items.length;
              items[next]?.focus();
            }}
          >
            {actions.map(({ kind, label, Icon }) => (
              <button
                key={kind}
                type="button"
                role="menuitem"
                onClick={() => { setOpen(false); onAdd(kind); }}
                className="flex w-full items-center gap-2.5 rounded-md px-3 py-2 text-left text-xs font-medium text-slate-600 transition-colors hover:bg-slate-50 hover:text-blue-600 focus-visible:bg-blue-50/60 focus-visible:text-blue-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-400"
              >
                <Icon className="h-4 w-4 shrink-0" strokeWidth={1.75} aria-hidden="true" />
                {label}
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

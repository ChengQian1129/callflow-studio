import { useActionMenu } from '../hooks/useActionMenu';
import { Clock3, MoreHorizontal, SlidersHorizontal, Terminal } from 'lucide-react';
import type { StepOperation } from '../types/ie';

const actions = [
  { kind: 'action', label: 'Add action', Icon: Terminal },
  { kind: 'configuration', label: 'Add configuration', Icon: SlidersHorizontal },
  { kind: 'wait', label: 'Add wait', Icon: Clock3 },
] as const;

export default function FlowStepMenu({ onAdd }: { onAdd: (kind: StepOperation['kind']) => void }) {
  const { open, present, close, openOnHover, triggerProps, menuProps } = useActionMenu();
  return (
    <div className="relative shrink-0"
      onPointerEnter={event => { if (event.pointerType === 'mouse') openOnHover(); }}
      onPointerLeave={event => {
        if (event.pointerType === 'mouse' && !menuProps.ref.current?.contains(document.activeElement)) close(false);
      }}>
      <button {...triggerProps} type="button" title="Add flow step" aria-label="Add flow step"
        className="inline-flex h-8 w-8 items-center justify-center rounded-md border border-slate-200 bg-white text-slate-500 transition-colors duration-150 hover:border-blue-300 hover:bg-blue-50/50 hover:text-blue-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-400 focus-visible:ring-offset-2 aria-expanded:border-blue-200 aria-expanded:bg-blue-50/50 aria-expanded:text-blue-600"
      >
        <MoreHorizontal className="h-4 w-4" strokeWidth={1.75} aria-hidden="true" />
      </button>
      {present && (
        <div className="absolute right-0 top-full z-50 w-40 pt-2">
          <div
            {...menuProps}
            aria-label="Add flow step"
            className="workspace-menu"
          >
            {actions.map(({ kind, label, Icon }) => (
              <button
                key={kind}
                type="button"
                role="menuitem"
                tabIndex={-1}
                onClick={() => { close(); onAdd(kind); }}
                className="workspace-menu-item"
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

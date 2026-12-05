import type { ReactNode } from 'react';
import clsx from 'clsx';
import { useBodyScrollLock } from '../hooks/useBodyScrollLock';
import { useFocusTrap } from '../hooks/useFocusTrap';
import { useTransitionPresence } from '../hooks/useTransitionPresence';

interface WorkspaceDialogProps {
  open?: boolean;
  labelledBy: string;
  describedBy?: string;
  onEscape: () => void;
  onBackdropPress?: () => void;
  onExited?: () => void;
  className?: string;
  overlayClassName?: string;
  children: ReactNode;
}

export default function WorkspaceDialog({
  open = true, labelledBy, describedBy, onEscape, onBackdropPress, onExited, className, overlayClassName, children,
}: WorkspaceDialogProps) {
  const { present, ref, state } = useTransitionPresence(open, onExited);
  const dialogRef = useFocusTrap<HTMLDivElement>(open, onEscape);
  useBodyScrollLock(open);

  if (!present) return null;
  return <div ref={ref} data-state={state} aria-hidden={!open || undefined}
    className={clsx('workspace-dialog-overlay', overlayClassName)}
    onPointerDown={event => {
      if (open && event.target === event.currentTarget) onBackdropPress?.();
    }}>
    <div ref={dialogRef} role="dialog" aria-modal={open || undefined} aria-labelledby={labelledBy}
      aria-describedby={describedBy} tabIndex={-1}
      className={clsx('workspace-dialog', className)}>
      {children}
    </div>
  </div>;
}

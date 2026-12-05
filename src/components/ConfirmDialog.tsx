import clsx from 'clsx';
import { AlertTriangle } from 'lucide-react';
import { useFocusTrap } from '../hooks/useFocusTrap';
import { useBodyScrollLock } from '../hooks/useBodyScrollLock';

export type ConfirmDialogTone = 'default' | 'danger';

export type ConfirmDialogOptions = {
  title: string;
  description?: string;
  confirmText?: string;
  cancelText?: string;
  tone?: ConfirmDialogTone;
};

interface ConfirmDialogProps {
  open: boolean;
  options: ConfirmDialogOptions;
  onConfirm: () => void;
  onCancel: () => void;
}

export default function ConfirmDialog({ open, options, onConfirm, onCancel }: ConfirmDialogProps) {
  const { title, description, confirmText = 'Continue', cancelText = 'Cancel', tone = 'default' } = options;
  const dialogRef = useFocusTrap<HTMLDivElement>(open, onCancel);
  useBodyScrollLock(open);

  if (!open) return null;

  const confirmButtonClass =
    tone === 'danger'
      ? 'bg-red-600 hover:bg-red-700 focus-visible:ring-red-500/40'
      : 'bg-blue-600 hover:bg-blue-700 focus-visible:ring-blue-500/40';

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 px-4 animate-modal-backdrop"
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) onCancel();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="confirm-dialog-title"
        aria-describedby={description ? 'confirm-dialog-description' : undefined}
        tabIndex={-1}
        className="w-full max-w-md rounded-2xl bg-white p-5 shadow-2xl animate-modal-content"
      >
        <div className="flex items-start gap-3">
          <div
            className={clsx(
              'mt-0.5 flex h-9 w-9 items-center justify-center rounded-full border',
              tone === 'danger' ? 'border-red-200 bg-red-50 text-red-700' : 'border-blue-200 bg-blue-50 text-blue-700',
            )}
          >
            <AlertTriangle className="h-5 w-5" />
          </div>
          <div className="min-w-0 flex-1">
            <h2 id="confirm-dialog-title" className="text-sm font-semibold text-gray-900">
              {title}
            </h2>
            {description && (
              <p id="confirm-dialog-description" className="mt-1 whitespace-pre-wrap text-sm text-gray-600">
                {description}
              </p>
            )}
          </div>
        </div>

        <div className="mt-5 flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={onCancel}
            className="rounded-md border border-gray-200 px-3 py-1.5 text-sm font-medium text-gray-700 hover:bg-gray-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/40"
          >
            {cancelText}
          </button>
          <button
            type="button"
            onClick={onConfirm}
            className={clsx(
              'rounded-md px-3 py-1.5 text-sm font-semibold text-white focus-visible:outline-none focus-visible:ring-2',
              confirmButtonClass,
            )}
          >
            {confirmText}
          </button>
        </div>
      </div>
    </div>
  );
}

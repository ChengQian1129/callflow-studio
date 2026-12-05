import { useRef } from 'react';
import WorkspaceDialog from './WorkspaceDialog';
import clsx from 'clsx';
import { AlertTriangle } from 'lucide-react';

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
  const visibleOptions = useRef(options);
  if (open) visibleOptions.current = options;
  const { title, description, confirmText = 'Continue', cancelText = 'Cancel', tone = 'default' } = visibleOptions.current;


  const confirmButtonClass =
    tone === 'danger'
      ? 'bg-red-600 hover:bg-red-700 focus-visible:ring-red-500/40'
      : 'bg-blue-600 hover:bg-blue-700 focus-visible:ring-blue-500/40';

  return (
    <WorkspaceDialog open={open} overlayClassName="z-50" className="max-w-md p-5"
      labelledBy="confirm-dialog-title" describedBy={description ? 'confirm-dialog-description' : undefined}
      onEscape={onCancel} onBackdropPress={onCancel}>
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
    </WorkspaceDialog>
  );
}

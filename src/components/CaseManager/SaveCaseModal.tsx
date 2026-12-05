import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useFocusTrap } from '../../hooks/useFocusTrap';
import { useBodyScrollLock } from '../../hooks/useBodyScrollLock';
import { useConfirm } from '../../contexts/useConfirm';

interface SaveCaseModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSave: (
    name: string,
    visibility: 'private' | 'public',
    options?: { resetConversation?: boolean; forceNew?: boolean; kind?: 'case' | 'procedure' },
  ) => Promise<void>;
  initialName?: string;
  initialVisibility?: 'private' | 'public';
  mode?: 'save' | 'saveAs' | 'rename';
}

export default function SaveCaseModal({
  isOpen,
  onClose,
  onSave,
  initialName = '',
  initialVisibility = 'private',
  mode = 'save',
}: SaveCaseModalProps) {
  useBodyScrollLock(isOpen);
  const { confirm } = useConfirm();
  const [hasUserInput, setHasUserInput] = useState(false);
  const initialSnapshotRef = useRef<{
    name: string;
    visibility: 'private' | 'public';
    resetConversation: boolean;
    kind: 'case' | 'procedure';
  } | null>(null);

  const [name, setName] = useState(initialName);
  const [visibility, setVisibility] = useState<'private' | 'public'>(mode === 'saveAs' ? 'private' : initialVisibility);
  const [resetConversation, setResetConversation] = useState(mode === 'saveAs');
  const [kind, setKind] = useState<'case' | 'procedure'>('case');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const hasUnsavedInput = useMemo(() => {
    if (!hasUserInput) return false;
    const snap = initialSnapshotRef.current;
    if (!snap) return false;
    return (
      name !== snap.name || visibility !== snap.visibility || resetConversation !== snap.resetConversation || kind !== snap.kind
    );
  }, [hasUserInput, kind, name, resetConversation, visibility]);

  const requestClose = useCallback(async () => {
    if (!hasUnsavedInput) {
      onClose();
      return;
    }
    const ok = await confirm({
      title: 'Discard changes?',
      description: 'Close without saving your changes?',
      confirmText: 'Discard',
      cancelText: 'Keep editing',
      tone: 'danger',
    });
    if (ok) onClose();
  }, [confirm, hasUnsavedInput, onClose]);

  const dialogRef = useFocusTrap<HTMLDivElement>(isOpen, () => {
    void requestClose();
  });

  // Update name when initialName changes or modal opens
  useEffect(() => {
      if (isOpen) {
           const nextName = initialName;
           const nextVisibility = mode === 'saveAs' ? 'private' : initialVisibility;
           const defaultReset = mode === 'saveAs';
           const defaultKind: 'case' | 'procedure' = 'case';
           setName(nextName);
           setVisibility(nextVisibility);
           setResetConversation(defaultReset);
           setKind(defaultKind);
           setHasUserInput(false);
           initialSnapshotRef.current = { name: nextName, visibility: nextVisibility, resetConversation: defaultReset, kind: defaultKind };
      }
  }, [isOpen, initialName, initialVisibility, mode]);

  if (!isOpen) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;
    
    setLoading(true);
    setError('');
    
    try {
      await onSave(name, visibility, {
        resetConversation,
        forceNew: mode === 'saveAs',
        kind,
      });
      onClose();
      setName('');
    } catch (err: unknown) {
      if (err instanceof Error && err.message === 'SAVE_CANCELLED') {
        return;
      }
      setError(err instanceof Error ? err.message : 'Failed to save case');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div
      className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 animate-modal-backdrop"
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) void requestClose();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="save-case-modal-title"
        tabIndex={-1}
        className="bg-white rounded-lg shadow-xl p-6 w-96 animate-modal-content"
        onPointerDown={(event) => event.stopPropagation()}
      >
        <h2 id="save-case-modal-title" className="text-xl font-bold mb-4 text-gray-800">
          {mode === 'saveAs' ? 'Save As New Case' : mode === 'rename' ? 'Rename Case' : 'Save Case'}
        </h2>
        
        {error && (
          <div className="bg-red-100 text-red-700 px-4 py-2 rounded mb-4 text-sm">
            {error}
          </div>
        )}

        <form onSubmit={handleSubmit}>
          <div className="mb-4">
            <label className="block text-sm font-medium text-gray-700 mb-1">Case Name</label>
            <input
              type="text"
              value={name}
              onChange={(e) => {
                setHasUserInput(true);
                setName(e.target.value);
              }}
              maxLength={100}
              className="w-full px-3 py-2 border border-gray-300 rounded-md focus:ring-2 focus:ring-blue-500 focus:outline-none"
              placeholder="e.g. Registration Flow"
              autoFocus
              required
            />
          </div>
          <div className="mb-5">
            <label className="block text-sm font-medium text-gray-700 mb-2">Visibility</label>
            <div className="flex items-center gap-4">
              <label className="flex items-center gap-2 text-sm text-gray-700">
                <input
                  type="radio"
                  name="case-visibility"
                  value="private"
                  checked={visibility === 'private'}
                  onChange={() => {
                    setHasUserInput(true);
                    setVisibility('private');
                  }}
                  className="text-blue-600 focus:ring-blue-500"
                />
                Private (visible only to you)
              </label>
              <label className="flex items-center gap-2 text-sm text-gray-700">
                <input
                  type="radio"
                  name="case-visibility"
                  value="public"
                  checked={visibility === 'public'}
                  onChange={() => {
                    setHasUserInput(true);
                    setVisibility('public');
                  }}
                  className="text-blue-600 focus:ring-blue-500"
                />
                Public (visible to everyone)
              </label>
            </div>
            <p className="mt-1 text-xs text-gray-500">
              Private cases must use unique names per account; public cases can reuse names.
            </p>
          </div>
          <div className="mb-5">
            <label className="flex items-start gap-2 text-sm text-gray-700">
              <input
                type="checkbox"
                checked={resetConversation}
                onChange={(e) => {
                  setResetConversation(e.target.checked);
                  setHasUserInput(true);
                }}
                className="mt-1 text-blue-600 focus:ring-blue-500"
              />
              <span>
                {mode === 'rename' ? 'Create a new AI session after renaming' : 'Create a new AI session after saving'}
                <span className="block text-xs text-gray-500">
                  {mode === 'save'
                    ? 'When you rename or change visibility, starting a fresh session prevents the old context from affecting the new case.'
                    : 'Starting a new session when duplicating or renaming avoids interference from prior history.'}
                </span>
              </span>
            </label>
            {resetConversation && (
              <div className="mt-2 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-600">
                After saving, CallFlow will switch you to a new AI session. Your previous session remains available in the conversation list.
              </div>
            )}
          </div>

          <div className="mb-5">
            <label className="flex items-start gap-2 text-sm text-gray-700">
              <input
                type="checkbox"
                checked={kind === 'procedure'}
                onChange={(event) => {
                  setKind(event.target.checked ? 'procedure' : 'case');
                  setHasUserInput(true);
                }}
                className="mt-1 text-blue-600 focus:ring-blue-500"
              />
              <span>
                Save as procedure template
                <span className="block text-xs text-gray-500">
                  Procedure templates appear in Build → Procedures → Library for quick insert and drag/drop.
                </span>
              </span>
            </label>
          </div>

          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => void requestClose()}
              className="px-4 py-2 text-gray-600 hover:text-gray-800"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={loading}
              className="px-4 py-2 bg-blue-600 text-white rounded-md hover:bg-blue-700 disabled:opacity-50"
            >
              {loading ? 'Saving...' : mode === 'rename' ? 'Rename' : 'Save'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

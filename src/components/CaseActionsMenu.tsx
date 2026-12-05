import { useActionMenu } from '../hooks/useActionMenu';
import { forwardRef, lazy, Suspense, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import clsx from 'clsx';
import { ClipboardCheck, Cpu, FolderOpen, MoreVertical, PenLine, PlusCircle, Save, Sparkles, Upload } from 'lucide-react';
import { useAuth } from '../contexts/useAuth';
import type { CaseRecord } from '../types/case';
import MyCasesModal from './CaseManager/MyCasesModal';
import SaveCaseModal from './CaseManager/SaveCaseModal';
import type { CaptureImportDraft, RetainedCaptureSelection } from '../utils/captureImport';

const CaptureImportDialog = lazy(() => import('./CaptureImportDialog'));

interface CaseActionsMenuProps {
  onSave: (
    name: string,
    visibility: 'private' | 'public',
    options?: { resetConversation?: boolean; forceNew?: boolean; kind?: 'case' | 'procedure' },
  ) => Promise<void>;
  onLoad: (record: CaseRecord, options?: { forkConversation?: boolean }) => boolean | void | Promise<boolean | void>;
  onNewCase?: () => boolean | void | Promise<boolean | void>;
  onImportCapture?: (draft: CaptureImportDraft, describe?: boolean) => Promise<boolean>;
  retainedCapture?: RetainedCaptureSelection;
  onAddCaptureMessages?: (draft: CaptureImportDraft, source: RetainedCaptureSelection) => boolean;
  currentCaseName?: string;
  currentCaseVisibility?: 'private' | 'public';
  currentCaseId?: number | null;
  onOpenAdmin?: () => void;
}

type SaveMode = 'save' | 'saveAs' | 'rename';

export interface CaseActionsMenuHandle {
  openMyCases: (trigger?: HTMLButtonElement) => void;
  openCaptureImport: (trigger?: HTMLButtonElement) => void;
}

export default forwardRef<CaseActionsMenuHandle, CaseActionsMenuProps>(function CaseActionsMenu({
  onSave,
  onLoad,
  onNewCase,
  onImportCapture,
  retainedCapture,
  onAddCaptureMessages,
  currentCaseName,
  currentCaseVisibility = 'private',
  currentCaseId,
  onOpenAdmin,
}, ref) {
  const { isAuthenticated, user } = useAuth();
  const { open: menuOpen, present: menuPresent, close: closeMenu, triggerProps, menuProps } = useActionMenu();
  const triggerRef = triggerProps.ref;
  const menuRef = menuProps.ref;
  const [isSaveModalOpen, setIsSaveModalOpen] = useState(false);
  const [isMyCasesModalOpen, setIsMyCasesModalOpen] = useState(false);
  const [captureOpen, setCaptureOpen] = useState(false);
  const [capturePicker, setCapturePicker] = useState<{
    apply: (draft: CaptureImportDraft, describe?: boolean) => boolean | Promise<boolean>;
    source?: RetainedCaptureSelection;
  } | null>(null);
  const [saveMode, setSaveMode] = useState<SaveMode>('save');
  const [modalInitialName, setModalInitialName] = useState(currentCaseName || '');
  const dialogTriggerRef = useRef<HTMLButtonElement | null>(null);


  const openMyCases = (trigger?: HTMLButtonElement) => {
    if (!isAuthenticated) return;
    dialogTriggerRef.current = trigger ?? triggerRef.current;
    setIsMyCasesModalOpen(true);
    closeMenu();
  };

  const openCaptureImport = (trigger?: HTMLButtonElement) => {
    if (!isAuthenticated || !onImportCapture) return;
    dialogTriggerRef.current = trigger ?? triggerRef.current;
    setCapturePicker({ apply: onImportCapture });
    setCaptureOpen(true);
    closeMenu();
  };

  useImperativeHandle(ref, () => ({ openMyCases, openCaptureImport }));

  const restoreDialogFocus = () => {
    const trigger = dialogTriggerRef.current;
    dialogTriggerRef.current = null;
    window.requestAnimationFrame(() => {
      if (document.activeElement?.closest('[role="dialog"]')) return;
      const target = trigger?.isConnected ? trigger : triggerRef.current;
      target?.focus({ preventScroll: true });
    });
  };

  useLayoutEffect(() => {
    if (!menuOpen) return;
    const positionMenu = () => {
      const menu = menuRef.current;
      const trigger = triggerRef.current?.getBoundingClientRect();
      if (!menu || !trigger) return;
      const margin = 8;
      const { innerWidth, innerHeight } = window;
      const height = Math.min(menu.scrollHeight, innerHeight - 2 * margin);
      const below = trigger.bottom + margin;
      const top = Math.max(margin, Math.min(below, innerHeight - height - margin));
      menu.style.left = `${Math.max(margin, Math.min(trigger.right, innerWidth - margin) - menu.offsetWidth)}px`;
      menu.style.top = `${top}px`;
      menu.style.maxHeight = `${innerHeight - top - margin}px`;
    };
    positionMenu();
    window.addEventListener('resize', positionMenu);
    window.addEventListener('scroll', positionMenu, true);
    return () => {
      window.removeEventListener('resize', positionMenu);
      window.removeEventListener('scroll', positionMenu, true);
    };
  }, [menuOpen]);

  const openSaveModal = (mode: SaveMode) => {
    dialogTriggerRef.current = triggerRef.current;
    setSaveMode(mode);
    if (mode === 'saveAs') {
      setModalInitialName(currentCaseName ? `${currentCaseName} Copy` : '');
    } else {
      setModalInitialName(currentCaseName || '');
    }
    setIsSaveModalOpen(true);
    closeMenu();
  };

  const renameDisabledReason = useMemo(() => {
    if (!isAuthenticated) return 'Sign in required';
    if (!currentCaseId) return 'Save case first to rename';
    return null;
  }, [currentCaseId, isAuthenticated]);

  const menuIconClass = (disabled?: boolean) => clsx('h-4 w-4', disabled ? 'text-gray-300' : 'text-gray-500');

  const commonDisabledReason = !isAuthenticated ? 'Sign in required' : null;
  const isAdmin = user?.role === 'admin';

  return (
    <div className="case-actions-root relative">
      <button {...triggerProps} type="button"
        className={clsx(
          'inline-flex h-9 w-9 items-center justify-center rounded-lg border border-slate-200 bg-white/90 shadow-sm transition-all',
          'text-slate-600 hover:bg-slate-50 hover:text-slate-900',
          'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/30 focus-visible:ring-offset-1',
        )}
        title="Case actions"
        aria-label="Case actions"
      >
        <MoreVertical className="h-4 w-4" />
      </button>

      {menuPresent && createPortal(
        <div {...menuProps} aria-label="Case actions"
          className="workspace-menu fixed w-64 max-w-[calc(100vw-1rem)] overflow-y-auto">
          {onNewCase && (
            <button
              type="button"
              role="menuitem" tabIndex={-1}
              onClick={() => {
                onNewCase();
                closeMenu();
              }}
              className="workspace-menu-item"
            >
              <PlusCircle className={menuIconClass(false)} />
              New Case
            </button>
          )}

          <button
            type="button"
            role="menuitem" tabIndex={-1}
            onClick={() => openMyCases()}
            disabled={!isAuthenticated}
            title={commonDisabledReason || 'Browse and load cases'}
            className="workspace-menu-item"
          >
            <FolderOpen className={menuIconClass(!isAuthenticated)} />
            My Cases
          </button>

          {onImportCapture && <button type="button" role="menuitem" tabIndex={-1} disabled={!isAuthenticated}
            title={commonDisabledReason || 'Create an editable draft from a PCAP or PCAPNG file'}
            className="workspace-menu-item" onClick={() => openCaptureImport()}>
            <Upload className={menuIconClass(!isAuthenticated)} />Import PCAP
          </button>}

          {retainedCapture && onAddCaptureMessages && <button type="button" role="menuitem" tabIndex={-1} disabled={!isAuthenticated}
            className="workspace-menu-item" onClick={() => {
              dialogTriggerRef.current = triggerRef.current;
              setCapturePicker({ source: retainedCapture, apply: draft => onAddCaptureMessages(draft, retainedCapture) });
              setCaptureOpen(true);
              closeMenu();
            }}>
            <PlusCircle className={menuIconClass(!isAuthenticated)} />Add from capture
          </button>}

          {isAdmin && (
            <button
              type="button"
              role="menuitem" tabIndex={-1}
              onClick={() => {
                if (!isAuthenticated) return;
                onOpenAdmin?.();
                closeMenu();
              }}
              disabled={!isAuthenticated}
              title={commonDisabledReason || 'Review submitted procedure templates'}
              className="workspace-menu-item"
            >
              <ClipboardCheck className={menuIconClass(!isAuthenticated)} />
              Procedure Review Queue
            </button>
          )}

          {isAdmin && (
            <button
              type="button"
              role="menuitem" tabIndex={-1}
              onClick={() => {
                if (!isAuthenticated) return;
                onOpenAdmin?.();
                closeMenu();
              }}
              disabled={!isAuthenticated}
              title={commonDisabledReason || 'Monitor AI upstream health and models'}
              className="workspace-menu-item"
            >
              <Cpu className={menuIconClass(!isAuthenticated)} />
              AI Upstream Monitor
            </button>
          )}

          <div className="my-1 h-px bg-gray-100" />

          <button
            type="button"
            role="menuitem" tabIndex={-1}
            onClick={() => {
              if (!isAuthenticated) return;
              openSaveModal('save');
            }}
            disabled={!isAuthenticated}
            title={commonDisabledReason || 'Save to your cases'}
            className="workspace-menu-item"
          >
            <Save className={menuIconClass(!isAuthenticated)} />
            Save Case
          </button>

          <button
            type="button"
            role="menuitem" tabIndex={-1}
            onClick={() => {
              if (!isAuthenticated) return;
              openSaveModal('saveAs');
            }}
            disabled={!isAuthenticated}
            title={commonDisabledReason || 'Duplicate as a new case'}
            className="workspace-menu-item"
          >
            <Sparkles className={menuIconClass(!isAuthenticated)} />
            Save As
          </button>

          <button
            type="button"
            role="menuitem" tabIndex={-1}
            onClick={() => {
              if (renameDisabledReason) return;
              openSaveModal('rename');
            }}
            disabled={Boolean(renameDisabledReason)}
            title={renameDisabledReason || 'Rename this case'}
            className="workspace-menu-item"
          >
            <PenLine className={menuIconClass(Boolean(renameDisabledReason))} />
            Rename
          </button>
        </div>, document.body,
      )}

      <SaveCaseModal
        isOpen={isSaveModalOpen}
        onClose={() => { setIsSaveModalOpen(false); restoreDialogFocus(); }}
        onSave={onSave}
        initialName={modalInitialName}
        initialVisibility={currentCaseVisibility}
        mode={saveMode}
      />
      {capturePicker && <Suspense fallback={<p role="status" className="text-xs text-slate-600">Loading capture import…</p>}>
        <CaptureImportDialog open={captureOpen} onExited={() => setCapturePicker(null)} source={capturePicker.source} savedCaseId={currentCaseId}
          onClose={() => { setCaptureOpen(false); restoreDialogFocus(); }} onImport={capturePicker.apply} />
      </Suspense>}
      <MyCasesModal
        isOpen={isMyCasesModalOpen}
        onClose={() => { setIsMyCasesModalOpen(false); restoreDialogFocus(); }}
        onLoad={onLoad}
      />
    </div>
  );
});

import { forwardRef, lazy, Suspense, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, useId } from 'react';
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
  const [menuOpen, setMenuOpen] = useState(false);
  const [isSaveModalOpen, setIsSaveModalOpen] = useState(false);
  const [isMyCasesModalOpen, setIsMyCasesModalOpen] = useState(false);
  const [capturePicker, setCapturePicker] = useState<{
    apply: (draft: CaptureImportDraft, describe?: boolean) => boolean | Promise<boolean>;
    source?: RetainedCaptureSelection;
  } | null>(null);
  const [saveMode, setSaveMode] = useState<SaveMode>('save');
  const [modalInitialName, setModalInitialName] = useState(currentCaseName || '');
  const rootRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const dialogTriggerRef = useRef<HTMLButtonElement | null>(null);
  const menuId = useId();

  const closeMenu = () => setMenuOpen(false);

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

  useEffect(() => {
    if (!menuOpen) return;
    const handler = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (rootRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setMenuOpen(false);
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [menuOpen]);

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

  useEffect(() => {
    if (!menuOpen) return;
    if (typeof window === 'undefined') return;
    const raf = window.requestAnimationFrame(() => {
      const firstItem = menuRef.current?.querySelector<HTMLButtonElement>('button[role="menuitem"]:not([disabled])');
      firstItem?.focus?.();
    });
    return () => window.cancelAnimationFrame(raf);
  }, [menuOpen]);

  const focusMenuItem = (direction: 1 | -1) => {
    const items = Array.from(
      menuRef.current?.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]:not([disabled])') ?? [],
    );
    if (!items.length) return;
    const active = document.activeElement as HTMLElement | null;
    const currentIndex = items.findIndex((item) => item === active);
    const nextIndex = currentIndex === -1 ? 0 : (currentIndex + direction + items.length) % items.length;
    items[nextIndex]?.focus?.();
  };

  const openSaveModal = (mode: SaveMode) => {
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

  const menuItemClass = (disabled?: boolean) =>
    clsx(
      'flex w-full items-center gap-2 rounded-md px-3 py-2 text-sm font-medium text-gray-700 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/20 focus-visible:ring-inset',
      disabled ? 'cursor-not-allowed text-gray-400' : 'hover:bg-gray-50 hover:text-gray-900',
    );

  const menuIconClass = (disabled?: boolean) => clsx('h-4 w-4', disabled ? 'text-gray-300' : 'text-gray-500');

  const commonDisabledReason = !isAuthenticated ? 'Sign in required' : null;
  const isAdmin = user?.role === 'admin';

  return (
    <div
      ref={rootRef}
      className="relative"
    >
      <button
        ref={triggerRef}
        type="button"
        onClick={() => setMenuOpen((prev) => !prev)}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            if (menuOpen) {
              event.preventDefault();
              closeMenu();
            }
            return;
          }
          if (event.key === 'ArrowDown' || event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            setMenuOpen(true);
          }
        }}
        className={clsx(
          'inline-flex h-9 w-9 items-center justify-center rounded-lg border border-slate-200 bg-white/90 shadow-sm transition-all',
          'text-slate-600 hover:bg-slate-50 hover:text-slate-900',
          'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/30 focus-visible:ring-offset-1',
        )}
        title="Case actions"
        aria-label="Case actions"
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        aria-controls={menuOpen ? menuId : undefined}
      >
        <MoreVertical className="h-4 w-4" />
      </button>

      {menuOpen && createPortal(
        <div
          ref={menuRef}
          id={menuId}
          role="menu"
          aria-orientation="vertical"
          className="fixed z-50 w-64 max-w-[calc(100vw-1rem)] overflow-y-auto rounded-lg border border-gray-200 bg-white p-1 shadow-xl"
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.preventDefault();
              closeMenu();
              triggerRef.current?.focus?.();
              return;
            }
            if (event.key === 'ArrowDown') {
              event.preventDefault();
              focusMenuItem(1);
              return;
            }
            if (event.key === 'ArrowUp') {
              event.preventDefault();
              focusMenuItem(-1);
              return;
            }
            if (event.key === 'Home') {
              event.preventDefault();
              const first = menuRef.current?.querySelector<HTMLButtonElement>('button[role="menuitem"]:not([disabled])');
              first?.focus?.();
              return;
            }
            if (event.key === 'End') {
              event.preventDefault();
              const items = Array.from(
                menuRef.current?.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]:not([disabled])') ?? [],
              );
              items[items.length - 1]?.focus?.();
            }
          }}
        >
          {onNewCase && (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                onNewCase();
                closeMenu();
              }}
              className={menuItemClass(false)}
            >
              <PlusCircle className={menuIconClass(false)} />
              New Case
            </button>
          )}

          <button
            type="button"
            role="menuitem"
            onClick={() => openMyCases()}
            disabled={!isAuthenticated}
            title={commonDisabledReason || 'Browse and load cases'}
            className={menuItemClass(!isAuthenticated)}
          >
            <FolderOpen className={menuIconClass(!isAuthenticated)} />
            My Cases
          </button>

          {onImportCapture && <button type="button" role="menuitem" disabled={!isAuthenticated}
            title={commonDisabledReason || 'Create an editable draft from a PCAP or PCAPNG file'}
            className={menuItemClass(!isAuthenticated)} onClick={() => openCaptureImport()}>
            <Upload className={menuIconClass(!isAuthenticated)} />Import PCAP
          </button>}

          {retainedCapture && onAddCaptureMessages && <button type="button" role="menuitem" disabled={!isAuthenticated}
            className={menuItemClass(!isAuthenticated)} onClick={() => {
              dialogTriggerRef.current = triggerRef.current;
              setCapturePicker({ source: retainedCapture, apply: draft => onAddCaptureMessages(draft, retainedCapture) });
              closeMenu();
            }}>
            <PlusCircle className={menuIconClass(!isAuthenticated)} />Add from capture
          </button>}

          {isAdmin && (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                if (!isAuthenticated) return;
                onOpenAdmin?.();
                closeMenu();
              }}
              disabled={!isAuthenticated}
              title={commonDisabledReason || 'Review submitted procedure templates'}
              className={menuItemClass(!isAuthenticated)}
            >
              <ClipboardCheck className={menuIconClass(!isAuthenticated)} />
              Procedure Review Queue
            </button>
          )}

          {isAdmin && (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                if (!isAuthenticated) return;
                onOpenAdmin?.();
                closeMenu();
              }}
              disabled={!isAuthenticated}
              title={commonDisabledReason || 'Monitor AI upstream health and models'}
              className={menuItemClass(!isAuthenticated)}
            >
              <Cpu className={menuIconClass(!isAuthenticated)} />
              AI Upstream Monitor
            </button>
          )}

          <div className="my-1 h-px bg-gray-100" />

          <button
            type="button"
            role="menuitem"
            onClick={() => {
              if (!isAuthenticated) return;
              openSaveModal('save');
            }}
            disabled={!isAuthenticated}
            title={commonDisabledReason || 'Save to your cases'}
            className={menuItemClass(!isAuthenticated)}
          >
            <Save className={menuIconClass(!isAuthenticated)} />
            Save Case
          </button>

          <button
            type="button"
            role="menuitem"
            onClick={() => {
              if (!isAuthenticated) return;
              openSaveModal('saveAs');
            }}
            disabled={!isAuthenticated}
            title={commonDisabledReason || 'Duplicate as a new case'}
            className={menuItemClass(!isAuthenticated)}
          >
            <Sparkles className={menuIconClass(!isAuthenticated)} />
            Save As
          </button>

          <button
            type="button"
            role="menuitem"
            onClick={() => {
              if (renameDisabledReason) return;
              openSaveModal('rename');
            }}
            disabled={Boolean(renameDisabledReason)}
            title={renameDisabledReason || 'Rename this case'}
            className={menuItemClass(Boolean(renameDisabledReason))}
          >
            <PenLine className={menuIconClass(Boolean(renameDisabledReason))} />
            Rename
          </button>
        </div>, document.body,
      )}

      <SaveCaseModal
        isOpen={isSaveModalOpen}
        onClose={() => setIsSaveModalOpen(false)}
        onSave={onSave}
        initialName={modalInitialName}
        initialVisibility={currentCaseVisibility}
        mode={saveMode}
      />
      {capturePicker && <Suspense fallback={<p role="status" className="text-xs text-slate-600">Loading capture import…</p>}>
        <CaptureImportDialog source={capturePicker.source} savedCaseId={currentCaseId}
          onClose={() => { setCapturePicker(null); restoreDialogFocus(); }} onImport={capturePicker.apply} />
      </Suspense>}
      <MyCasesModal
        isOpen={isMyCasesModalOpen}
        onClose={() => { setIsMyCasesModalOpen(false); restoreDialogFocus(); }}
        onLoad={onLoad}
      />
    </div>
  );
});

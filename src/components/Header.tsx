import ProcedureRunMenu from './ProcedureRunMenu';
import type { LabRun } from '../utils/labProcedure';
import { PenTool, Eye, Sparkles, User, LogOut, Database, Cpu, Layers, ChevronDown } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useAuth } from '../contexts/useAuth';
import AuthModal from './Auth/AuthModal';
import { sectionsByWorkspace, type Workspace, type Section } from '../hooks/useWorkspaceNavigation';
import { preloadWorkspaceMode } from '../utils/workspaceModules';
import { desktopEnvironment } from '../utils/desktopEnvironment';
import { SegmentedControl } from 'glisse';
import 'glisse/styles.css';

const sectionItems = {
  ai: { label: 'AI Assistant', icon: Sparkles },
  build: { label: 'Build', icon: PenTool },
  preview: { label: 'Preview', icon: Eye },
  truth: { label: 'Truth', icon: Database },
  procedure: { label: 'Procedure', icon: Layers },
};
const preloadSection = (section: Section) => {
  if (section === 'ai' || section === 'preview' || section === 'truth') preloadWorkspaceMode(section);
};

interface HeaderProps {
  workspace: Workspace;
  onWorkspaceChange: (workspace: Workspace) => void;
  onLoadLabRun: (run: LabRun) => void;
  sourceRead?: boolean;
  viewMode: 'build' | 'preview' | 'ai' | 'truth' | 'procedure' | 'admin';
  setViewMode: (mode: 'build' | 'preview' | 'ai' | 'truth' | 'procedure' | 'admin') => void;
  queuePendingCount?: number;
  queueErrorCount?: number;
  onQueueAction?: () => void;
  isPresentationDemo?: boolean;
}

type DefaultAIStatus = {
  ai_chat_provider?: 'codex' | 'upstream';
  busy: boolean;
  in_flight: number;
  limit: number;
  elapsed_secs: number;
  upstreams_total?: number;
  upstreams_available?: number;
  upstreams_disabled?: number;
  upstreams_cooldown?: number;
  retry_after_secs?: number | null;
};

export default function Header({
  workspace,
  onWorkspaceChange,
  viewMode,
  setViewMode,
  queuePendingCount = 0,
  queueErrorCount = 0,
  onQueueAction,
  isPresentationDemo = false,
  onLoadLabRun,
  sourceRead = false,
}: HeaderProps) {
  const { user, logout, isAuthenticated } = useAuth();
  const desktop = desktopEnvironment();
  const showAccountControls = !desktop?.singleUser;
  const openFileMenu = desktop?.openFileMenu;
  const sectionNavRef = useRef<HTMLElement>(null);
  useEffect(() => {
    const viewport = sectionNavRef.current;
    if (!viewport) return;
    const revealSelected = () => {
      const selected = viewport.querySelector<HTMLElement>('[aria-current="page"]');
      if (!selected) return;
      const bounds = viewport.getBoundingClientRect();
      const item = selected.getBoundingClientRect();
      if (item.left < bounds.left) viewport.scrollLeft += item.left - bounds.left;
      else if (item.right > bounds.right) viewport.scrollLeft += item.right - bounds.right;
    };
    revealSelected();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(revealSelected);
    observer?.observe(viewport);
    window.addEventListener('resize', revealSelected);
    return () => { observer?.disconnect(); window.removeEventListener('resize', revealSelected); };
  }, [workspace, viewMode]);
  const isAdmin = user?.role === 'admin';
  type AuthModalMode = 'login' | 'register' | 'verify' | 'forgot' | 'reset';
  type AuthModalState = {
    isOpen: boolean;
    initialMode: AuthModalMode;
    email: string;
    verifyToken: string;
    resetToken: string;
  };
  const [authModalState, setAuthModalState] = useState<AuthModalState>(() => {
    const fallback: AuthModalState = {
      isOpen: false,
      initialMode: 'login',
      email: '',
      verifyToken: '',
      resetToken: '',
    };
    if (!showAccountControls || typeof window === 'undefined') return fallback;
    try {
      const url = new URL(window.location.href);
      const emailParam = url.searchParams.get('email') || '';
      const verifyTokenParam = url.searchParams.get('verifyToken') || url.searchParams.get('token') || '';
      const pathname = url.pathname.toLowerCase();
      const isVerify =
        Boolean(verifyTokenParam) &&
        (url.searchParams.has('verifyToken') || pathname.includes('verify') || pathname.includes('auth/verify'));
      const resetTokenParam = url.searchParams.get('resetToken') || url.searchParams.get('token') || '';
      const isReset = Boolean(resetTokenParam) && pathname.includes('reset-password');

      if (isVerify) {
        return {
          isOpen: true,
          initialMode: 'verify',
          email: emailParam,
          verifyToken: verifyTokenParam,
          resetToken: '',
        };
      }
      if (isReset) {
        return {
          isOpen: true,
          initialMode: 'reset',
          email: emailParam,
          verifyToken: '',
          resetToken: resetTokenParam,
        };
      }
      return fallback;
    } catch {
      return fallback;
    }
  });

  const queueStatus = queueErrorCount > 0 ? 'error' : queuePendingCount > 0 ? 'pending' : null;
  const queueSummary =
    queueStatus === 'error'
      ? `Failed to save ${queueErrorCount} messages`
      : queueStatus === 'pending'
        ? `Saving ${queuePendingCount} messages`
        : null;

  const [serverChatProvider, setServerChatProvider] = useState<'codex' | 'upstream' | null>(null);
  const [defaultAIStatus, setDefaultAIStatus] = useState<DefaultAIStatus | null>(null);
  const [defaultAIStatusError, setDefaultAIStatusError] = useState<string | null>(null);
  const pollTimerRef = useRef<number | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetch('/api/config')
      .then((res) => (res.ok ? res.json() : null))
      .then((data: unknown) => {
        if (!data || typeof data !== 'object' || Array.isArray(data)) return;
        const provider = (data as { ai_chat_provider?: unknown }).ai_chat_provider;
        if (!cancelled && (provider === 'codex' || provider === 'upstream')) {
          setServerChatProvider(provider);
        }
      })
      .catch(() => {});

    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    let inFlight = false;

    const shouldPollFast = viewMode === 'ai';
    const intervalMs = shouldPollFast ? 2000 : 15000;

    const load = async () => {
      if (cancelled) return;
      if (inFlight) return;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;

      inFlight = true;
      try {
        const res = await fetch('/api/ai/default/status');
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data: unknown = await res.json();
        if (cancelled || !data || typeof data !== 'object' || Array.isArray(data)) return;
        const payload = data as Partial<DefaultAIStatus>;
        const busy = Boolean(payload.busy);
        const in_flight =
          typeof payload.in_flight === 'number' && Number.isFinite(payload.in_flight) ? payload.in_flight : busy ? 1 : 0;
        const limit = typeof payload.limit === 'number' && Number.isFinite(payload.limit) ? payload.limit : 1;
        const elapsed_secs =
          typeof payload.elapsed_secs === 'number' && Number.isFinite(payload.elapsed_secs)
            ? Math.max(0, Math.floor(payload.elapsed_secs))
            : 0;
        setDefaultAIStatus({
          ai_chat_provider:
            payload.ai_chat_provider === 'codex' || payload.ai_chat_provider === 'upstream'
              ? payload.ai_chat_provider
              : undefined,
          busy,
          in_flight,
          limit,
          elapsed_secs,
          upstreams_total:
            typeof payload.upstreams_total === 'number' && Number.isFinite(payload.upstreams_total) ? payload.upstreams_total : undefined,
          upstreams_available:
            typeof payload.upstreams_available === 'number' && Number.isFinite(payload.upstreams_available)
              ? payload.upstreams_available
              : undefined,
          upstreams_disabled:
            typeof payload.upstreams_disabled === 'number' && Number.isFinite(payload.upstreams_disabled)
              ? payload.upstreams_disabled
              : undefined,
          upstreams_cooldown:
            typeof payload.upstreams_cooldown === 'number' && Number.isFinite(payload.upstreams_cooldown)
              ? payload.upstreams_cooldown
              : undefined,
          retry_after_secs:
            typeof payload.retry_after_secs === 'number' && Number.isFinite(payload.retry_after_secs)
              ? payload.retry_after_secs
              : payload.retry_after_secs === null
                ? null
                : undefined,
        });
        setDefaultAIStatusError(null);
      } catch (error: unknown) {
        if (cancelled) return;
        const message =
          typeof error === 'string' ? error : error instanceof Error ? error.message : 'status_unavailable';
        setDefaultAIStatus(null);
        setDefaultAIStatusError(message);
      } finally {
        inFlight = false;
      }
    };

    const start = () => {
      if (typeof window === 'undefined') return;
      if (pollTimerRef.current) window.clearInterval(pollTimerRef.current);
      void load();
      pollTimerRef.current = window.setInterval(() => {
        void load();
      }, intervalMs);
    };

    const handleVisibilityChange = () => {
      if (typeof document === 'undefined') return;
      if (document.visibilityState === 'visible') {
        void load();
      }
    };

    start();
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibilityChange);
    }
    return () => {
      cancelled = true;
      if (typeof window !== 'undefined' && pollTimerRef.current) {
        window.clearInterval(pollTimerRef.current);
        pollTimerRef.current = null;
      }
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibilityChange);
      }
    };
  }, [viewMode]);

  const defaultAIBadge = (() => {
    if (serverChatProvider === 'codex') {
      return {
        label: 'AI: Codex',
        dotClass: 'bg-sky-600',
        containerClass: 'border-sky-200 bg-sky-50 text-sky-800',
        title: 'AI questions are routed to Codex on the server. Availability is confirmed when a response completes.',
      };
    }
    if (defaultAIStatusError) {
      return {
        label: 'Default AI: Unknown',
        dotClass: 'bg-gray-300',
        containerClass: 'border-gray-200 bg-gray-50 text-gray-700',
        title: `Default AI availability check failed: ${defaultAIStatusError}`,
      };
    }
    if (!defaultAIStatus) {
      return {
        label: 'Default AI: ...',
        dotClass: 'bg-gray-300',
        containerClass: 'border-gray-200 bg-gray-50 text-gray-700',
        title: 'Checking default AI availability...',
      };
    }
    if (defaultAIStatus.ai_chat_provider === 'codex') {
      return {
        label: 'AI: Codex',
        dotClass: 'bg-sky-600',
        containerClass: 'border-sky-200 bg-sky-50 text-sky-800',
        title: 'AI questions are routed to Codex on the server. Availability is confirmed when a response completes.',
      };
    }
    const totalUpstreams =
      typeof defaultAIStatus.upstreams_total === 'number' && Number.isFinite(defaultAIStatus.upstreams_total)
        ? defaultAIStatus.upstreams_total
        : null;
    const availableUpstreams =
      typeof defaultAIStatus.upstreams_available === 'number' && Number.isFinite(defaultAIStatus.upstreams_available)
        ? defaultAIStatus.upstreams_available
        : null;
    const retryAfter =
      typeof defaultAIStatus.retry_after_secs === 'number' && Number.isFinite(defaultAIStatus.retry_after_secs)
        ? Math.max(0, Math.floor(defaultAIStatus.retry_after_secs))
        : null;

    if (defaultAIStatus.limit <= 0 || totalUpstreams === 0) {
      return {
        label: 'Default AI: Not configured',
        dotClass: 'bg-gray-300',
        containerClass: 'border-gray-200 bg-gray-50 text-gray-700',
        title: 'No upstreams are configured for server default AI. Configure Admin → AI → Upstreams.',
      };
    }

    if (availableUpstreams === 0) {
      const extra = retryAfter ? ` (retry after ~${retryAfter}s)` : '';
      return {
        label: `Default AI: Cooling${extra}`,
        dotClass: 'bg-amber-500 animate-pulse',
        containerClass: 'border-amber-200 bg-amber-50 text-amber-800',
        title: 'All upstreams are disabled or in cooldown (rate-limited/error). Default AI will resume automatically.',
      };
    }
    if (defaultAIStatus.busy) {
      const elapsed = defaultAIStatus.elapsed_secs ? ` (${defaultAIStatus.elapsed_secs}s)` : '';
      const occupancy =
        defaultAIStatus.limit > 0 ? ` (${defaultAIStatus.in_flight}/${defaultAIStatus.limit})` : '';
      return {
        label: `Default AI: Busy${occupancy}${elapsed}`,
        dotClass: 'bg-amber-500 animate-pulse',
        containerClass: 'border-amber-200 bg-amber-50 text-amber-800',
        title: 'Default AI is currently handling other requests. Please try again shortly.',
      };
    }
    const poolHint =
      typeof availableUpstreams === 'number' && typeof totalUpstreams === 'number'
        ? ` (${availableUpstreams}/${totalUpstreams} upstreams)`
        : '';
    return {
      label: `Default AI: Available${poolHint}`,
      dotClass: 'bg-emerald-500',
      containerClass: 'border-emerald-200 bg-emerald-50 text-emerald-700',
      title: 'Default AI is currently available.',
    };
  })();

  return (
    <header className={`callflow-header h-16 bg-white border-b border-gray-200 flex items-center justify-between px-6 shrink-0 z-50${openFileMenu ? ' callflow-header--window' : ''}`}>
      <div className="callflow-header-navigation">
        <div className="callflow-header-workspace">
        {openFileMenu && (
          <button className="callflow-file-menu" type="button" aria-haspopup="menu"
            onClick={event => {
              const { left, bottom } = event.currentTarget.getBoundingClientRect();
              openFileMenu(left, bottom);
            }}>
            File <ChevronDown size={12} aria-hidden="true" />
          </button>
        )}
        {openFileMenu ? <SegmentedControl data-theme="light" className="studio-glass-workspace" aria-label="Workspace"
          value={workspace} items={[{ value: 'explore', label: 'Explore' }, { value: 'studio', label: 'Studio' }]}
          onValueChange={value => { if (value === 'explore' || value === 'studio') onWorkspaceChange(value); }} />
        : <div className="callflow-workspace-switch" role="group" aria-label="Workspace">
          {(['explore', 'studio'] as const).map(option => (
            <button key={option} type="button" aria-pressed={workspace === option}
              onClick={() => onWorkspaceChange(option)} className="callflow-workspace-option">
              {option === 'explore' ? 'Explore' : 'Studio'}
            </button>
          ))}
        </div>}
        </div>
        <div className="callflow-nav-divider" aria-hidden="true" />
        <nav ref={sectionNavRef} className="callflow-section-viewport" aria-label={`${workspace === 'explore' ? 'Explore' : 'Studio'} sections`}>
          <div className="callflow-main-nav">
            {sectionsByWorkspace[workspace].map(mode => {
              const { label, icon: Icon } = sectionItems[mode];
              return <button key={mode} type="button" aria-label={label} title={label}
                aria-current={viewMode === mode ? 'page' : undefined}
                onPointerEnter={() => preloadSection(mode)} onFocus={() => preloadSection(mode)}
                onClick={() => setViewMode(mode)} className="callflow-nav-button">
                <Icon size={18} aria-hidden="true" />
                <span aria-hidden="true" className={mode === 'ai' ? 'callflow-nav-label-full' : undefined}>{label}</span>
                {mode === 'ai' && <span aria-hidden="true" className="callflow-nav-label-short">AI</span>}
              </button>;
            })}
          </div>
        </nav>
        <div className={`callflow-ai-status ${viewMode !== 'ai' ? 'callflow-ai-status--secondary' : ''} inline-flex items-center gap-2 rounded-full border px-3 py-1 text-xs font-semibold ${defaultAIBadge.containerClass}`}
          title={defaultAIBadge.title} role="status">
          <span className={`h-2 w-2 rounded-full ${defaultAIBadge.dotClass}`} />
          <Cpu className="h-3.5 w-3.5" />
          <span>{defaultAIBadge.label}</span>
        </div>
      </div>

      {/* Right Side Actions */}
      <div className="callflow-header-actions flex items-center space-x-4">
        {isAdmin && !isPresentationDemo && (
          <button type="button" aria-label="Admin" title="Admin" onClick={() => setViewMode('admin')}
            aria-current={viewMode === 'admin' ? 'page' : undefined}
            className="flex items-center gap-2 text-sm text-gray-500 hover:text-gray-900 focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500">
            <Cpu className="h-4 w-4" /><span>Admin</span>
          </button>
        )}
        {queueSummary && (
          <button
            type="button"
            onClick={() => onQueueAction?.()}
            className={`inline-flex items-center gap-2 rounded-full px-3 py-1 text-xs font-medium ${
              queueStatus === 'error'
                ? 'bg-red-50 text-red-700 border border-red-200'
                : 'bg-amber-50 text-amber-700 border border-amber-200'
            }`}
            title={
              queueStatus === 'error'
                ? 'Some messages failed to save. Click to try again.'
                : 'Messages are being saved in the background. Click to flush now.'
            }
          >
            <span
              className={`h-2 w-2 rounded-full ${
                queueStatus === 'error' ? 'bg-red-500' : 'bg-amber-400'
              }`}
            />
            <span>{queueSummary}</span>
          </button>
        )}
         {!isPresentationDemo && <div className="callflow-run-menu"><ProcedureRunMenu sourceRead={sourceRead} onLoad={onLoadLabRun} onOpenCatalog={() => { void setViewMode('procedure'); }} /></div>}
         {showAccountControls && (isAuthenticated ? (
                  <div className="flex items-center gap-2">
                     <div className="h-8 w-8 rounded-full bg-gradient-to-tr from-blue-500 to-cyan-400 shadow-sm flex items-center justify-center text-white font-medium text-xs border-2 border-white ring-1 ring-gray-100">
                         {user?.email?.[0].toUpperCase()}
                    </div>
                    <button
                        onClick={logout}
                        className="text-gray-500 hover:text-red-600 transition-colors"
                        title="Logout"
                        aria-label="Logout"
                    >
                        <LogOut className="w-5 h-5" />
                    </button>
                 </div>
         ) : (
            <button
                onClick={() => {
                  setAuthModalState({
                    isOpen: true,
                    initialMode: 'login',
                    email: '',
                    verifyToken: '',
                    resetToken: '',
                  });
                }}
                className="flex items-center h-9 px-4 rounded-md bg-blue-600 text-white text-sm font-medium hover:bg-blue-700 transition-colors shadow-sm"
            >
                <User className="w-4 h-4 mr-2" />
                Sign In
            </button>
         ))}

      </div>

      {openFileMenu && <div className="callflow-window-drag-region" aria-hidden="true" />}

       {showAccountControls && <AuthModal
         isOpen={authModalState.isOpen}
         onClose={() => setAuthModalState((prev) => ({ ...prev, isOpen: false }))}
         initialMode={authModalState.initialMode}
         initialEmail={authModalState.email || undefined}
         initialVerifyToken={authModalState.verifyToken || undefined}
         initialResetToken={authModalState.resetToken || undefined}
       />}
     </header>
  );
}

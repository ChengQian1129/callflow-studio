import clsx from 'clsx';
import { AIPerformanceMonitor } from './AIPerformanceModal';
import { ProcedureReviewQueuePanel } from './CaseManager/ProcedureReviewQueueModal';
import AdminAppSettingsPanel from './AdminAppSettingsPanel';

export interface AdminViewProps {
  token: string | null;
  user: { role?: string } | null;
  adminSection: 'ai' | 'procedures' | 'settings';
  setAdminSection: (section: 'ai' | 'procedures' | 'settings') => void;
}

export function AdminView({ token, user, adminSection, setAdminSection }: AdminViewProps) {
  const canAccess = Boolean(token && user?.role === 'admin');
  const sectionLabel = adminSection === 'ai' ? 'AI Upstreams' : adminSection === 'procedures' ? 'Procedure Review' : 'App Settings';

  return (
    <div className="flex h-full bg-background overflow-hidden">
      <div className="hidden lg:flex w-60 shrink-0 border-r border-gray-200 bg-white">
        <div className="flex w-full flex-col p-4">
          <div className="text-xs font-semibold uppercase tracking-wide text-gray-400">Admin</div>
          <div className="mt-3 space-y-1">
            <button type="button" onClick={() => setAdminSection('ai')} className={clsx('w-full rounded-lg px-3 py-2 text-left text-sm font-semibold transition', adminSection === 'ai' ? 'bg-blue-50 text-blue-700' : 'text-gray-700 hover:bg-gray-50')}>
              AI Upstreams
            </button>
            <button type="button" onClick={() => setAdminSection('procedures')} className={clsx('w-full rounded-lg px-3 py-2 text-left text-sm font-semibold transition', adminSection === 'procedures' ? 'bg-blue-50 text-blue-700' : 'text-gray-700 hover:bg-gray-50')}>
              Procedure Review
            </button>
            <button type="button" onClick={() => setAdminSection('settings')} className={clsx('w-full rounded-lg px-3 py-2 text-left text-sm font-semibold transition', adminSection === 'settings' ? 'bg-blue-50 text-blue-700' : 'text-gray-700 hover:bg-gray-50')}>
              App Settings
            </button>
          </div>
        </div>
      </div>

      <div className="flex-1 min-w-0 overflow-hidden bg-gray-50/30">
        <div className="border-b border-gray-200 bg-white px-6 py-4">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <div className="text-lg font-semibold text-gray-900">Admin · {sectionLabel}</div>
              <div className="mt-1 text-sm text-gray-500">Admin tools and monitors</div>
            </div>
            <div className="flex rounded-full bg-gray-100 p-1 text-xs font-semibold text-gray-700 lg:hidden">
              <button type="button" onClick={() => setAdminSection('ai')} className={clsx('rounded-full px-3 py-1 transition', adminSection === 'ai' ? 'bg-white shadow' : 'hover:text-gray-900')}>AI</button>
              <button type="button" onClick={() => setAdminSection('procedures')} className={clsx('rounded-full px-3 py-1 transition', adminSection === 'procedures' ? 'bg-white shadow' : 'hover:text-gray-900')}>Procedures</button>
              <button type="button" onClick={() => setAdminSection('settings')} className={clsx('rounded-full px-3 py-1 transition', adminSection === 'settings' ? 'bg-white shadow' : 'hover:text-gray-900')}>Settings</button>
            </div>
          </div>
        </div>
        <div className="h-full overflow-y-auto custom-scrollbar p-6">
          <div className={clsx('mx-auto w-full max-w-6xl', canAccess ? '' : 'opacity-90')}>
              {adminSection === 'ai' ? (
                <AIPerformanceMonitor variant="page" />
              ) : adminSection === 'procedures' ? (
                <ProcedureReviewQueuePanel variant="page" />
              ) : (
                <AdminAppSettingsPanel variant="page" />
              )}
          </div>
        </div>
      </div>
    </div>
  );
}

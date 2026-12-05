import { useCallback, useEffect, useMemo, useState, type Ref } from 'react';
import { Loader2, CheckCircle2, XCircle, Sparkles } from 'lucide-react';
import clsx from 'clsx';
import { useAuth } from '../../contexts/useAuth';
import { useFocusTrap } from '../../hooks/useFocusTrap';
import { useBodyScrollLock } from '../../hooks/useBodyScrollLock';
import { useConfirm } from '../../contexts/useConfirm';

type ReviewQueueItem = {
  id: number;
  name: string;
  is_public: boolean;
  updated_at?: string | null;
  created_at?: string | null;
  owner?: { id: number; email: string } | null;
  step_count?: number;
  meta?: Record<string, unknown>;
};

interface ProcedureReviewQueueModalProps {
  isOpen: boolean;
  onClose: () => void;
}

type ProcedureReviewQueueVariant = 'modal' | 'page';

interface ProcedureReviewQueuePanelProps {
  variant?: ProcedureReviewQueueVariant;
  containerRef?: Ref<HTMLDivElement>;
  onClose?: () => void;
}

export function ProcedureReviewQueuePanel({ variant = 'page', containerRef, onClose }: ProcedureReviewQueuePanelProps) {
  const { token, user } = useAuth();
  const { confirm } = useConfirm();

  const [items, setItems] = useState<ReviewQueueItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [busyCaseId, setBusyCaseId] = useState<number | null>(null);

  const isAdmin = user?.role === 'admin';

  const fetchQueue = useCallback(async () => {
    if (!token || !isAdmin) return;
    setLoading(true);
    setError('');
    try {
      const res = await fetch('/api/admin/procedures/review-queue?status=submitted', {
        headers: { Authorization: `Bearer ${token}` },
      });
      const data: unknown = await res.json();
      if (!res.ok) {
        const message =
          data && typeof data === 'object' && 'message' in data && typeof (data as { message: unknown }).message === 'string'
            ? (data as { message: string }).message
            : 'Failed to fetch review queue';
        throw new Error(message);
      }
      const list =
        data && typeof data === 'object' && 'items' in data && Array.isArray((data as { items: unknown }).items)
          ? ((data as { items: unknown[] }).items as ReviewQueueItem[])
          : [];
      setItems(list);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
      setItems([]);
    } finally {
      setLoading(false);
    }
  }, [isAdmin, token]);

  useEffect(() => {
    void fetchQueue();
  }, [fetchQueue]);

  const actOnCase = useCallback(
    async (caseId: number, action: 'approve_public' | 'approve_private' | 'reject' | 'ai_review') => {
      if (!token || !isAdmin) return;
      if (busyCaseId) return;

      if (action !== 'ai_review') {
        const ok = await confirm({
          title: action === 'reject' ? 'Reject this procedure?' : 'Approve this procedure?',
          description:
            action === 'approve_public'
              ? 'This will approve and publish it to the public procedure library.'
              : action === 'approve_private'
                ? 'This will approve it but keep it private.'
                : 'This will reject it and keep it private.',
          confirmText: action === 'reject' ? 'Reject' : 'Approve',
          cancelText: 'Cancel',
          tone: action === 'reject' ? 'danger' : 'default',
        });
        if (!ok) return;
      }

      setBusyCaseId(caseId);
      setError('');
      try {
        if (action === 'ai_review') {
          const res = await fetch(`/api/cases/${caseId}/ai-review`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
            body: JSON.stringify({}),
          });
          const data: unknown = await res.json();
          if (!res.ok) {
            const message =
              data && typeof data === 'object' && 'message' in data && typeof (data as { message: unknown }).message === 'string'
                ? (data as { message: string }).message
                : 'Failed to run AI review';
            throw new Error(message);
          }
          await fetchQueue();
          return;
        }

        const decision = action === 'reject' ? 'reject' : 'approve';
        const publish = action === 'approve_public';
        const res = await fetch(`/api/admin/procedures/${caseId}/review`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({ decision, publish }),
        });
        const data: unknown = await res.json();
        if (!res.ok) {
          const message =
            data && typeof data === 'object' && 'message' in data && typeof (data as { message: unknown }).message === 'string'
              ? (data as { message: string }).message
              : 'Failed to review procedure';
          throw new Error(message);
        }
        await fetchQueue();
      } catch (err: unknown) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusyCaseId(null);
      }
    },
    [busyCaseId, confirm, fetchQueue, isAdmin, token],
  );

  const emptyLabel = useMemo(() => {
    if (!isAdmin) return 'Admin access required.';
    if (!token) return 'Sign in required.';
    return 'No submitted procedures.';
  }, [isAdmin, token]);

  return (
    <div
      ref={containerRef}
      role={variant === 'modal' ? 'dialog' : undefined}
      aria-modal={variant === 'modal' ? true : undefined}
      aria-labelledby="procedure-review-queue-title"
      tabIndex={variant === 'modal' ? -1 : undefined}
      className={clsx(
        'rounded-lg bg-white p-6 flex flex-col',
        variant === 'modal' ? 'w-[860px] max-h-[82vh] shadow-xl' : 'w-full border border-gray-200 shadow-sm',
      )}
      onPointerDown={(event) => event.stopPropagation()}
    >
      <div className="flex items-center justify-between mb-4">
        <h2 id="procedure-review-queue-title" className="text-xl font-bold text-gray-800">
          Procedure Review Queue
        </h2>
        {variant === 'modal' && onClose && (
          <button onClick={onClose} className="text-gray-500 hover:text-gray-700" aria-label="Close">
            &times;
          </button>
        )}
      </div>

      {error && <div className="mb-4 rounded bg-red-100 px-4 py-2 text-sm text-red-700">{error}</div>}

      <div className="flex items-center justify-between mb-3">
        <button
          type="button"
          className="rounded-md border border-gray-200 bg-white px-3 py-1.5 text-sm font-semibold text-gray-700 hover:bg-gray-50 disabled:opacity-50"
          onClick={() => void fetchQueue()}
          disabled={loading}
        >
          {loading ? 'Loading…' : 'Refresh'}
        </button>
        <div className="text-xs text-gray-500">{items.length} items</div>
      </div>

      {loading ? (
        <div className="flex justify-center py-10">
          <Loader2 className="h-8 w-8 animate-spin text-blue-600" />
        </div>
      ) : items.length === 0 ? (
        <div className="flex-1 flex items-center justify-center text-gray-500 text-sm">{emptyLabel}</div>
      ) : (
        <div className="flex-1 overflow-y-auto custom-scrollbar space-y-2">
          {items.map((item) => {
            const meta = item.meta && typeof item.meta === 'object' ? item.meta : {};
            const submittedAt = typeof meta.submittedAt === 'string' ? meta.submittedAt : null;
            const aiReview =
              meta.aiReview && typeof meta.aiReview === 'object'
                ? (meta.aiReview as { verdict?: unknown; score?: unknown })
                : null;
            const verdict = typeof aiReview?.verdict === 'string' ? aiReview.verdict : null;
            const score = typeof aiReview?.score === 'number' && Number.isFinite(aiReview.score) ? Math.round(aiReview.score) : null;
            const verdictClass =
              verdict === 'pass'
                ? 'border-green-200 bg-green-50 text-green-700'
                : verdict === 'needs_fix'
                  ? 'border-amber-200 bg-amber-50 text-amber-700'
                  : verdict === 'reject'
                    ? 'border-red-200 bg-red-50 text-red-700'
                    : 'border-gray-200 bg-gray-50 text-gray-600';
            const busy = busyCaseId === item.id;
            return (
              <div key={item.id} className="rounded-lg border border-gray-200 bg-white px-4 py-3">
                <div className="flex items-start justify-between gap-4">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <div className="truncate font-semibold text-gray-900" title={item.name}>
                        {item.name}
                      </div>
                      {verdict && (
                        <span className={clsx('rounded-full border px-2 py-0.5 text-[10px] font-semibold', verdictClass)}>
                          {verdict.toUpperCase()}
                          {score !== null ? ` · ${score}` : ''}
                        </span>
                      )}
                    </div>
                    <div className="mt-1 text-xs text-gray-500">
                      Owner: {item.owner?.email || 'unknown'} · Steps: {item.step_count ?? 0}
                      {submittedAt ? ` · Submitted: ${new Date(submittedAt).toLocaleString()}` : ''}
                    </div>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      type="button"
                      className="rounded-md border border-gray-200 bg-white px-2.5 py-1.5 text-xs font-semibold text-gray-700 hover:bg-gray-50 disabled:opacity-50"
                      onClick={() => void actOnCase(item.id, 'ai_review')}
                      disabled={busy}
                      title="Run AI review"
                    >
                      <Sparkles className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      className="inline-flex items-center gap-1.5 rounded-md bg-green-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-green-700 disabled:opacity-50"
                      onClick={() => void actOnCase(item.id, 'approve_public')}
                      disabled={busy}
                    >
                      <CheckCircle2 className="h-4 w-4" />
                      Approve & Publish
                    </button>
                    <button
                      type="button"
                      className="inline-flex items-center gap-1.5 rounded-md border border-green-200 bg-white px-3 py-1.5 text-xs font-semibold text-green-700 hover:bg-green-50 disabled:opacity-50"
                      onClick={() => void actOnCase(item.id, 'approve_private')}
                      disabled={busy}
                    >
                      <CheckCircle2 className="h-4 w-4" />
                      Approve (Private)
                    </button>
                    <button
                      type="button"
                      className="inline-flex items-center gap-1.5 rounded-md border border-red-200 bg-white px-3 py-1.5 text-xs font-semibold text-red-700 hover:bg-red-50 disabled:opacity-50"
                      onClick={() => void actOnCase(item.id, 'reject')}
                      disabled={busy}
                    >
                      <XCircle className="h-4 w-4" />
                      Reject
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

export default function ProcedureReviewQueueModal({ isOpen, onClose }: ProcedureReviewQueueModalProps) {
  const dialogRef = useFocusTrap<HTMLDivElement>(isOpen, onClose);
  useBodyScrollLock(isOpen);

  if (!isOpen) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 animate-modal-backdrop"
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <ProcedureReviewQueuePanel variant="modal" containerRef={dialogRef} onClose={onClose} />
    </div>
  );
}


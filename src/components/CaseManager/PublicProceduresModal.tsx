import { useCallback, useEffect, useMemo, useState } from 'react';
import clsx from 'clsx';
import { Loader2, Search, X, Download, GripVertical, ChevronRight, Tag } from 'lucide-react';
import { useFocusTrap } from '../../hooks/useFocusTrap';
import { useBodyScrollLock } from '../../hooks/useBodyScrollLock';
import type { ProcedureLibraryItem, PublicProcedureListResponse } from '../../types/procedure';
import type { TestStep } from '../../types/ie';

type PublicProcedureItem = ProcedureLibraryItem & {
  stepCount?: number;
  updatedAt?: string;
  createdAt?: string;
};

interface PublicProceduresModalProps {
  isOpen: boolean;
  onClose: () => void;
  onInsert?: (procedure: ProcedureLibraryItem) => void;
}

export default function PublicProceduresModal({ isOpen, onClose, onInsert }: PublicProceduresModalProps) {
  useBodyScrollLock(isOpen);
  const dialogRef = useFocusTrap<HTMLDivElement>(isOpen, onClose);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [q, setQ] = useState('');
  const [items, setItems] = useState<PublicProcedureItem[]>([]);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [tag, setTag] = useState<string>('');
  const [sort, setSort] = useState<'updated_at' | 'score' | 'steps'>('updated_at');
  const [order, setOrder] = useState<'desc' | 'asc'>('desc');

  const fetchList = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const query = new URLSearchParams();
      if (q.trim()) query.set('q', q.trim());
      if (tag.trim()) query.set('tag', tag.trim());
      query.set('sort', sort);
      query.set('order', order);
      query.set('limit', '200');
      query.set('includeSteps', '1');
      const res = await fetch(`/api/procedures/public?${query.toString()}`);
      const data = (await res.json()) as PublicProcedureListResponse & { message?: string };
      if (!res.ok) throw new Error(data?.message || 'Failed to load public procedures');
      const mapped: PublicProcedureItem[] = (data.items || []).map((row) => {
        const ownerEmail = row.owner?.email || undefined;
        const metaObj = row.meta && typeof row.meta === 'object' && !Array.isArray(row.meta) ? (row.meta as Record<string, unknown>) : {};
        const aiReview = metaObj.aiReview;
        const aiReviewAt = typeof metaObj.aiReviewAt === 'string' ? metaObj.aiReviewAt : undefined;
        const reviewStatus = typeof metaObj.reviewStatus === 'string' ? metaObj.reviewStatus : undefined;
        return {
          caseId: row.id,
          title: row.name,
          steps: Array.isArray(row.steps) ? (row.steps as TestStep[]) : [],
          source: 'public',
          isPublic: true,
          ownerEmail,
          updatedAt: row.updated_at || undefined,
          createdAt: row.created_at || undefined,
          stepCount: row.step_count,
          aiReview: aiReview && typeof aiReview === 'object' && !Array.isArray(aiReview) ? (aiReview as ProcedureLibraryItem['aiReview']) : undefined,
          aiReviewAt,
          reviewStatus,
        };
      });
      setItems(mapped);
      setSelectedId((prev) => {
        if (prev && mapped.some((it) => it.caseId === prev)) return prev;
        return mapped[0]?.caseId ?? null;
      });
    } catch (err: unknown) {
      setItems([]);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [order, q, sort, tag]);

  useEffect(() => {
    if (!isOpen) return;
    setSelectedId(null);
    void fetchList();
  }, [fetchList, isOpen]);

  const availableTags = useMemo(() => {
    const tags = new Map<string, number>();
    for (const item of items) {
      const suggested = item.aiReview?.suggested_tags || [];
      if (!Array.isArray(suggested)) continue;
      for (const t of suggested) {
        const key = String(t || '').trim();
        if (!key) continue;
        tags.set(key, (tags.get(key) || 0) + 1);
      }
    }
    return Array.from(tags.entries())
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 30);
  }, [items]);

  const filtered = useMemo(() => items, [items]);

  const selected = useMemo(() => filtered.find((it) => it.caseId === selectedId) || null, [filtered, selectedId]);

  if (!isOpen) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 px-4 animate-modal-backdrop"
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="public-procedures-title"
        tabIndex={-1}
        className="w-full max-w-5xl max-h-[85vh] rounded-2xl bg-white shadow-2xl flex flex-col overflow-hidden animate-modal-content"
        onPointerDown={(event) => event.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-gray-100 px-5 py-4">
          <div className="min-w-0">
            <h2 id="public-procedures-title" className="text-lg font-bold text-gray-900">
              Public Procedure Library
            </h2>
            <p className="mt-0.5 text-xs text-gray-500">Browse approved public procedure templates.</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-full border border-gray-200 p-2 text-gray-500 hover:text-gray-900 hover:bg-gray-50"
            aria-label="Close"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex items-center gap-3 border-b border-gray-100 px-5 py-3">
          <div className="relative flex-1">
            <div className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-gray-400">
              <Search className="h-4 w-4" />
            </div>
            <input
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="Search by title or owner…"
              className="w-full rounded-lg border border-gray-200 bg-white pl-9 pr-3 py-2 text-sm text-gray-800 outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-500/10"
            />
          </div>
          <div className="hidden md:flex items-center gap-2">
            <div className="flex items-center gap-2 rounded-lg border border-gray-200 bg-white px-2 py-1.5">
              <Tag className="h-4 w-4 text-gray-400" />
              <select
                value={tag}
                onChange={(e) => setTag(e.target.value)}
                className="bg-transparent text-sm text-gray-700 outline-none"
                aria-label="Tag filter"
              >
                <option value="">All tags</option>
                {availableTags.map(([t, count]) => (
                  <option key={t} value={t}>
                    {t} ({count})
                  </option>
                ))}
              </select>
            </div>
            <select
              value={sort}
              onChange={(e) => setSort(e.target.value as typeof sort)}
              className="rounded-lg border border-gray-200 bg-white px-3 py-2 text-sm text-gray-700 outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-500/10"
              aria-label="Sort"
            >
              <option value="updated_at">Sort: Updated</option>
              <option value="score">Sort: Score</option>
              <option value="steps">Sort: Steps</option>
            </select>
            <select
              value={order}
              onChange={(e) => setOrder(e.target.value as typeof order)}
              className="rounded-lg border border-gray-200 bg-white px-3 py-2 text-sm text-gray-700 outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-500/10"
              aria-label="Order"
            >
              <option value="desc">Desc</option>
              <option value="asc">Asc</option>
            </select>
          </div>
          <button
            type="button"
            onClick={() => void fetchList()}
            disabled={loading}
            className="inline-flex items-center gap-2 rounded-lg border border-gray-200 bg-white px-3 py-2 text-sm font-semibold text-gray-700 hover:bg-gray-50 disabled:opacity-50"
          >
            {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />}
            Refresh
          </button>
        </div>

        {error && <div className="px-5 pt-4 text-sm text-red-700">{error}</div>}

        <div className="flex-1 min-h-0 overflow-hidden px-5 py-4">
          {loading ? (
            <div className="flex justify-center py-16">
              <Loader2 className="h-8 w-8 animate-spin text-blue-600" />
            </div>
          ) : filtered.length === 0 ? (
            <div className="text-center text-gray-500 py-16 text-sm">No public procedures found.</div>
          ) : (
            <div className="h-full grid grid-cols-1 md:grid-cols-3 gap-4">
              <div className="md:col-span-2 min-h-0 overflow-y-auto custom-scrollbar pr-1 space-y-2">
                {filtered.map((proc) => {
                  const verdict = proc.aiReview?.verdict;
                  const score = typeof proc.aiReview?.score === 'number' ? Math.round(proc.aiReview.score) : null;
                  const badgeClass =
                    verdict === 'pass'
                      ? 'border-green-200 bg-green-50 text-green-700'
                      : verdict === 'needs_fix'
                        ? 'border-amber-200 bg-amber-50 text-amber-700'
                        : verdict === 'reject'
                          ? 'border-red-200 bg-red-50 text-red-700'
                          : 'border-gray-200 bg-gray-50 text-gray-600';
                  const isSelected = selectedId === proc.caseId;
                  const tags = Array.isArray(proc.aiReview?.suggested_tags) ? proc.aiReview?.suggested_tags : [];
                  return (
                    <div
                      key={proc.caseId}
                      className={clsx(
                        'flex items-center justify-between gap-4 rounded-xl border bg-white px-4 py-3 hover:shadow-sm',
                        isSelected ? 'border-blue-200 ring-2 ring-blue-500/10' : 'border-gray-200',
                      )}
                      draggable={Boolean(onInsert)}
                      onDragStart={(event) => {
                        if (!onInsert) return;
                        event.dataTransfer.setData(
                          'application/x-procedure',
                          JSON.stringify({
                            id: `case-${proc.caseId}`,
                            title: proc.title,
                            steps: proc.steps,
                            source: 'public',
                          }),
                        );
                        event.dataTransfer.effectAllowed = 'copy';
                      }}
                      onClick={() => setSelectedId(proc.caseId)}
                      role="button"
                      tabIndex={0}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter' || event.key === ' ') {
                          event.preventDefault();
                          setSelectedId(proc.caseId);
                        }
                      }}
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <GripVertical className="h-4 w-4 text-gray-300" />
                          <div className="truncate font-semibold text-gray-900" title={proc.title}>
                            {proc.title}
                          </div>
                          {verdict && (
                            <span className={clsx('rounded-full border px-2 py-0.5 text-[10px] font-semibold', badgeClass)}>
                              {verdict.toUpperCase()}
                              {score !== null ? ` · ${score}` : ''}
                            </span>
                          )}
                        </div>
                        <div className="mt-1 text-xs text-gray-500">
                          {proc.ownerEmail ? `Owner: ${proc.ownerEmail} · ` : ''}
                          Steps: {proc.stepCount ?? proc.steps.length}
                          {proc.updatedAt ? ` · Updated: ${new Date(proc.updatedAt).toLocaleString()}` : ''}
                        </div>
                        {tags.length > 0 && (
                          <div className="mt-2 flex flex-wrap gap-1">
                            {tags.slice(0, 6).map((t) => (
                              <span key={String(t)} className="rounded-full border border-slate-200 bg-slate-50 px-2 py-0.5 text-[10px] text-slate-700">
                                {String(t)}
                              </span>
                            ))}
                          </div>
                        )}
                      </div>
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          className="rounded-lg border border-gray-200 bg-white px-2.5 py-2 text-sm font-semibold text-gray-700 hover:bg-gray-50"
                          onClick={(e) => {
                            e.stopPropagation();
                            setSelectedId(proc.caseId);
                          }}
                          aria-label="View details"
                        >
                          <ChevronRight className="h-4 w-4" />
                        </button>
                        <button
                          type="button"
                          className="rounded-lg bg-blue-600 px-3 py-2 text-sm font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
                          disabled={!onInsert}
                          onClick={(e) => {
                            e.stopPropagation();
                            onInsert?.(proc);
                          }}
                        >
                          Insert
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>

              <div className="hidden md:block rounded-xl border border-gray-200 bg-white p-4 overflow-y-auto custom-scrollbar">
                {selected ? (
                  <div>
                    <div className="text-sm font-semibold text-gray-900">{selected.title}</div>
                    <div className="mt-1 text-xs text-gray-500">
                      {selected.ownerEmail ? `Owner: ${selected.ownerEmail} · ` : ''}
                      Steps: {selected.stepCount ?? selected.steps.length}
                    </div>
                    {selected.aiReview?.summary && (
                      <div className="mt-3 rounded-lg border border-gray-200 bg-gray-50 px-3 py-2 text-xs text-gray-700 whitespace-pre-wrap">
                        {selected.aiReview.summary}
                      </div>
                    )}
                    {Array.isArray(selected.aiReview?.issues) && selected.aiReview?.issues?.length ? (
                      <div className="mt-3">
                        <div className="text-xs font-semibold text-gray-700 mb-2">AI Review Issues</div>
                        <div className="space-y-2">
                          {selected.aiReview.issues.slice(0, 10).map((issue, idx) => {
                            const severity = issue?.severity || 'info';
                            const sevClass =
                              severity === 'error'
                                ? 'border-red-200 bg-red-50 text-red-700'
                                : severity === 'warning'
                                  ? 'border-amber-200 bg-amber-50 text-amber-700'
                                  : 'border-blue-200 bg-blue-50 text-blue-700';
                            return (
                              <div key={`${idx}-${issue?.title || 'issue'}`} className="rounded-lg border border-gray-200 p-3">
                                <div className="flex items-center justify-between gap-2">
                                  <div className="text-xs font-semibold text-gray-900">{issue?.title || 'Issue'}</div>
                                  <span className={clsx('rounded-full border px-2 py-0.5 text-[10px] font-semibold', sevClass)}>
                                    {String(severity).toUpperCase()}
                                  </span>
                                </div>
                                {issue?.detail && <div className="mt-1 text-xs text-gray-700 whitespace-pre-wrap">{issue.detail}</div>}
                                {issue?.suggestedFix && (
                                  <div className="mt-2 text-[11px] text-gray-600 whitespace-pre-wrap">
                                    <span className="font-semibold text-gray-700">Suggested fix: </span>
                                    {issue.suggestedFix}
                                  </div>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    ) : (
                      <div className="mt-3 text-xs text-gray-500">No AI review issues.</div>
                    )}
                  </div>
                ) : (
                  <div className="text-sm text-gray-500">Select a procedure to see details.</div>
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

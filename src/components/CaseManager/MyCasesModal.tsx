import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { useAuth } from '../../contexts/useAuth';
import { Trash2, Upload, Loader2, Sparkles } from 'lucide-react';
import type { CaseRecord, CasesResponse } from '../../types/case';
import { useFocusTrap } from '../../hooks/useFocusTrap';
import { useConfirm } from '../../contexts/useConfirm';
import { useBodyScrollLock } from '../../hooks/useBodyScrollLock';

interface MyCasesModalProps {
  isOpen: boolean;
  onClose: () => void;
  onLoad: (record: CaseRecord, options?: { forkConversation?: boolean }) => boolean | void | Promise<boolean | void>;
}

export default function MyCasesModal({ isOpen, onClose, onLoad }: MyCasesModalProps) {
  const [ownedCases, setOwnedCases] = useState<CaseRecord[]>([]);
  const [publicCases, setPublicCases] = useState<CaseRecord[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const { token } = useAuth();
  const dialogRef = useFocusTrap<HTMLDivElement>(isOpen, onClose);
  useBodyScrollLock(isOpen);
  const { confirm } = useConfirm();

  const fetchCases = useCallback(async () => {
    if (!token) return;
    setLoading(true);
    setError('');
    try {
      const res = await fetch('/api/cases', {
        headers: { 'Authorization': `Bearer ${token}` }
      });
      if (!res.ok) throw new Error('Failed to fetch cases');
      const data = await res.json();
      if (Array.isArray(data)) {
        setOwnedCases(data);
        setPublicCases([]);
      } else {
        const normalized: CasesResponse = {
          owned: Array.isArray(data.owned) ? data.owned : [],
          public: Array.isArray(data.public) ? data.public : [],
        };
        setOwnedCases(normalized.owned);
        setPublicCases(normalized.public);
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [token]);

  useEffect(() => {
    if (isOpen) {
      void fetchCases();
    }
  }, [isOpen, fetchCases]);

  const handleDelete = async (id: number) => {
    const revision = ownedCases.find(record => record.id === id)?.revision;
    const confirmed = await confirm({
      title: 'Delete this case?',
      description: 'This action cannot be undone.',
      confirmText: 'Delete',
      cancelText: 'Cancel',
      tone: 'danger',
    });
    if (!confirmed) return;
    if (!Number.isSafeInteger(revision) || revision! <= 0) {
      setError('Reload My Cases before deleting this Case.'); return;
    }
    
    try {
      const res = await fetch(`/api/cases/${id}`, {
        method: 'DELETE',
        headers: { 'Authorization': `Bearer ${token}`, 'If-Match': `"${revision}"` }
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        if (res.status === 409) await fetchCases();
        throw new Error(data.message || 'Failed to delete case');
      }
      setOwnedCases((prev) => prev.filter((c) => c.id !== id));
      toast.success('Case deleted');
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      setError(msg);
      toast.error(msg);
    }
  };

  const handleLoad = async (record: CaseRecord, options?: { forkConversation?: boolean }) => {
    try {
      const result = await onLoad(record, options);
      if (result === false) return;
      onClose();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  if (!isOpen) return null;

  return (
    <div
      className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 animate-modal-backdrop"
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="my-cases-modal-title"
        tabIndex={-1}
        className="bg-white rounded-lg shadow-xl p-6 w-[600px] max-h-[80vh] flex flex-col animate-modal-content"
        onPointerDown={(event) => event.stopPropagation()}
      >
        <div className="flex justify-between items-center mb-4">
            <h2 id="my-cases-modal-title" className="text-xl font-bold text-gray-800">My Cases</h2>
            <button onClick={onClose} className="text-gray-500 hover:text-gray-700" aria-label="Close">&times;</button>
        </div>
        
        {error && (
          <div className="bg-red-100 text-red-700 px-4 py-2 rounded mb-4 text-sm">
            {error}
          </div>
        )}

        {loading ? (
          <div className="flex justify-center py-8">
            <Loader2 className="w-8 h-8 animate-spin text-blue-600" />
          </div>
        ) : (
          <div className="flex-1 overflow-y-auto custom-scrollbar">
            {ownedCases.length === 0 && publicCases.length === 0 ? (
              <p className="text-center text-gray-500 py-8">No cases found.</p>
            ) : (
              <div className="space-y-6">
                {ownedCases.length > 0 && (
                  <div>
                    <p className="text-xs font-semibold uppercase text-gray-500 mb-2">My Cases</p>
                    <div className="space-y-2">
                      {ownedCases.map((c) => (
                        <div key={c.id} className="flex items-center justify-between p-3 border border-gray-200 rounded-lg hover:bg-gray-50">
                          <div className="min-w-0 flex-1 mr-3">
                            <h3 className="font-medium text-gray-900 truncate">{c.name}</h3>
                            <p className="text-xs text-gray-500">
                              {c.is_public ? 'Public' : 'Private'} · Last updated: {new Date(c.updated_at).toLocaleString()}
                            </p>
                          </div>
                          <div className="flex items-center gap-2">
                            <div className="flex items-center gap-1">
                              <button
                                onClick={() => handleLoad(c)}
                                className="p-2 text-blue-600 hover:bg-blue-50 rounded-md"
                                title="Load case (keep AI chat)"
                                aria-label="Load case and keep AI chat"
                              >
                                <Upload className="w-4 h-4" />
                              </button>
                              <button
                                onClick={() => handleLoad(c, { forkConversation: true })}
                                className="p-2 text-gray-500 hover:bg-gray-100 hover:text-gray-800 rounded-md"
                                title="Load case (new AI chat)"
                                aria-label="Load case and start new AI chat"
                              >
                                <Sparkles className="w-4 h-4" />
                              </button>
                            </div>
                            <button
                              onClick={() => handleDelete(c.id)}
                              className="p-2 text-red-600 hover:bg-red-50 rounded-md"
                              title="Delete Case"
                              aria-label="Delete case"
                            >
                              <Trash2 className="w-4 h-4" />
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
                {publicCases.length > 0 && (
                  <div>
                    <p className="text-xs font-semibold uppercase text-gray-500 mb-2">Community Cases</p>
                    <div className="space-y-2">
                      {publicCases.map((c) => (
                        <div key={c.id} className="flex items-center justify-between p-3 border border-amber-200 rounded-lg bg-amber-50/40">
                          <div className="min-w-0 flex-1 mr-3">
                            <h3 className="font-medium text-gray-900 truncate">{c.name}</h3>
                            <p className="text-xs text-gray-500">
                              Owner: {c.owner?.email || 'unknown'} · Last updated: {new Date(c.updated_at).toLocaleString()}
                            </p>
                          </div>
                          <div className="flex items-center gap-2">
                            <button
                              onClick={() => handleLoad(c, { forkConversation: true })}
                              className="p-2 text-blue-600 hover:bg-blue-50 rounded-md"
                              title="Load case (new AI chat)"
                              aria-label="Load case and start new AI chat"
                            >
                              <Sparkles className="w-4 h-4" />
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

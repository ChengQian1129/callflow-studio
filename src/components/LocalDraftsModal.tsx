import { useState } from 'react';
import { X } from 'lucide-react';
import { useFocusTrap } from '../hooks/useFocusTrap';
import { useBodyScrollLock } from '../hooks/useBodyScrollLock';
import type { LocalCaseDraftRecord } from '../utils/localCaseDraft';
import { isEditableCaseSequence } from '../utils/guiCaseProjection';

export default function LocalDraftsModal({ records, error, onClose, onRecover, onExport }: {
  records: LocalCaseDraftRecord[];
  error: string;
  onClose: () => void;
  onRecover: (record: LocalCaseDraftRecord) => Promise<void>;
  onExport: (record: LocalCaseDraftRecord) => void;
}) {
  const [busy, setBusy] = useState(false);
  const close = () => { if (!busy) onClose(); };
  const dialogRef = useFocusTrap<HTMLDivElement>(true, close);
  useBodyScrollLock(true);
  return <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
    onPointerDown={event => { if (event.target === event.currentTarget) close(); }}>
    <div ref={dialogRef} role="dialog" aria-modal="true" aria-labelledby="local-drafts-title" tabIndex={-1}
      className="flex max-h-[85vh] w-full max-w-xl flex-col rounded-lg border border-gray-200 bg-white shadow-xl">
      <div className="flex items-center justify-between border-b border-gray-200 px-4 py-3">
        <h2 id="local-drafts-title" className="text-sm font-semibold text-gray-800">Local drafts</h2>
        <button type="button" onClick={close} disabled={busy} aria-label="Close local drafts"
          className="rounded p-1 text-gray-500 hover:bg-gray-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 disabled:opacity-50"><X size={16} /></button>
      </div>
      <div className="min-h-0 overflow-y-auto px-4 py-3 text-xs text-gray-600">
        <p className="mb-3">Open a separate recovery copy. The original and your current draft are kept.</p>
        {error && <p role="alert" className="mb-3 text-red-700">{error}</p>}
        {!error && !records.length && <p>No other local drafts.</p>}
        <ul className="divide-y divide-gray-200">{records.map(record => <li key={record.id} className="flex flex-wrap items-center gap-2 py-3">
          <div className="min-w-0 flex-1 basis-48">
            <p className="break-words font-medium text-gray-700">{record.payload?.caseName || (record.payload ? 'Untitled case' : 'Unreadable draft')}</p>
            <p className="mt-1 text-gray-500">{record.payload ? `${record.payload.sequence.length} items` : 'Original data is preserved'}
              {record.savedAt > 0 && ` · ${new Date(record.savedAt).toLocaleString()}`}</p>
          </div>
          <button type="button" disabled={busy} onClick={() => onExport(record)}
            className="rounded px-2 py-1 text-gray-600 hover:bg-gray-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 disabled:opacity-50">Export original</button>
          {isEditableCaseSequence(record.payload?.sequence) && <button type="button" disabled={busy} onClick={async () => {
            setBusy(true);
            try { await onRecover(record); } finally { setBusy(false); }
          }} className="rounded border border-gray-300 px-2 py-1 text-gray-700 hover:bg-gray-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 disabled:opacity-50">Open copy</button>}
        </li>)}</ul>
      </div>
    </div>
  </div>;
}

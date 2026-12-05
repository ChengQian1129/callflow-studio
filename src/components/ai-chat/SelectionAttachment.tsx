import { useState } from 'react';
import type { PreviewSelection, PreviewSelectionItem } from '../../types/ai';

export default function SelectionAttachment({
  selection,
  onRemove,
  onFocusStep,
}: {
  selection: PreviewSelection;
  onRemove?: () => void;
  onFocusStep?: (messageId: string | null) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const primaryItem = selection.items[0];
  const traceOccurrences =
    primaryItem && primaryItem.kind === 'ie_trace' ? primaryItem.occurrences || [] : [];
  const handleJump = (occ: typeof traceOccurrences[number]) => {
    if (!onFocusStep) return;
    onFocusStep(occ.stepUid || occ.messageId || null);
  };
  const renderItemLabel = (item: PreviewSelectionItem, idx: number) => {
    if (item.kind === 'ie_field') {
      return `${idx + 1}. IE · ${item.label || item.iePath?.join(' › ') || 'Field'}`;
    }
    if (item.kind === 'ie_trace') {
      return `${idx + 1}. Trace · ${item.ieName}`;
    }
    return `${idx + 1}. ${item.label}`;
  };
  const resolveMessageId = (item: PreviewSelectionItem) => {
    if (item.kind === 'ie_trace') return undefined;
    return item.messageId;
  };
  return (
    <div aria-label="Included in your question" className="mb-3 rounded-xl border border-blue-200 bg-blue-50 p-3 text-xs text-blue-900 shadow-sm">
      <div className="flex items-center justify-between gap-2">
        <div className="flex flex-col gap-0.5">
          <div className="inline-flex items-center gap-2">
            <span className="text-blue-600">Reference</span>
            <span className="font-medium text-blue-900">{selection.title}</span>
          </div>
          {selection.items.length > 1 && <span className="text-[11px] text-blue-700">{selection.items.length} references</span>}
        </div>
        <div className="flex items-center gap-2 text-[11px]">
          <button
            type="button"
            className="text-blue-700 hover:text-blue-900"
            onClick={() => setExpanded((prev) => !prev)}
          >
            {expanded ? 'Collapse' : 'Expand'}
          </button>
          <button
            type="button"
            className="text-blue-500 hover:text-red-500"
            onClick={onRemove}
            title="Remove selection"
            aria-label="Remove selection from your question"
          >
            ×
          </button>
        </div>
      </div>
      {expanded && (
        <div className="mt-2 space-y-2">
          <ul className="max-h-36 list-disc space-y-1 overflow-auto pl-4 text-blue-900/80">
            {selection.items.map((item, idx) => (
              <li key={`${item.previewId ?? 'ws'}:${item.kind === 'ie_trace' ? item.ieName ?? idx : item.index}`}>
                {renderItemLabel(item, idx)}
                {resolveMessageId(item) && (
                  <span className="ml-1 text-blue-600/80">({resolveMessageId(item)})</span>
                )}
              </li>
            ))}
          </ul>
          {traceOccurrences.length ? (
            <div className="rounded-lg border border-blue-200 bg-white/70 p-2 text-[11px] text-blue-800">
              <p className="mb-1 font-semibold">Trace occurrences:</p>
              <div className="max-h-32 space-y-1 overflow-auto">
                {traceOccurrences.map((occ, idx) => (
                  <button
                    key={`${occ.messageId}-${idx}`}
                    type="button"
                    onClick={() => handleJump(occ)}
                    className="flex w-full items-center justify-between rounded border border-blue-100 bg-blue-50/60 px-2 py-1 text-left hover:border-blue-300"
                  >
                    <span>{occ.label || `Step ${occ.index + 1}`}</span>
                    {occ.value && <span className="text-[10px] text-blue-600">{occ.value}</span>}
                  </button>
                ))}
              </div>
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}


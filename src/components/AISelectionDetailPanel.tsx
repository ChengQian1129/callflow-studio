import { useEffect, useMemo, useState } from 'react';
import clsx from 'clsx';
import { Info, MessageCircleQuestion, Pin, Sparkles, Undo2, X } from 'lucide-react';
import type {
  GeneratedStep,
  PreviewSelection,
  PreviewSelectionItem,
  AIExplanation,
  TraceSelectionItem,
  PreviewSelectionSource,
  SelectionActionNotice,
} from '../types/ai';
import type { MessageStep, TestStep } from '../types/ie';
import IERenderer, { IEFieldActionContext } from './ie-renderer/IERenderer';
import AIExplanationCard from './AIExplanationCard';
import { buildIEPathKey } from '../utils/ieTree';
import { resolveSelectedIeTruths } from '../utils/selectedTruthContext';
import { explanationMatchesSelection } from '../utils/aiExplanationContext';

type TraceSelectionRequest = {
  path: string[];
  pathKey?: string;
  pathIds?: string[];
  nodeId?: string;
  label: string;
  value?: string;
  source: PreviewSelectionSource;
  previewId?: string;
  messageStep?: MessageStep | null;
};

type QuickAction = {
  id: string;
  label: string;
  prompt?: string;
  mode?: 'prompt' | 'trace';
};

type DetailTab = 'step' | 'ies' | 'explain';

const normalizeNodeValue = (node: IEFieldActionContext['node']): string | undefined => {
  const raw = node.displayValue ?? node.value;
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === 'string') return raw;
  if (typeof raw === 'boolean') return raw ? 'true' : 'false';
  return String(raw);
};

interface AISelectionDetailPanelProps {
  embedded?: boolean;
  selection: PreviewSelection | null;
  messageStep?: MessageStep | null;
  steps?: readonly TestStep[];
  generatedStep?: GeneratedStep | null;
  source: 'workspace' | 'ai';
  onAttachSelection?: (selection: PreviewSelection) => void;
  selectionMode?: 'focus' | 'manual';
  onSelectionOverride?: (
    selection: PreviewSelection | null,
    options?: { mode?: 'follow-focus' | 'clear' | 'manual' | 'focus' },
  ) => void;
  onRequestPrompt?: (question: string, selection?: PreviewSelection) => void;
  explanations?: AIExplanation[];
  onFocusMessage?: (messageId: string | null) => void;
  onTraceSelectionRequest?: (payload: TraceSelectionRequest) => PreviewSelection | null;
  libraryError?: string | null;
  libraryLoading?: boolean;
  onReloadLibrary?: () => void;
  traceNotice?: SelectionActionNotice | null;
  onActionNotice?: (notice: SelectionActionNotice | string | null) => void;
  recentSelections?: PreviewSelection[];
  onRecentSelection?: (selection: PreviewSelection) => void;
}

const formatDirection = (step?: MessageStep | GeneratedStep | null) => {
  if (!step) return '';
  const src = (step as MessageStep).source ?? (step as GeneratedStep).src ?? 'UE';
  const dst = (step as MessageStep).target ?? (step as GeneratedStep).dst ?? 'Network';
  return `${src} -> ${dst}`;
};

const renderSummary = (step?: MessageStep | GeneratedStep | null) => {
  if (!step) return '';
  if ('summary' in step && step.summary) return step.summary;
  if ('description' in (step as MessageStep) && (step as MessageStep).description) {
    return (step as MessageStep).description as string;
  }
  if ('comment' in (step as MessageStep) && (step as MessageStep).comment) {
    return (step as MessageStep).comment as string;
  }
  return '';
};

const primarySelectionItem = (selection?: PreviewSelection | null): PreviewSelectionItem | null =>
  selection?.items?.[0] ?? null;

const normalizeLabel = (label?: string) => label?.replace(/^\d+\.\s*/, '') ?? 'Current step';

const NOTICE_TONE_STYLES = {
  info: 'border-blue-100 bg-blue-50 text-blue-900',
  warning: 'border-amber-200 bg-amber-50 text-amber-900',
  error: 'border-rose-200 bg-rose-50 text-rose-900',
} as const;

const NOTICE_ICON_STYLES = {
  info: 'text-blue-500',
  warning: 'text-amber-500',
  error: 'text-rose-500',
} as const;

const buildIESelection = (
  baseSelection: PreviewSelection | null,
  ctx: IEFieldActionContext,
): PreviewSelection | null => {
  if (!baseSelection || !ctx?.path?.length) return null;
  const firstItem = primarySelectionItem(baseSelection);
  if (!firstItem || firstItem.kind === 'ie_trace') return null;
  const value = normalizeNodeValue(ctx.node);
  const pathKey = buildIEPathKey(ctx.path, ctx.pathIds);
  return {
    id: `ie-field-${Date.now()}`,
    modeHint: 'focus',
    source: firstItem.source,
    previewId: firstItem.previewId,
    title: `IE - ${ctx.node.label}`,
    items: [
      {
        kind: 'ie_field',
        source: firstItem.source,
        previewId: firstItem.previewId,
        index: firstItem.index,
        stepUid: firstItem.stepUid,
        messageId: firstItem.messageId,
        label: ctx.node.label,
        iePath: ctx.path,
        pathKey,
        nodeId: ctx.node.id,
        pathIds: ctx.pathIds,
        value,
        focusHint: `Explain the IE "${ctx.node.label}" meaning, typical values, and how it relates to other fields in the current message.`,
      },
    ],
  };
};

export default function AISelectionDetailPanel({
  embedded = false,
  selection,
  messageStep,
  steps = [],
  generatedStep,
  source,
  onAttachSelection,
  selectionMode = 'focus',
  onSelectionOverride,
  onRequestPrompt,
  explanations = [],
  onFocusMessage,
  onTraceSelectionRequest,
  libraryError,
  libraryLoading,
  onReloadLibrary,
  traceNotice,
  onActionNotice,
  recentSelections = [],
  onRecentSelection,
}: AISelectionDetailPanelProps) {
  const summaryText = renderSummary(messageStep ?? generatedStep);
  const protocol =
    messageStep?.protocol || generatedStep?.protocol || (messageStep ? 'Message' : generatedStep ? 'Generated step' : '');
  const selectionItem = primarySelectionItem(selection);
  const hasSelectedIeTargets = Boolean(selection?.items.some((item) => item.kind === 'ie_field' || item.kind === 'ie_trace'));
  const selectedIeTruthResolution = useMemo(
    () => resolveSelectedIeTruths(selection, steps, messageStep),
    [selection, steps, messageStep],
  );
  const showTruthMessageIds = selectionItem?.kind === 'ie_trace' ||
    new Set(selectedIeTruthResolution.items.map((item) => item.messageId).filter(Boolean)).size > 1;
  const capturedFields = messageStep?.capture?.fields ?? [];
  const showIERenderer = Boolean(messageStep?.mandatoryIEs?.length || messageStep?.optionalIEs?.length || capturedFields.length);
  const matchingExplanations = useMemo(
    () => explanations.filter((ex) => explanationMatchesSelection(ex, selectionItem)),
    [explanations, selectionItem],
  );
  const traceOccurrences = useMemo(
    () => (selectionItem?.kind === 'ie_trace' ? selectionItem.occurrences || [] : []),
    [selectionItem],
  );
  const traceMessageCount = useMemo(
    () => new Set(traceOccurrences.map(occurrence => occurrence.stepUid || occurrence.messageId)).size,
    [traceOccurrences],
  );
  const pathInfo = useMemo(() => {
    if (selectionItem?.kind === 'ie_field') {
      const labelPath = selectionItem.iePath?.join(' > ');
      const key = selectionItem.pathKey;
      const nodeId = selectionItem.nodeId;
      return { labelPath, key, nodeId };
    }
    if (selectionItem?.kind === 'ie_trace') {
      const first = traceOccurrences[0];
      const labelPath = first?.iePath?.join(' > ');
      const key = first?.pathKey;
      const nodeId = first?.nodeId;
      return { labelPath, key, nodeId };
    }
    return null;
  }, [selectionItem, traceOccurrences]);
  const showLibraryErrorNotice = Boolean(libraryError && source === 'ai' && !messageStep);
  const showLibraryLoadingNotice = Boolean(
    libraryLoading && source === 'ai' && !messageStep && !showLibraryErrorNotice,
  );
  const isPinned = selectionMode === 'manual';

  const defaultTab: DetailTab = hasSelectedIeTargets ? 'ies' : 'step';
  const [activeTab, setActiveTab] = useState<DetailTab>(defaultTab);
  useEffect(() => setActiveTab(defaultTab), [defaultTab, selection?.id]);
  const recentItems = useMemo(() => {
    const currentId = selection?.id;
    return (recentSelections || []).filter((item) => item.id !== currentId).slice(0, 4);
  }, [recentSelections, selection?.id]);
  const quickActions: QuickAction[] = useMemo(() => {
    if (!selectionItem) return [];
    if (selectionItem.kind === 'message_step') {
      const readableLabel = normalizeLabel(selectionItem.label);
      return [
        {
          id: 'step-explain',
          label: 'Explain this step',
          prompt: `Explain how "${readableLabel}" fits into the overall flow and how it relates to earlier and later steps.`,
        },
        {
          id: 'step-risk',
          label: 'What could fail here?',
          prompt: `List the common failure points or troubleshooting tips for "${readableLabel}".`,
        },
      ];
    }
    if (selectionItem.kind === 'ie_field') {
      const actions: QuickAction[] = [
        {
          id: 'ie-meaning',
          label: 'What does this field do?',
          prompt: `Explain what IE ${selectionItem.label} means, its typical values, and how it relates to the other IEs in this message.`,
        },
        {
          id: 'ie-value',
          label: 'Why this value?',
          prompt: `Why is IE ${selectionItem.label} currently ${selectionItem.value ?? 'set like this'}? What happens if we change it?`,
        },
        {
          id: 'ie-what-if',
          label: 'What if we change it?',
          prompt: `If IE ${selectionItem.label} is adjusted to X (for example a different PLMN or Session-ID), what impact would that have and which risks should we watch for?`,
        },
      ];
      if (onTraceSelectionRequest) {
        actions.push({
          id: 'ie-trace',
          label: 'Trace through flow',
          prompt: `Describe how IE ${selectionItem.label} is created and consumed across the procedure.`,
          mode: 'trace',
        });
      }
      return actions;
    }
    if (selectionItem.kind === 'ie_trace') {
      return [
        {
          id: 'trace-path',
          label: 'Trace this IE',
          prompt: `Explain how IE ${selectionItem.ieName} is produced, propagated, and consumed across the selected messages.`,
        },
      ];
    }
    return [];
  }, [selectionItem, onTraceSelectionRequest]);

  if (!selection) return null;
  const heading =
    (selectionItem?.kind === 'ie_field' && (selectionItem.label || selection.title)) ||
    (selectionItem?.kind === 'ie_trace' && (selectionItem.ieName ? `Trace - ${selectionItem.ieName}` : selection.title)) ||
    (selectionItem?.kind === 'message_step' && selectionItem.label) ||
    messageStep?.messageName ||
    generatedStep?.label ||
    selection.title;
  const focusKindLabel =
    selectionItem?.kind === 'ie_field' ? 'IE focus' : selectionItem?.kind === 'ie_trace' ? 'Trace focus' : 'Step focus';

  const handleExplainField = (ctx: IEFieldActionContext) => {
    const nextSelection = buildIESelection(selection, ctx);
    if (!nextSelection) {
      onActionNotice?.({
        message: 'Unable to explain this field right now. Please re-select the IE or reload the library.',
        tone: 'error',
      });
      return;
    }
    onSelectionOverride?.(nextSelection, { mode: 'focus' });
    onActionNotice?.(null);
    const currentValue = normalizeNodeValue(ctx.node)?.trim();
    const valueContext = currentValue
      ? `why this message shows "${currentValue}"`
      : 'what can and cannot be inferred when this message shows no value';
    onRequestPrompt?.(
      `Explain the role of IE ${ctx.node.label}, its typical values, and ${valueContext}.`,
      nextSelection,
    );
  };

  const handleTraceField = (ctx: IEFieldActionContext) => {
    if (!onTraceSelectionRequest || !selectionItem) {
      onActionNotice?.({
        message: 'Tracing is unavailable because the current selection context is missing.',
        tone: 'error',
      });
      return;
    }
    const traceSelection = onTraceSelectionRequest({
      path: ctx.path,
      pathKey: buildIEPathKey(ctx.path, ctx.pathIds),
      pathIds: ctx.pathIds,
      nodeId: ctx.node.id,
      label: ctx.node.label,
      source: selectionItem.source,
      previewId: selectionItem.previewId,
      messageStep,
    });
    if (!traceSelection) {
      onActionNotice?.({
        message: messageStep?.capture
          ? 'Captured-field tracing across the full flow is not available yet. This does not mean the IE is absent. You can still ask about this selected field.'
          : 'Unable to trace this IE right now. Please ensure the IE library has loaded.',
        tone: 'error',
      });
      return;
    }
    onActionNotice?.(null);
  };

  const handleFocusOccurrence = (occurrence: TraceSelectionItem['occurrences'][number]) => {
    if (!onFocusMessage) return;
    onFocusMessage(occurrence.stepUid || occurrence.messageId || null);
  };

  const handleQuickAsk = (action: QuickAction) => {
    if (!action.prompt) return;
    if (action.mode === 'trace' && selectionItem?.kind === 'ie_field' && onTraceSelectionRequest) {
      const traceSelection = onTraceSelectionRequest({
        path: selectionItem.iePath,
        label: selectionItem.label,
        pathKey: selectionItem.pathKey,
        nodeId: selectionItem.nodeId,
        pathIds: selectionItem.pathIds,
        source: selectionItem.source,
        previewId: selectionItem.previewId,
        messageStep,
      });
      if (traceSelection) {
        onActionNotice?.(null);
        onRequestPrompt?.(action.prompt, traceSelection);
      } else {
        onActionNotice?.({
          message: messageStep?.capture
          ? 'Captured-field tracing across the full flow is not available yet. This does not mean the IE is absent. You can still ask about this selected field.'
          : 'Unable to trace this IE right now. Please ensure the IE library has loaded.',
          tone: 'error',
        });
      }
      return;
    }
    onActionNotice?.(null);
    const mode =
      selection?.modeHint ||
      (selectionItem?.kind === 'ie_trace' ? 'manual' : 'focus');
    onSelectionOverride?.(selection, { mode: mode === 'manual' ? 'manual' : 'focus' });
    onRequestPrompt?.(action.prompt, selection);
  };

  const handleFollowFocus = () => {
    onSelectionOverride?.(null, { mode: 'follow-focus' });
  };

  const handleClosePanel = () => {
    onSelectionOverride?.(null, { mode: 'clear' });
  };

  const handleTogglePinned = () => {
    if (!onSelectionOverride) return;
    if (isPinned) {
      handleFollowFocus();
      return;
    }
    if (selection) {
      onSelectionOverride(selection, { mode: 'manual' });
    }
  };

  return (
    <div
      className={clsx(
        'flex h-full w-full flex-col bg-white will-change-transform',
        embedded ? 'max-w-none' : 'max-w-[360px] border border-gray-200 shadow-2xl lg:rounded-l-2xl',
      )}
    >
      <div className="border-b border-gray-100 px-5 py-4">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            <p className="sr-only">{focusKindLabel}</p>
            <h3 className="text-sm font-medium leading-relaxed text-gray-900 break-words">{heading}</h3>
            {pathInfo && (
              <details className="mt-2 text-[11px] text-gray-600">
                <summary className="cursor-pointer font-medium text-gray-500 hover:text-gray-800">Field location</summary>
                <div className="mt-2 max-h-32 space-y-1 overflow-auto break-all rounded-md bg-gray-50 p-2">
                {pathInfo.labelPath && <p className="text-gray-700">{pathInfo.labelPath}</p>}
                {pathInfo.nodeId && <span className="rounded bg-gray-100 px-1.5 py-0.5 text-[10px] text-gray-700">#{pathInfo.nodeId}</span>}
                {pathInfo.key && (
                  <span className="rounded bg-gray-50 px-1.5 py-0.5 text-[10px] text-gray-500" title="Unique path key">
                    {pathInfo.key}
                  </span>
                )}
                </div>
              </details>
            )}
          </div>
          <div className="flex items-start gap-2">
            <span
              className={clsx(
                'sr-only',
                source === 'workspace' ? 'bg-emerald-50 text-emerald-700' : 'bg-indigo-50 text-indigo-700',
              )}
            >
              {source === 'workspace' ? 'WORKSPACE' : 'AI PREVIEW'}
            </span>
            {isPinned ? (
              <span className="rounded-full bg-blue-600 px-3 py-1 text-[10px] font-semibold uppercase tracking-wide text-white">
                PINNED
              </span>
            ) : null}
            {onSelectionOverride ? (
              <button
                type="button"
                onClick={handleTogglePinned}
                className={clsx(
                  'rounded-full border p-1 transition',
                  isPinned
                    ? 'border-blue-200 bg-blue-50 text-blue-700 hover:bg-blue-100'
                    : 'border-gray-200 text-gray-500 hover:text-gray-900',
                )}
                title={isPinned ? 'Follow chat focus' : 'Pin this selection'}
              >
                <span className="sr-only">{isPinned ? 'Follow chat focus' : 'Pin selection'}</span>
                {isPinned ? <Undo2 className="h-4 w-4" /> : <Pin className="h-4 w-4" />}
              </button>
            ) : null}
            <button
              type="button"
              onClick={handleClosePanel}
              className="rounded-full border border-gray-200 p-1 text-gray-500 transition hover:text-gray-900"
            >
              <span className="sr-only">Close detail panel</span>
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>
        <div className="mt-3 flex rounded-full bg-gray-100 p-0.5 text-xs font-medium text-gray-600 shadow-inner">
          <button
            type="button"
            className={clsx(
              'flex-1 rounded-full px-3 py-1 transition-colors',
              activeTab === 'step' ? 'bg-white text-gray-900 shadow' : 'hover:text-gray-900',
            )}
            onClick={() => setActiveTab('step')}
          >
            Step
          </button>
          <button
            type="button"
            className={clsx(
              'flex-1 rounded-full px-3 py-1 transition-colors',
              activeTab === 'ies' ? 'bg-white text-gray-900 shadow' : 'hover:text-gray-900',
            )}
            onClick={() => setActiveTab('ies')}
          >
            IEs
          </button>
          <button
            type="button"
            className={clsx(
              'flex-1 rounded-full px-3 py-1 transition-colors',
              activeTab === 'explain' ? 'bg-white text-gray-900 shadow' : 'hover:text-gray-900',
            )}
            onClick={() => setActiveTab('explain')}
          >
            Explain
          </button>
        </div>
      </div>

      <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4">
        {traceNotice && activeTab !== 'step' && (
          <div
            className={clsx(
              'rounded-xl px-4 py-3 text-xs shadow-sm',
              NOTICE_TONE_STYLES[traceNotice?.tone ?? 'info'],
            )}
          >
            <div className="flex items-start gap-3">
              <Info
                aria-hidden="true"
                className={clsx('mt-0.5 h-4 w-4 flex-shrink-0', NOTICE_ICON_STYLES[traceNotice?.tone ?? 'info'])}
              />
              <div className="flex-1 text-sm font-medium leading-relaxed">{traceNotice.message}</div>
              <button
                type="button"
                onClick={() => onActionNotice?.(null)}
                className="text-[11px] font-semibold uppercase tracking-wide text-current opacity-80 transition hover:opacity-100"
              >
                Dismiss
              </button>
            </div>
          </div>
        )}
        {recentItems.length > 0 && (
          <div className="flex flex-wrap items-center gap-2 text-[11px] text-gray-600">
            <span className="text-[10px] font-semibold uppercase tracking-wide text-gray-400">Recent</span>
            {recentItems.map((item) => {
              const primary = primarySelectionItem(item);
              const kind =
                primary?.kind === 'ie_trace' ? 'Trace' : primary?.kind === 'ie_field' ? 'Explain' : 'Step';
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => onRecentSelection?.(item)}
                  className="inline-flex items-center gap-1 rounded-full border border-gray-200 bg-white px-2 py-1 font-semibold text-gray-700 shadow-sm transition hover:bg-gray-50"
                  title={item.title}
                >
                  <span className="max-w-[200px] truncate">{item.title}</span>
                  <span className="rounded-full bg-gray-100 px-2 py-0.5 text-[10px] font-bold text-gray-600">{kind}</span>
                </button>
              );
            })}
          </div>
        )}
        {activeTab === 'ies' && showLibraryLoadingNotice && (
          <div className="rounded-xl border border-blue-100 bg-blue-50/80 px-4 py-3 text-xs text-blue-700">
            Loading the signaling library? IE explanations will appear once it is ready.
            {onReloadLibrary && (
              <button
                type="button"
                onClick={onReloadLibrary}
                className="ml-2 inline-flex items-center rounded-lg border border-amber-300 px-3 py-1 text-[11px] font-semibold text-amber-800 hover:bg-amber-100"
              >
                Retry loading
              </button>
            )}
          </div>
        )}
        {activeTab === 'ies' && showLibraryErrorNotice && (
          <div className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-xs text-amber-800">
            IE templates failed to load! {libraryError}. Switch back to workspace messages to inspect the IE list or retry loading.
          </div>
        )}
        {activeTab === 'step' && (
          <section className="rounded-xl border border-gray-200 bg-gray-50/70 p-4 text-sm text-gray-700 shadow-inner">
            <div className="mt-1 text-sm font-semibold text-gray-900">{protocol}</div>
            {(messageStep || generatedStep) && (
              <p className="text-xs text-gray-500">{formatDirection(messageStep ?? generatedStep)}</p>
            )}
            {summaryText && <p className="mt-3 text-sm text-gray-600 whitespace-pre-line">{summaryText}</p>}
          </section>
        )}

        {activeTab === 'explain' && (
          <section className="rounded-xl border border-blue-100 bg-blue-50 p-4 text-sm text-blue-900 shadow-inner">
            <div className="mt-3 flex flex-wrap gap-2">
              {quickActions.map((action) => (
                <button
                  key={action.id}
                  type="button"
                  onClick={() => handleQuickAsk(action)}
                  className="inline-flex items-center gap-1 rounded-lg border border-blue-200 bg-white/90 px-3 py-1 text-xs font-semibold text-blue-700 shadow-sm hover:bg-blue-100"
                >
                  <MessageCircleQuestion className="h-3 w-3" />
                  {action.label}
                </button>
              ))}
            </div>
            <div className="mt-4 flex items-center gap-2">
              <button
                type="button"
                onClick={() => onAttachSelection?.(selection)}
                className="inline-flex flex-1 items-center justify-center gap-1 rounded-lg bg-white px-3 py-1.5 text-xs font-semibold text-blue-700 shadow hover:bg-blue-100"
              >
                <Sparkles className="h-3.5 w-3.5" />
                Attach current selection
              </button>
            </div>
          </section>
        )}

        {activeTab === 'ies' && hasSelectedIeTargets && (
          <section
            aria-label="Selected IE linked Truth"
            className="rounded-lg border border-gray-200 bg-gray-50/80 px-4 py-3 text-sm"
          >
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div>
                <h4 className="text-sm font-semibold text-gray-900">Linked Truth</h4>
                <p className="mt-0.5 text-xs text-gray-500">{messageStep?.capture ? 'Library definition reference' : 'Case definition reference'} · not capture evidence</p>
              </div>
              <span className="rounded border border-gray-200 bg-white px-2 py-1 text-[10px] font-semibold uppercase text-gray-500">
                Reference
              </span>
            </div>
            <div className="mt-3 divide-y divide-gray-200">
              {selectedIeTruthResolution.items.map((item, index) => (
                <article key={`${item.messageId ?? 'message'}-${item.path.join('/')}-${index}`} className="py-2 first:pt-0 last:pb-0">
                  <div className="min-w-0">
                    <p className="text-xs font-semibold text-gray-800">{item.path.join(' / ')}</p>
                    {showTruthMessageIds && item.messageId && (
                      <p className="mt-0.5 break-all font-mono text-[10px] text-gray-500">Message ID: {item.messageId}</p>
                    )}
                  </div>
                  <p className={clsx(
                    'mt-1 whitespace-pre-wrap break-words text-xs leading-relaxed',
                    item.description ? 'text-gray-700' : 'text-gray-500 italic',
                  )}>
                    {item.description || 'No linked Truth description is available for this captured field.'}
                  </p>
                  {item.reference && <p className="mt-2 text-[11px] text-gray-500">Message definition: {item.reference}</p>}
                </article>
              ))}
            </div>
            {selectedIeTruthResolution.omittedCount > 0 && (
              <p className="mt-2 text-[11px] text-gray-500">
                {selectedIeTruthResolution.omittedCount} additional IE occurrence(s) are omitted from this view.
              </p>
            )}
          </section>
        )}

        {activeTab === 'ies' ? (
          showIERenderer ? (
            <section className="rounded-xl border border-gray-100 bg-white p-4 shadow-sm">
              <div className="mt-2 space-y-2">
                {messageStep?.mandatoryIEs?.length ? <IERenderer
                  data={messageStep?.mandatoryIEs ?? []}
                  readOnly
                  onExplainField={handleExplainField}
                  onTraceField={handleTraceField}
                /> : null}
                {messageStep?.optionalIEs?.length ? (
                  <IERenderer
                    data={messageStep.optionalIEs}
                    readOnly
                    onExplainField={handleExplainField}
                    onTraceField={handleTraceField}
                  />
                ) : null}
                {capturedFields.length ? (
                  <div>
                    <h5 className="sr-only">Captured fields</h5>
                    <IERenderer
                      data={capturedFields}
                      readOnly
                      onExplainField={handleExplainField}
                      onTraceField={handleTraceField}
                    />
                  </div>
                ) : null}
              </div>
            </section>
          ) : (
            <section className="rounded-xl border border-dashed border-gray-200 bg-gray-50 p-4 text-xs text-gray-500">
              No structured IE data is available for this message.
            </section>
          )
        ) : null}

        {activeTab === 'ies' && traceOccurrences.length ? (
          <section className="rounded-xl border border-amber-100 bg-amber-50/70 p-4 text-sm text-amber-900 shadow-inner">
            <div className="flex items-center justify-between">
              <h4 className="text-sm font-semibold text-amber-900">Trace occurrences</h4>
              <span className="text-[11px] font-semibold text-amber-600">
                {traceOccurrences.length} occurrences · {traceMessageCount} messages
              </span>
            </div>
            <p className="mt-1 text-[11px] leading-4 text-amber-800/80">
              Matching IE paths show where fields appear; they do not prove value transfer.
            </p>
            <div className="mt-3 space-y-2">
              {traceOccurrences.map((occurrence, idx) => (
                <button
                  key={`${occurrence.messageId}-${idx}`}
                  type="button"
                  onClick={() => handleFocusOccurrence(occurrence)}
                  className="w-full rounded-xl border border-amber-200 bg-white px-3 py-2 text-left text-xs font-medium text-amber-900 shadow-sm transition hover:border-amber-300 hover:bg-amber-50"
                >
                  <div className="flex items-center justify-between">
                    <span className="text-sm font-semibold text-amber-900">
                      {occurrence.label || `#${occurrence.index + 1}`}
                    </span>
                    <span className="flex items-center gap-2 text-[11px] text-amber-600">
                      {occurrence.evidenceSource && (
                        <span>{occurrence.evidenceSource === 'capture' ? 'Capture' : 'Definition'}</span>
                      )}
                      {occurrence.matchKind === 'path' && (
                        <span title="Matched by complete IE path because the node identity differs">Path match</span>
                      )}
                      <span>{occurrence.messageId}</span>
                    </span>
                  </div>
                  {occurrence.iePath?.length ? (
                    <p className="mt-1 text-[11px] text-amber-700">{occurrence.iePath.join(' > ')}</p>
                  ) : null}
                  {occurrence.value !== undefined && occurrence.value !== '' && (
                    <p className="break-all text-[11px] text-amber-600">Value: {occurrence.value}</p>
                  )}
                </button>
              ))}
            </div>
          </section>
        ) : null}

        {activeTab === 'explain' && (
          <section className="rounded-xl border border-purple-100 bg-purple-50/70 p-4 shadow-inner">
            <div className="flex items-center justify-between">
              <h4 className="text-sm font-semibold text-purple-900">AI explanation</h4>
              <span className="text-[10px] font-semibold uppercase tracking-wide text-purple-500">Latest response</span>
            </div>
            {matchingExplanations.length ? (
              <div className="mt-3 space-y-3">
                {matchingExplanations.map((exp, idx) => (
                  <AIExplanationCard
                    key={exp.id || idx}
                    explanation={exp}
                    variant="compact"
                    onJumpToTarget={(target) => {
                      const occurrence = target?.step_uid || target?.message_id;
                      if (occurrence && onFocusMessage) {
                        onFocusMessage(occurrence);
                      }
                    }}
                  />
                ))}
              </div>
            ) : (
              <p className="mt-3 text-xs text-purple-700">No explanations for this selection yet. Ask the AI first.</p>
            )}
          </section>
        )}
      </div>
    </div>
  );
}

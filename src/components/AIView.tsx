import { lazy, Suspense, useEffect, useId, useRef, useState, useSyncExternalStore, type ComponentProps, type KeyboardEvent } from 'react';
import clsx from 'clsx';
import WorkspaceLoading from './WorkspaceLoading';
import { MessageCircleQuestion, Workflow } from 'lucide-react';
import { ErrorBoundary } from './ErrorBoundary';
import AIPreviewPanel from './AIPreviewPanel';
import type { PreviewMode } from './AIPreviewPanel';
import AISelectionDetailPanel from './AISelectionDetailPanel';
import type {
  AIPreviewEntry,
  AIExplanation,
  ApplySequenceOptions,
  GeneratedStep,
  PreviewSelection,
  SelectionActionNotice,
} from '../types/ai';
import type { IENode, MessageStep, TestStep } from '../types/ie';
import type { ReliablePersistQueueHandle } from '../hooks/useReliablePersistQueue';
import { useAITruthContext } from '../hooks/useAITruthContext';
import { isSelectionInSequence } from './ai-chat/chatSession';

import { loadAIChat } from '../utils/workspaceModules';
const LazyAIChat = lazy(loadAIChat);
const splitWorkspaceQuery = '(min-width: 1280px)';
const splitWorkspaceSnapshot = () => window.matchMedia?.(splitWorkspaceQuery).matches ?? false;
function subscribeToWorkspaceWidth(onChange: () => void) {
  const media = window.matchMedia?.(splitWorkspaceQuery);
  media?.addEventListener('change', onChange);
  return () => media?.removeEventListener('change', onChange);
}

export interface AIViewProps {
  qaOnly?: boolean;
  observationChat?: React.ReactNode;
  isReadOnly: boolean;
  sequence: TestStep[];
  caseId?: number | null;
  caseRevision?: number;
  captureSelection?: MessageStep | null;
  caseName: string;
  caseDescription: string;
  conversationId: string;
  activeConversation: any;
  focusedMessageId: string | null;
  currentSelection: PreviewSelection | null;
  selectionMessageStep: MessageStep | null;
  selectionGeneratedStep: GeneratedStep | null;
  selectionMode: 'focus' | 'manual';
  selectionPanelSource: 'workspace' | 'ai';
  showSelectionDetail: boolean;
  latestExplanations: AIExplanation[];
  traceNotice: SelectionActionNotice | null;
  recentSelections: PreviewSelection[];
  libraryError: string | null;
  libraryLoading: boolean;
  pendingSelectionForChat: PreviewSelection | undefined;
  chatFocusMessageId: string | null;
  chatPromptSuggestion: any;
  persistQueueHandle: ReliablePersistQueueHandle;
  onOpenConversationDrawer: (() => void) | undefined;
  onOpenPreview: () => void;
  aiPreviews: AIPreviewEntry[];
  activePreviewId: string | null;
  previewMode: PreviewMode;
  currentPreviewEntry: AIPreviewEntry | null;
  onPreviewModeChange: (mode: PreviewMode) => void;
  onPreviewFlow: (entry: AIPreviewEntry) => void;
  onApplySequence: (steps: GeneratedStep[], options?: ApplySequenceOptions) => void;
  onPreviewSelected: (entry: AIPreviewEntry) => void;
  onAppendToActiveDraft: (entry: AIPreviewEntry) => void;
  onReplaceDraft: (entry: AIPreviewEntry) => void | Promise<void>;
  onBranchDraft: (entry: AIPreviewEntry) => void;
  onRetryPersist: (entry: AIPreviewEntry) => void;
  onSaveToShelf: (entry: AIPreviewEntry) => void | Promise<void>;
  handleFocusChange: (messageId: string | null) => void;
  handlePromptSuggestionConsumed: (id: string) => void;
  onSelectionOverride: (
    selection: PreviewSelection | null,
    options?: { mode?: 'follow-focus' | 'clear' | 'manual' | 'focus' },
  ) => void;
  onRequestPrompt: (question: string, selection?: PreviewSelection) => void;
  onTraceSelectionRequest: ComponentProps<typeof AISelectionDetailPanel>['onTraceSelectionRequest'];
  onActionNotice: (notice: SelectionActionNotice | string | null) => void;
  onRecentSelection: (selection: PreviewSelection) => void;
  onReloadLibrary: () => void;
  onExplanationsUpdate: (explanations: AIExplanation[]) => void;
  highlightedStepIds?: Set<string>;
  setPendingSelectionForChat: (selection: PreviewSelection | undefined) => void;
  setChatFocusMessageId: (id: string | null) => void;
  onQueueSyncedChange: (...args: any[]) => void;
}

export function AIView({
  qaOnly = false,
  observationChat,
  isReadOnly,
  sequence,
  caseId,
  caseRevision,
  captureSelection,
  caseName,
  caseDescription,
  conversationId,
  activeConversation,
  focusedMessageId,
  currentSelection,
  selectionMessageStep,
  selectionGeneratedStep,
  selectionMode,
  selectionPanelSource,
  showSelectionDetail,
  latestExplanations,
  traceNotice,
  recentSelections,
  libraryError,
  libraryLoading,
  pendingSelectionForChat,
  chatFocusMessageId,
  chatPromptSuggestion,
  persistQueueHandle,
  onOpenConversationDrawer,
  onOpenPreview,
  aiPreviews,
  activePreviewId,
  previewMode,
  currentPreviewEntry,
  onPreviewModeChange,
  onPreviewFlow,
  onApplySequence,
  onPreviewSelected,
  onAppendToActiveDraft,
  onReplaceDraft,
  onBranchDraft,
  onRetryPersist,
  onSaveToShelf,
  handleFocusChange,
  handlePromptSuggestionConsumed,
  onSelectionOverride,
  onRequestPrompt,
  onTraceSelectionRequest,
  onActionNotice,
  onRecentSelection,
  onReloadLibrary,
  onExplanationsUpdate,
  highlightedStepIds,
  setPendingSelectionForChat,
  setChatFocusMessageId,
  onQueueSyncedChange,
}: AIViewProps) {
  const [compactPane, setCompactPane] = useState<'chat' | 'preview'>('chat');
  const splitWorkspace = useSyncExternalStore(subscribeToWorkspaceWidth, splitWorkspaceSnapshot, () => false);
  const paneId = useId();
  const chatTab = useRef<HTMLButtonElement>(null);
  const previewTab = useRef<HTMLButtonElement>(null);
  const [decoded, setDecoded] = useState<{ url: string; fields: IENode[] } | null>(null);
  const [decodeError, setDecodeError] = useState(false);
  const [decodeAttempt, setDecodeAttempt] = useState(0);
  const messageSteps = sequence.filter((step): step is MessageStep => step.type === 'message');
  const selectedItem = currentSelection?.items[0];
  const hasWorkspaceField = selectedItem?.kind === 'ie_field' && selectedItem.source === 'workspace';
  // A restored or pinned field belongs to its occurrence, even when browsing focus has moved.
  // Reject stale occurrence IDs instead of borrowing another instance of the same message.
  const detailMessageStep = hasWorkspaceField && currentSelection
    ? isSelectionInSequence({ ...currentSelection, items: [selectedItem] }, sequence)
      ? (selectedItem.stepUid
        ? messageSteps.find(step => step.id === selectedItem.stepUid)
        : messageSteps[selectedItem.index]) ?? null
      : null
    : selectionMessageStep;
  const detailUrl = detailMessageStep?.capture?.detailUrl;
  const needsDecode = Boolean(detailUrl && !detailMessageStep?.capture?.fields.length);
  useEffect(() => {
    if (!detailUrl || !needsDecode) return;
    const controller = new AbortController();
    setDecodeError(false);
    void fetch(detailUrl, { signal: controller.signal }).then(async response => {
      if (!response.ok) throw new Error('Decode unavailable');
      const detail = await response.json() as { fields: IENode[] };
      if (!Array.isArray(detail.fields)) throw new Error('Invalid decoded fields');
      if (!controller.signal.aborted) setDecoded({ url: detailUrl, fields: detail.fields });
    }).catch(() => { if (!controller.signal.aborted) setDecodeError(true); });
    return () => controller.abort();
  }, [detailUrl, needsDecode, decodeAttempt]);
  const decodedMessageStep = detailMessageStep?.capture && decoded && decoded.url === detailUrl
    ? { ...detailMessageStep, capture: { ...detailMessageStep.capture, fields: decoded.fields } }
    : detailMessageStep;
  const truth = useAITruthContext(sequence, decodedMessageStep);
  const resolvedMessageStep = truth.selectedStep;

  const focusChatReference = (messageId: string | null) => {
    focusPreviewMessage(messageId);
    if (messageId) setCompactPane('preview');
  };

  const focusPreviewMessage = (messageId: string | null) => {
    handleFocusChange(messageId);
    if (!messageId) {
      onSelectionOverride(null, { mode: 'clear' });
      return;
    }

    const index = messageSteps.findIndex((step) => step.id === messageId || step.messageId === messageId);
    const step = messageSteps[index];
    if (!step) return;
    const label = step.messageName || step.summary || step.comment || step.messageId || 'Message';
    const selection: PreviewSelection = {
      id: `workspace-focus-${step.id}`,
      modeHint: 'focus',
      source: 'workspace',
      title: `${index + 1}. ${label}`,
      items: [{
        kind: 'message_step',
        source: 'workspace',
        index,
        stepUid: step.id,
        messageId: step.messageId || step.id,
        label: `${index + 1}. ${label}`,
        focusHint: `Explain what happens during "${label}" and how it links to the surrounding messages.`,
      }],
    };
    onSelectionOverride(selection, { mode: 'focus' });
  };

  const handleSendSelectionToChat = (selection: PreviewSelection) => {
    setPendingSelectionForChat(selection);
    setCompactPane('chat');
  };

  const handleRequestPrompt = (question: string, selection?: PreviewSelection) => {
    onRequestPrompt(question, selection);
    setCompactPane('chat');
  };

  function navigatePaneTabs(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight' && event.key !== 'Home' && event.key !== 'End') return;
    event.preventDefault();
    const pane = event.key === 'Home' ? 'chat' : event.key === 'End' ? 'preview' : compactPane === 'chat' ? 'preview' : 'chat';
    setCompactPane(pane);
    (pane === 'chat' ? chatTab : previewTab).current?.focus();
  }

  return (
    <ErrorBoundary>
      <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-white">
        <div className="ai-view-switcher flex shrink-0 border-b border-gray-200 bg-white px-3 xl:hidden" role="tablist" aria-label="AI workspace" onKeyDown={navigatePaneTabs}>
          <button
            ref={chatTab}
            id={`${paneId}-chat-tab`}
            type="button"
            role="tab"
            aria-controls={`${paneId}-chat`}
            aria-selected={compactPane === 'chat'}
            tabIndex={compactPane === 'chat' ? 0 : -1}
            onClick={() => setCompactPane('chat')}
            className={clsx('inline-flex min-h-10 items-center gap-2 border-b-2 px-3 text-xs font-semibold transition-colors', compactPane === 'chat' ? 'border-blue-600 text-blue-700' : 'border-transparent text-gray-500 hover:text-gray-800')}
          >
            <MessageCircleQuestion className="h-4 w-4" aria-hidden="true" />
            Ask AI
          </button>
          <button
            ref={previewTab}
            id={`${paneId}-preview-tab`}
            type="button"
            role="tab"
            aria-controls={`${paneId}-preview`}
            aria-selected={compactPane === 'preview'}
            tabIndex={compactPane === 'preview' ? 0 : -1}
            onClick={() => setCompactPane('preview')}
            className={clsx('inline-flex min-h-10 items-center gap-2 border-b-2 px-3 text-xs font-semibold transition-colors', compactPane === 'preview' ? 'border-blue-600 text-blue-700' : 'border-transparent text-gray-500 hover:text-gray-800')}
          >
            <Workflow className="h-4 w-4" aria-hidden="true" />
            Flow preview
            <span className="tabular-nums text-[10px] font-medium text-slate-600">{messageSteps.length} messages</span>
          </button>
        </div>
        <div className={clsx(
          'grid min-h-0 min-w-0 flex-1 grid-cols-1',
          isReadOnly
            ? 'xl:grid-cols-[minmax(280px,0.72fr)_minmax(560px,1.28fr)]'
            : 'xl:grid-cols-[minmax(560px,1.08fr)_minmax(420px,0.92fr)]',
        )}>
          <section id={`${paneId}-chat`} role={splitWorkspace ? undefined : 'tabpanel'}
            aria-label={splitWorkspace ? 'AI conversation' : undefined} aria-labelledby={splitWorkspace ? undefined : `${paneId}-chat-tab`}
            className={clsx('min-h-0 min-w-0', compactPane === 'chat' ? 'flex' : 'hidden', 'xl:flex')}>
          {observationChat ?? <Suspense fallback={<WorkspaceLoading label="Loading AI chat…" />}>
            <LazyAIChat
              activeSequence={truth.activeSequence}
              caseId={caseId}
              caseRevision={caseRevision}
              captureSelection={resolvedMessageStep?.capture?.assetId ? resolvedMessageStep : captureSelection}
              caseName={caseName}
              caseDescription={caseDescription}
              conversationId={conversationId}
              activeConversation={activeConversation}
              readOnly={isReadOnly}
              qaOnly={qaOnly}
              onShowConversationDrawer={onOpenConversationDrawer}
              onOpenPreview={onOpenPreview}
              onPreviewFlow={isReadOnly || qaOnly ? undefined : onPreviewFlow}
              previewMode={previewMode}
              currentPreviewEntry={previewMode === 'ai' ? currentPreviewEntry : null}
              focusedMessageId={focusedMessageId}
              onFocusMessage={focusChatReference}
              pendingSelection={pendingSelectionForChat}
              onClearPendingSelection={() => setPendingSelectionForChat(undefined)}
              focusChatMessageId={chatFocusMessageId}
              onClearFocusChatMessage={() => setChatFocusMessageId(null)}
              promptSuggestion={chatPromptSuggestion}
              onPromptSuggestionConsumed={handlePromptSuggestionConsumed}
              currentSelection={currentSelection}
              selectionMessageStep={resolvedMessageStep}
              onExplanationsUpdate={onExplanationsUpdate}
              persistQueueHandle={persistQueueHandle}
              onQueueSyncedChange={onQueueSyncedChange}
            />
          </Suspense>}
          </section>
          <aside id={`${paneId}-preview`} role={splitWorkspace ? undefined : 'tabpanel'}
            aria-label={splitWorkspace ? 'Signaling preview' : undefined} aria-labelledby={splitWorkspace ? undefined : `${paneId}-preview-tab`}
            className={clsx('relative min-h-0 min-w-0 overflow-hidden', compactPane === 'preview' ? 'flex' : 'hidden', 'xl:flex xl:border-l xl:border-gray-200')}>
            <AIPreviewPanel
              embedded
              showModeToggle={!qaOnly}
              mode={previewMode}
              onModeChange={onPreviewModeChange}
              workspaceSteps={sequence}
              aiPreviews={aiPreviews}
              activePreviewId={activePreviewId}
              onPreviewSelected={onPreviewSelected}
              onAppendToActiveDraft={qaOnly ? () => {} : onAppendToActiveDraft}
              onReplaceDraft={isReadOnly || qaOnly ? undefined : onReplaceDraft}
              onBranchDraft={isReadOnly || qaOnly ? undefined : onBranchDraft}
              onSaveToShelf={isReadOnly || qaOnly ? undefined : onSaveToShelf}
              onRetryPersist={onRetryPersist}
              onApplySequence={isReadOnly || qaOnly ? undefined : onApplySequence}
              focusedMessageId={focusedMessageId}
              onFocusChange={focusPreviewMessage}
              onSendSelectionToChat={handleSendSelectionToChat}
              highlightedStepIds={highlightedStepIds}
            />
            {showSelectionDetail && currentSelection && (
              <div className="absolute inset-0 z-30 flex justify-end bg-slate-950/10" role="region" aria-label="Selected message details">
                <div className="flex h-full w-full max-w-[420px] flex-col border-l border-gray-200 bg-white shadow-xl">
                  {hasWorkspaceField && !detailMessageStep && (
                    <div role="status" className="border-b border-gray-100 px-4 py-2 text-xs text-gray-600">
                      This message is no longer available in the current flow.
                    </div>
                  )}
                  {needsDecode && decoded?.url !== detailUrl && (
                    <div role="status" className="border-b border-gray-100 px-4 py-2 text-xs text-gray-600">
                      {decodeError ? <>Captured fields could not be loaded. <button type="button" className="font-semibold text-blue-700" onClick={() => setDecodeAttempt(value => value + 1)}>Retry</button></> : 'Loading captured IE fields…'}
                    </div>
                  )}
                  <div className="min-h-0 flex-1">
                  {(truth.loading || truth.error) && <div role="status" className="border-b border-gray-100 px-4 py-2 text-xs text-gray-600">
                    {truth.error ? <>Truth reference could not be loaded. <button type="button" className="font-semibold text-blue-700" onClick={truth.retry}>Retry</button></> : 'Loading linked Truth…'}
                  </div>}
                  <AISelectionDetailPanel
                    embedded
                    selection={currentSelection}
                    messageStep={resolvedMessageStep}
                    steps={truth.activeSequence}
                    generatedStep={selectionGeneratedStep}
                    source={selectionPanelSource}
                    selectionMode={selectionMode}
                    onAttachSelection={handleSendSelectionToChat}
                    onSelectionOverride={onSelectionOverride}
                    onRequestPrompt={handleRequestPrompt}
                    explanations={latestExplanations}
                    onFocusMessage={handleFocusChange}
                    onTraceSelectionRequest={onTraceSelectionRequest}
                    libraryError={libraryError}
                    libraryLoading={libraryLoading}
                    onReloadLibrary={onReloadLibrary}
                    traceNotice={traceNotice}
                    onActionNotice={onActionNotice}
                    recentSelections={recentSelections}
                    onRecentSelection={onRecentSelection}
                  />
                  </div>
                </div>
              </div>
            )}
          </aside>
        </div>
      </div>
    </ErrorBoundary>
  );
}

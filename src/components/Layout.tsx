import { type LabRun } from '../utils/labProcedure';
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import clsx from 'clsx';
import { toast } from 'sonner';
import { AnimatePresence, motion } from 'motion/react';
import Header from './Header';
import MainContent from './MainContent';
const ExploreWorkspace = lazy(() => import('./ExploreWorkspace'));
import RetainedMode from './RetainedMode';
import { useWorkspaceNavigation, type ViewMode, type Workspace } from '../hooks/useWorkspaceNavigation';
import { TestStep } from '../types/ie';
import { useAuth } from '../contexts/useAuth';
import { useConfirm } from '../contexts/useConfirm';
import ConversationDrawer from './ConversationDrawer';
import type { ConversationSummary } from '../types/ai';
import type { CaseRecord, SavedCaseLink, PendingCaseWrite } from '../types/case';
import { CaseWriteError, newSaveOperationId, persistBrowserCaseWrite, readBrowserCaseWrite, removeBrowserCaseWrite,
  matchesSavedDraft, sendCaseWrite } from '../utils/casePersistence';
import type { CaptureImportDraft } from '../utils/captureImport';
import type { RecordedDraft } from '../utils/publicCase';
import { readWalkthroughBinding, readWalkthroughs, walkthroughOutlines, type Walkthrough, type WalkthroughBinding } from '../utils/walkthrough';
import type { ChatMessage } from '../types/chat';
import { createChatSessionStore } from './ai-chat/chatSessionStore';
import { defaultQueueSnapshot, useReliablePersistQueue } from '../hooks/useReliablePersistQueue';
import type { InstanceRoleMapV1 } from '../utils/roles';
import { compiledContextRefsFromSteps } from '../utils/compiledContextCase';
import { isEditableCaseSequence, projectGuiCase } from '../utils/guiCaseProjection';
import { downloadCaseJson } from '../utils/downloadCaseJson';
import { clearMessageLibraryCache } from '../utils/dataLoader';
import LocalDraftsModal from './LocalDraftsModal';
import { createBrowserCaseDraftStore, CASE_DRAFT_STORAGE_PREFIX, LEGACY_CASE_DRAFT_STORAGE_KEY,
  LEGACY_LAB_DRAFT_STORAGE_KEY, type BrowserCaseDraftStore, type LocalCaseDraftRecord } from '../utils/localCaseDraft';

const QUEUE_BEACON_BATCH = 25;
const QUEUE_BEACON_RETRY_ATTEMPTS = 2;
const QUEUE_BEACON_RETRY_DELAY_MS = 350;
const QUEUE_SUCCESS_VISIBILITY_MS = 4000;

const generateTempConversationId = () => `temp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

interface SaveCaseOptions {
  resetConversation?: boolean;
  forceNew?: boolean;
  kind?: 'case' | 'procedure';
}

interface LoadCaseOptions {
  forkConversation?: boolean;
}

export default function Layout({ sourceRead = false, operationDetailRead = false }: { sourceRead?: boolean; operationDetailRead?: boolean }) {
  useEffect(() => () => { clearMessageLibraryCache(); }, []);
  const { workspace, viewMode, switchWorkspace, setViewMode } = useWorkspaceNavigation();
  const explorePreviewActive = useRef(false);
  explorePreviewActive.current = workspace === 'explore' && viewMode === 'preview';
  const [sequence, setSequence] = useState<TestStep[]>([]);
  const [walkthroughs, setWalkthroughs] = useState<Walkthrough[]>([]);
  const [walkthroughSource, setWalkthroughSource] = useState<WalkthroughBinding>();
  const [useInstanceLanes, setUseInstanceLanes] = useState(false);
  const [instanceRoleMap, setInstanceRoleMap] = useState<InstanceRoleMapV1 | null>(null);
  const [caseName, setCaseName] = useState('');
  const [caseDescription, setCaseDescription] = useState('');
  const [hasLoadedDraft, setHasLoadedDraft] = useState(false);
  const [draftRestoreError, setDraftRestoreError] = useState(false);
  const [draftSaveError, setDraftSaveError] = useState('');
  const [draftSaveAttempt, setDraftSaveAttempt] = useState(0);
  const localDraftStore = useRef<BrowserCaseDraftStore | null>(null);
  const [localDraftsOpen, setLocalDraftsOpen] = useState(false);
  const [localDrafts, setLocalDrafts] = useState<LocalCaseDraftRecord[]>([]);
  const [localDraftListError, setLocalDraftListError] = useState('');
  const [recordedRun, setRecordedRun] = useState<LabRun | null>(null);
  const [conversationId, setConversationId] = useState<string>(generateTempConversationId());
  const [isPublicCase, setIsPublicCase] = useState(false);
  const [currentCaseId, setCurrentCaseId] = useState<number | null>(null);
  const [isCaseOwner, setIsCaseOwner] = useState(false);
  const [conversations, setConversations] = useState<ConversationSummary[]>([]);
  const [conversationsLoading, setConversationsLoading] = useState(false);
  const [isConversationDrawerOpen, setConversationDrawerOpen] = useState(false);
  const pendingConversationRef = useRef<string | null>(null);
  const caseActivityRef = useRef<{ hasContent: boolean; suggestedTitle: string }>({
    hasContent: false,
    suggestedTitle: 'New conversation',
  });
  const { token, user } = useAuth();
  const draftOwnerId = user?.id ?? null;
  const chatSessionStore = useMemo(() => createChatSessionStore(draftOwnerId), [draftOwnerId]);
  const restoredConversationRef = useRef<string | null>(null);
  const { confirm } = useConfirm();
  const draftInput = useMemo(() => ({ sequence, walkthroughs, walkthroughSource, useInstanceLanes, instanceRoleMap, caseName,
    caseDescription, conversationId, isPublicCase }),
    [sequence, walkthroughs, walkthroughSource, useInstanceLanes, instanceRoleMap, caseName, caseDescription, conversationId, isPublicCase]);
  const latestDraftInput = useRef(draftInput);
  latestDraftInput.current = draftInput;
  const latestEditorContext = useRef({ token, currentCaseId, isCaseOwner });
  latestEditorContext.current = { token, currentCaseId, isCaseOwner };
  const editorMounted = useRef(true);
  const caseLoadRequest = useRef(0);
  const caseSavePending = useRef(false);
  const savedCaseLink = useRef<SavedCaseLink | null>(null);
  const pendingCaseWrite = useRef<PendingCaseWrite | null>(null);
  const acknowledgingStore = useRef<BrowserCaseDraftStore | null>(null);
  const continuationBlocked = useRef(false);
  const [casePersistenceNotice, setCasePersistenceNotice] = useState('');
  const acknowledgedDraft = useRef<typeof draftInput | null>(null);
  useEffect(() => {
    editorMounted.current = true;
    return () => { editorMounted.current = false; };
  }, []);
  const preserveCurrentDraft = useCallback(async () => {
    if (!editorMounted.current) return false;
    if (acknowledgingStore.current && acknowledgingStore.current === localDraftStore.current) return false;
    let store = localDraftStore.current;
    const isCurrent = () => editorMounted.current && localDraftStore.current === store;
    try {
      store = localDraftStore.current ??= createBrowserCaseDraftStore(draftOwnerId);
      const result = await store.write({ ...latestDraftInput.current,
        serverCase: savedCaseLink.current ?? undefined, pendingSaveId: pendingCaseWrite.current?.id }, isCurrent);
      if (!isCurrent()) return false;
      setDraftSaveError(result.reloadLinked ? '' : 'Draft saved locally, but automatic reload recovery is unavailable. Use Local drafts or export your draft.');
      return true;
    } catch (error) {
      console.warn('Failed to persist case draft', error);
      if (isCurrent()) setDraftSaveError('Your draft could not be saved locally. Keep this page open and export it before leaving.');
      return false;
    }
  }, [draftOwnerId]);
  const resetPersistence = useCallback(() => {
    localDraftStore.current = createBrowserCaseDraftStore(draftOwnerId);
    savedCaseLink.current = null; pendingCaseWrite.current = null;
    acknowledgedDraft.current = null; continuationBlocked.current = false; setCasePersistenceNotice('');
  }, [draftOwnerId]);
  const verifySavedCase = useCallback(async () => {
    const link = savedCaseLink.current;
    const store = localDraftStore.current;
    if (!link || pendingCaseWrite.current) return;
    continuationBlocked.current = true;
    setCasePersistenceNotice('Checking the saved Case before continuing…');
    const isCurrent = () => editorMounted.current && localDraftStore.current === store
      && savedCaseLink.current === link && latestEditorContext.current.token === token;
    if (!token || link.ownerId !== draftOwnerId) {
      setCasePersistenceNotice('Sign in to the original account to continue this saved Case. Your local work is kept.'); return;
    }
    try {
      const response = await fetch(`/api/cases/${link.caseId}?metadata=1`, { headers: { Authorization: `Bearer ${token}` } });
      const data = await response.json();
      if (!isCurrent()) return;
      if (!response.ok || data.is_owner !== true || data.id !== link.caseId) {
        setCasePersistenceNotice('This saved Case is unavailable for this account. Your draft is kept; retry access or save a separate private copy.'); return;
      }
      if (data.revision !== link.revision) {
        setCasePersistenceNotice('This Case changed elsewhere. Your local work is kept. Open the latest version from My Cases or use Save As for a separate private copy.'); return;
      }
      setCurrentCaseId(link.caseId); setIsCaseOwner(true);
      continuationBlocked.current = false; setCasePersistenceNotice('Local draft restored. Save to update the original Case.');
    } catch {
      if (isCurrent()) setCasePersistenceNotice('Could not check the saved Case. Your draft is kept. Retry the connection before updating the original.');
    }
  }, [token, draftOwnerId]);
  const refreshLocalDrafts = useCallback(async () => {
    let store = localDraftStore.current;
    const isCurrent = () => editorMounted.current && localDraftStore.current === store;
    try {
      store = localDraftStore.current ??= createBrowserCaseDraftStore(draftOwnerId);
      const records = await store.list();
      if (isCurrent()) { setLocalDrafts(records); setLocalDraftListError(''); }
    } catch { if (isCurrent()) setLocalDraftListError('Local drafts could not be read. Keep this page open and export your current draft.'); }
  }, [draftOwnerId]);
  useEffect(() => {
    if (!localDraftsOpen) return;
    refreshLocalDrafts();
    const refresh = (event: StorageEvent) => {
      if (event.key === null || event.key === LEGACY_CASE_DRAFT_STORAGE_KEY || event.key === LEGACY_LAB_DRAFT_STORAGE_KEY
        || event.key.startsWith(CASE_DRAFT_STORAGE_PREFIX)) refreshLocalDrafts();
    };
    window.addEventListener('storage', refresh); window.addEventListener('focus', refreshLocalDrafts);
    return () => { window.removeEventListener('storage', refresh); window.removeEventListener('focus', refreshLocalDrafts); };
  }, [localDraftsOpen, refreshLocalDrafts]);
  const queueSyncedHandlerRef = useRef<Partial<Record<Workspace, ((messageId: string) => void) | null>>>({});
  const handleQueueSynced = useCallback((messageId: string) => {
    Object.values(queueSyncedHandlerRef.current).forEach(handler => handler?.(messageId));
  }, []);
  const persistQueueHandle = useReliablePersistQueue({
    ownerId: draftOwnerId,
    token,
    onSynced: handleQueueSynced,
  });
  const queueState = persistQueueHandle.queueState || defaultQueueSnapshot;
  const queuePendingCount = useMemo(
    () => queueState.pending + queueState.waiting + queueState.running,
    [queueState],
  );
  const queueErrorCount = queueState.error;
  const [beaconState, setBeaconState] = useState<{ pending: boolean; error: string | null; lastSuccessAt: number | null }>({
    pending: false,
    error: null,
    lastSuccessAt: null,
  });
  const [showSuccessBanner, setShowSuccessBanner] = useState(false);
  const derivedPendingCount =
    queuePendingCount > 0
      ? queuePendingCount
      : beaconState.pending
        ? Math.max(queueState.total, 1)
        : 0;
  const derivedErrorCount = queueErrorCount + (beaconState.error ? 1 : 0);
  const queueNeedsAttention = derivedPendingCount > 0 || derivedErrorCount > 0;
  const registerQueueSyncedHandler = useCallback((handler: ((id: string) => void) | null) => {
    queueSyncedHandlerRef.current.studio = handler;
  }, []);
  const registerExploreQueueSyncedHandler = useCallback((handler: ((id: string) => void) | null) => {
    queueSyncedHandlerRef.current.explore = handler;
  }, []);
  const queueBannerTone =
    beaconState.error || queueState.lastError || queueErrorCount > 0
      ? 'error'
      : beaconState.pending || queuePendingCount > 0
        ? 'pending'
        : 'idle';
  const queueBannerMessage =
    queueBannerTone === 'error'
      ? beaconState.error || queueState.lastError || `${queueErrorCount} chat messages failed to save. Please retry.`
      : queueBannerTone === 'pending'
        ? beaconState.pending
          ? 'Making sure every chat message is saved. Please wait…'
          : `Saving ${derivedPendingCount} chat messages… please keep this tab open.`
        : '';

  useEffect(() => {
    if (typeof window === 'undefined') return;
    if (!beaconState.lastSuccessAt) {
      setShowSuccessBanner(false);
      return;
    }
    setShowSuccessBanner(true);
    const timer = window.setTimeout(() => {
      setShowSuccessBanner(false);
    }, QUEUE_SUCCESS_VISIBILITY_MS);
    return () => {
      window.clearTimeout(timer);
    };
  }, [beaconState.lastSuccessAt]);

  const exportPendingJobs = persistQueueHandle.exportJobs;
  const acknowledgeJobs = persistQueueHandle.acknowledgeJobs;
  const getAuthToken = persistQueueHandle.getAuthToken;

  const flushPendingJobs = useCallback(
    async (options?: { silent?: boolean }) => {
      if (typeof window === 'undefined') return;
      const authToken = getAuthToken?.();
      const isCurrentQueue = () => Boolean(authToken) && getAuthToken() === authToken;
      const totalJobsHint = queueState.total || 0;
      if (!totalJobsHint) return;
      const snapshotLimit = Math.max(totalJobsHint, QUEUE_BEACON_BATCH);
      const snapshot = exportPendingJobs(Math.max(snapshotLimit, QUEUE_BEACON_BATCH));
      if (!snapshot.length) return;
      if (!authToken) {
        if (!options?.silent) {
          setBeaconState((prev) => ({
            pending: false,
            error: 'You are not logged in, so chat history cannot be saved.',
            lastSuccessAt: prev.lastSuccessAt,
          }));
        }
        return;
      }

      const buildPayload = (
        chunk: Array<{ jobId: string; conversationId: string; message: ChatMessage }>,
        batchIndex: number,
      ) => {
        const remainingAfterBatch = Math.max(snapshot.length - (batchIndex + 1) * QUEUE_BEACON_BATCH, 0);
        return {
          pending: chunk.map((entry) => ({
            conversationId: entry.conversationId,
            message: entry.message,
          })),
          totalPending: snapshot.length,
          remainingAfterBatch,
          batchIndex,
          batchSize: chunk.length,
          triggeredAt: Date.now(),
        };
      };

      const trySendBeacon = (body: string) => {
        if (typeof navigator === 'undefined' || typeof navigator.sendBeacon !== 'function') {
          return false;
        }
        try {
          const blob = new Blob([body], { type: 'application/json' });
          return navigator.sendBeacon('/api/ai/chat/queue/beacon', blob);
        } catch (error) {
          console.warn('Queue beacon sendBeacon failed', error);
          return false;
        }
      };

      if (options?.silent) {
        for (let start = 0; start < snapshot.length; start += QUEUE_BEACON_BATCH) {
          if (!isCurrentQueue()) return;
          const chunk = snapshot.slice(start, start + QUEUE_BEACON_BATCH);
          if (!chunk.length) break;
          const payload = buildPayload(chunk, Math.floor(start / QUEUE_BEACON_BATCH));
          const bodyForFetch = JSON.stringify(payload);
          const bodyForBeacon = JSON.stringify({ ...payload, token: authToken });
          const beaconSent = trySendBeacon(bodyForBeacon);
          if (!beaconSent) {
            fetch('/api/ai/chat/queue/beacon', {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${authToken}`,
              },
              body: bodyForFetch,
              keepalive: true,
            }).catch(() => {});
          }
        }
        return;
      }

      setBeaconState((prev) => ({
        pending: true,
        error: null,
        lastSuccessAt: prev.lastSuccessAt,
      }));
      let hadError = false;

      const sendChunkWithFetch = async (payloadBody: string, attempt = 1): Promise<boolean> => {
        if (!isCurrentQueue()) return false;
        try {
          const response = await fetch('/api/ai/chat/queue/beacon', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${authToken}`,
            },
            body: payloadBody,
            keepalive: true,
          });
          if (!response.ok) {
            throw new Error(`HTTP ${response.status}`);
          }
          if (!isCurrentQueue()) return false;
          const receipt = await response.json();
          const submitted = JSON.parse(payloadBody).pending.length;
          if (receipt.accepted !== submitted || receipt.submitted !== submitted || receipt.truncated || receipt.errors?.length) {
            throw new Error('The server did not confirm every chat message. The batch remains queued.');
          }
          return true;
        } catch (error) {
          console.warn(`Queue beacon fetch failed (attempt ${attempt})`, error);
          if (attempt >= QUEUE_BEACON_RETRY_ATTEMPTS) {
            return false;
          }
          await new Promise((resolve) => setTimeout(resolve, QUEUE_BEACON_RETRY_DELAY_MS * attempt));
          return sendChunkWithFetch(payloadBody, attempt + 1);
        }
      };

      for (let start = 0; start < snapshot.length; start += QUEUE_BEACON_BATCH) {
        if (!isCurrentQueue()) return;
        const chunk = snapshot.slice(start, start + QUEUE_BEACON_BATCH);
        if (!chunk.length) break;
        const batchIndex = Math.floor(start / QUEUE_BEACON_BATCH);
        const payload = buildPayload(chunk, batchIndex);
        const success = await sendChunkWithFetch(JSON.stringify(payload));
        if (!isCurrentQueue()) return;
        if (success) {
          await acknowledgeJobs(chunk);
        } else {
          hadError = true;
        }
      }

      if (!isCurrentQueue()) return;
      setBeaconState((prev) => ({
        pending: false,
        error: hadError ? 'Some chat messages were not saved. Please try again later.' : null,
        lastSuccessAt: hadError ? prev.lastSuccessAt : Date.now(),
      }));
    },
    [acknowledgeJobs, exportPendingJobs, getAuthToken, queueState.total],
  );

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handleBeforeUnload = () => {
      void flushPendingJobs({ silent: true });
    };
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        void flushPendingJobs({ silent: true });
      }
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      window.removeEventListener('beforeunload', handleBeforeUnload);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [flushPendingJobs]);

  const handleManualQueueFlush = useCallback(() => {
    void flushPendingJobs();
  }, [flushPendingJobs]);

  const ensureQueueReady = useCallback(
    async (options?: { force?: boolean }) => {
      if (options?.force || !queueNeedsAttention) {
        return true;
      }
      if (typeof window === 'undefined') return false;
      const messageParts: string[] = [];
      if (derivedErrorCount > 0) {
        messageParts.push('Some chat messages failed to save');
      }
      if (derivedPendingCount > 0 && derivedErrorCount === 0) {
        messageParts.push(`${derivedPendingCount} chat messages are still saving`);
      }
      const baseMessage = messageParts.join(', ') || 'Chat messages are still being saved';
      return confirm({
        title: 'Leave before messages save?',
        description: `${baseMessage}.\n\nDo you want to continue?`,
        confirmText: 'Continue',
        cancelText: 'Stay',
      });
    },
    [queueNeedsAttention, derivedErrorCount, derivedPendingCount, confirm],
  );

  const guardedSetConversationId = useCallback(
    async (nextId: string, options?: { force?: boolean }) => {
      if (!nextId) return false;
      if (nextId === conversationId) return true;
      if (!(await ensureQueueReady(options))) {
        return false;
      }
      setConversationId(nextId);
      return true;
    },
    [conversationId, ensureQueueReady],
  );

  const guardedSetViewMode = useCallback(
    async (nextMode: ViewMode, options?: { force?: boolean }) => {
      if (nextMode === viewMode) return;
      if (!options?.force && !(await ensureQueueReady())) {
        return;
      }
      setViewMode(nextMode);
    },
    [viewMode, ensureQueueReady, setViewMode],
  );

  const guardedSwitchWorkspace = useCallback(async (next: Workspace) => {
    if (next === workspace || !(await ensureQueueReady())) return;
    switchWorkspace(next);
  }, [workspace, ensureQueueReady, switchWorkspace]);

  const applyLabRun = useCallback((run: LabRun) => {
    void (async () => {
      if (!(await ensureQueueReady())) return;
      setRecordedRun(run);
      switchWorkspace('explore');
      setViewMode('preview');
    })();
  }, [ensureQueueReady, switchWorkspace, setViewMode]);

  const beginNewConversation = useCallback(
    async (title?: string, options?: { bypassQueueCheck?: boolean }) => {
      const previousId = conversationId;
      const localId = generateTempConversationId();
      const switched = options?.bypassQueueCheck
        ? await guardedSetConversationId(localId, { force: true })
        : await guardedSetConversationId(localId);
      if (!switched) {
        return previousId;
      }
      if (!token) {
        return localId;
      }
      pendingConversationRef.current = localId;
      try {
        const trimmedTitle = title?.trim();
        const payload = trimmedTitle ? { conversationId: localId, title: trimmedTitle } : { conversationId: localId };
        const res = await fetch('/api/ai/conversations', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify(payload),
        });
        const data = await res.json();
        if (!res.ok || !data?.conversation) {
          throw new Error(data?.error || 'Failed to create conversation');
        }
        const serverId: string = data.conversation.conversationId;
        await guardedSetConversationId(serverId, { force: true });
        pendingConversationRef.current = null;
        setConversations((prev) => {
          const filtered = prev.filter((item) => item.conversationId !== serverId);
          return [data.conversation, ...filtered];
        });
        return serverId;
      } catch (error) {
        console.warn('Failed to create conversation', error);
        pendingConversationRef.current = null;
        if (previousId) {
          await guardedSetConversationId(previousId, { force: true });
          return previousId;
        }
        return localId;
      }
    },
    [token, conversationId, guardedSetConversationId],
  );

  useEffect(() => {
    const nameValue = caseName.trim();
    const descriptionValue = caseDescription.trim();
    const hasContent = Boolean(nameValue || descriptionValue || sequence.length);
    caseActivityRef.current = {
      hasContent,
      suggestedTitle: nameValue || 'New conversation',
    };
  }, [caseName, caseDescription, sequence.length]);

  const createConversationRecord = useCallback(
    async (requestedId: string, title?: string): Promise<ConversationSummary | null> => {
      if (!token) return null;
      const normalizedId = requestedId?.trim();
      if (!normalizedId) return null;
      try {
        const payload: Record<string, string> = { conversationId: normalizedId };
        const trimmedTitle = title?.trim();
        if (trimmedTitle) {
          payload.title = trimmedTitle;
        }
        const res = await fetch('/api/ai/conversations', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify(payload),
        });
        if (res.status === 409) {
          return null;
        }
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          return null;
        }
        if (data?.conversation && typeof data.conversation === 'object') {
          return data.conversation as ConversationSummary;
        }
      } catch (error) {
        console.warn('Failed to create conversation record', error);
      }
      return null;
    },
    [token],
  );

  useEffect(() => {
    if (hasLoadedDraft) return;
    if (typeof window === 'undefined') {
      setHasLoadedDraft(true);
      return;
    }
    let active = true;
    let store = localDraftStore.current;
    const isCurrent = () => active && editorMounted.current && localDraftStore.current === store;
    const restore = async () => { try {
      store = localDraftStore.current ??= createBrowserCaseDraftStore(draftOwnerId);
      const record = await store.read();
      if (!isCurrent()) return;
      if (!record || record.observation) return;
      if (!record.payload || !isEditableCaseSequence(record.payload.sequence)) {
        throw new Error('This draft uses an unsupported format. Export the original from Local drafts.');
      }
      const parsed = projectGuiCase(record.payload);
      const recoveredCopy = parsed !== record.payload;
      if (recoveredCopy && parsed.pendingSaveId) {
        throw new Error('This older draft has a pending save. Open a separate copy or export the original from Local drafts.');
      }
      savedCaseLink.current = recoveredCopy ? null : parsed.serverCase ?? null;
      if (recoveredCopy) setCasePersistenceNotice('Opened an editable copy of an older draft. The original is in Local drafts.');
      if (parsed.pendingSaveId) {
        try {
          if (draftOwnerId === null) throw new Error('Sign in to the original account to confirm the pending save.');
          const operation = await readBrowserCaseWrite(draftOwnerId, parsed.pendingSaveId);
          if (!isCurrent()) return;
          pendingCaseWrite.current = operation;
          setCasePersistenceNotice('A previous save is not confirmed. Use Save to check that operation before saving further changes.');
        } catch (error) {
          if (!isCurrent()) return;
          continuationBlocked.current = true;
          setDraftRestoreError(true);
          setCasePersistenceNotice(error instanceof Error ? error.message : 'The pending save could not be restored. Your draft is kept.');
        }
      } else if (savedCaseLink.current) void verifySavedCase();
      if (parsed && typeof parsed === 'object') {
        if (Array.isArray(parsed.sequence)) {
          setSequence(parsed.sequence as TestStep[]);
        }
        setWalkthroughs(readWalkthroughs(parsed.walkthroughs) ?? []);
        setWalkthroughSource(readWalkthroughBinding(parsed.walkthroughSource));
        if (typeof parsed.useInstanceLanes === 'boolean') {
          setUseInstanceLanes(parsed.useInstanceLanes);
        }
        if (parsed.instanceRoleMap && typeof parsed.instanceRoleMap === 'object') {
          setInstanceRoleMap(parsed.instanceRoleMap as InstanceRoleMapV1);
        }
        if (typeof parsed.caseName === 'string') {
          setCaseName(parsed.caseName);
        }
        if (typeof parsed.caseDescription === 'string') {
          setCaseDescription(parsed.caseDescription);
        }
        const storedConversationId = recoveredCopy ? generateTempConversationId()
          : typeof parsed.conversationId === 'string' ? parsed.conversationId : null;
        restoredConversationRef.current = storedConversationId;
        // A global legacy chat cache is not an account-owned continuation source.
        const storedSessionIds: string[] = [];
        const hasCaseContent =
          Boolean(parsed.caseName || parsed.walkthroughs?.length) || (Array.isArray(parsed.sequence) && parsed.sequence.length > 0);
        const hasChatHistory = storedSessionIds.length > 0;
        const isBlankDraft = !storedConversationId && !hasCaseContent && !hasChatHistory;
        if (isBlankDraft) {
          void beginNewConversation(undefined, { bypassQueueCheck: true });
          setCurrentCaseId(null);
          setIsCaseOwner(false);
        } else if (storedConversationId) {
          // Restoration is already scoped to this account. Select it in the
          // same commit as the draft before enabling conversation discovery.
          setConversationId(storedConversationId);
        }
        if (typeof parsed.isPublicCase === 'boolean') {
          setIsPublicCase(!recoveredCopy && parsed.isPublicCase);
        }
      }
    } catch (error) {
      console.warn('Failed to restore case draft', error);
      if (isCurrent()) {
        setDraftRestoreError(true);
        if (error instanceof Error) setCasePersistenceNotice(error.message);
      }
    } finally {
      if (isCurrent()) setHasLoadedDraft(true);
    } };
    void restore();
    return () => { active = false; };
  }, [hasLoadedDraft, beginNewConversation, guardedSetConversationId, draftOwnerId, verifySavedCase]);

  const fetchConversations = useCallback(async () => {
    if (!token || !hasLoadedDraft) return;
    const isCurrent = () => editorMounted.current && latestEditorContext.current.token === token
      && latestDraftInput.current.conversationId === conversationId;
    setConversationsLoading(true);
    try {
      await persistQueueHandle.whenReady?.();
      if (!isCurrent()) return;
      const pendingAtRead = pendingConversationRef.current;
      const res = await fetch('/api/ai/conversations', {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!res.ok) {
        const text = await res.text();
        throw new Error(text || 'Failed to load conversations');
      }
      const data = await res.json();
      if (!isCurrent()) return;
      if (!Array.isArray(data?.conversations)) throw new Error('Invalid conversation list response');
      const rawList: ConversationSummary[] = data.conversations;
      const filtered = rawList.filter(
        (item) => (item.messageCount ?? 0) > 0 || item.conversationId === conversationId,
      );
      const hasMatchingConversation = filtered.some((item) => item.conversationId === conversationId);
      const pendingLocalConversation = pendingConversationRef.current || pendingAtRead;
      if (conversationId && !hasMatchingConversation && !pendingLocalConversation) {
        const cached = chatSessionStore.getMemoryChatSession(conversationId) ?? chatSessionStore.loadStoredChatSession(conversationId);
        const hasLocalChat = cached?.messages.some(message => !message.id.startsWith('welcome-') && message.id !== 'welcome')
          || persistQueueHandle.exportJobs(Number.MAX_SAFE_INTEGER).some(job => job.conversationId === conversationId);
        const hasCaseActivity = caseActivityRef.current.hasContent;
        const shouldKeepCurrent = hasLocalChat || hasCaseActivity || restoredConversationRef.current === conversationId
          || (filtered.length === 0 && conversationId !== 'default');
        if (shouldKeepCurrent) {
          const created = await createConversationRecord(conversationId, caseActivityRef.current.suggestedTitle);
          if (!isCurrent()) return;
          const nextList = created
            ? [created, ...filtered.filter((item) => item.conversationId !== created.conversationId)]
            : filtered;
          setConversations(nextList);
          return;
        }
      }

      setConversations(filtered);
      const shouldAdoptServerConversation =
        filtered.length &&
        (!conversationId || !hasMatchingConversation) &&
        !pendingLocalConversation;
      if (shouldAdoptServerConversation) {
        const adopted = queueNeedsAttention
          ? await guardedSetConversationId(filtered[0].conversationId)
          : await guardedSetConversationId(filtered[0].conversationId, { force: true });
        if (adopted) {
          pendingConversationRef.current = null;
        }
      }
      if (!filtered.length && !pendingLocalConversation) {
        const bypassQueue = !queueNeedsAttention;
        await beginNewConversation(undefined, bypassQueue ? { bypassQueueCheck: true } : undefined);
      }
    } catch (error) {
      console.warn('Failed to load conversations', error);
    } finally {
      if (isCurrent()) setConversationsLoading(false);
    }
  }, [token, conversationId, hasLoadedDraft, beginNewConversation, guardedSetConversationId, queueNeedsAttention, createConversationRecord, chatSessionStore]);

  useEffect(() => {
    if (!token || !hasLoadedDraft) return;
    fetchConversations();
  }, [token, hasLoadedDraft, fetchConversations]);

  useEffect(() => {
    if (!hasLoadedDraft || draftRestoreError) return;
    if (typeof window === 'undefined') return;
    if (acknowledgingStore.current === null || acknowledgingStore.current !== localDraftStore.current) void preserveCurrentDraft();
  }, [draftInput, hasLoadedDraft, draftRestoreError, draftSaveAttempt, preserveCurrentDraft]);

  useEffect(() => {
    const saved = acknowledgedDraft.current;
    if (saved && !pendingCaseWrite.current && !caseSavePending.current
      && (Object.keys(saved) as (keyof typeof saved)[]).some(key => saved[key] !== draftInput[key])) {
      acknowledgedDraft.current = null;
      setCasePersistenceNotice('Local changes — use Save to update My Cases.');
    }
  }, [draftInput]);

  const handleSaveCase = async (
    name: string,
    visibility: 'private' | 'public' = 'private',
    options?: SaveCaseOptions,
  ) => {
    if (!token || draftOwnerId === null) throw new Error('Sign in to save this case.');
    if (caseSavePending.current) throw new Error('A case save is already in progress. Wait for its result.');
    const input = latestDraftInput.current;
    const store = localDraftStore.current ??= createBrowserCaseDraftStore(draftOwnerId);
    const sameEditor = () => editorMounted.current && localDraftStore.current === store
      && latestEditorContext.current.token === token;
    caseSavePending.current = true;
    try {
      if (exportPendingJobs().length) {
        await flushPendingJobs();
        const pending = exportPendingJobs();
        if (pending.length && !(await confirm({ title: 'Save case before chat finishes saving?',
          description: `${pending.length} chat messages are still pending. Save this Case snapshot anyway?`,
          confirmText: 'Save anyway', cancelText: 'Wait' }))) throw new Error('SAVE_CANCELLED');
      }
      if (!sameEditor() || input !== latestDraftInput.current) throw new Error('The active draft changed before saving. Review it and save again.');
      let operation = pendingCaseWrite.current;
      const retrying = Boolean(operation);
      if (!operation) {
        if (continuationBlocked.current && !options?.forceNew) throw new Error(casePersistenceNotice || 'Check the saved Case before continuing, or use Save As for a separate copy.');
        const link = savedCaseLink.current;
        if (!options?.forceNew && currentCaseId && isCaseOwner && (!link || link.caseId !== currentCaseId || link.ownerId !== draftOwnerId)) {
          throw new Error('Reload this Case from My Cases before updating it, or use Save As for a separate copy.');
        }
        const shouldCreate = Boolean(options?.forceNew) || !currentCaseId || !isCaseOwner;
        const chosenConversationId = options?.resetConversation || options?.forceNew ? generateTempConversationId() : input.conversationId;
        const refs = compiledContextRefsFromSteps(input.sequence);
        const content = { sequence: projectGuiCase(input.sequence), useInstanceLanes: input.useInstanceLanes,
          instanceRoleMap: input.instanceRoleMap, description: input.caseDescription,
          ...(input.walkthroughs.length ? { walkthroughs: input.walkthroughs } : {}),
          ...(input.walkthroughSource ? { walkthroughSource: input.walkthroughSource } : {}),
          conversationId: chosenConversationId,
          ...(refs.length === 1 ? { compiled_context_id: refs[0].compiled_context_id } : {}),
          ...(refs.length ? { compiled_context_refs: refs } : {}),
          meta: { kind: options?.kind ?? 'case', instanceRoleMap: input.instanceRoleMap,
            ...(refs.length ? { compiledContextIds: refs.map(ref => ref.compiled_context_id) } : {}) } };
        operation = { id: newSaveOperationId(), ownerId: draftOwnerId,
          method: shouldCreate ? 'POST' : 'PUT', path: shouldCreate ? '/api/cases' : `/api/cases/${currentCaseId}`,
          ...(!shouldCreate && link ? { revision: link.revision } : {}),
          body: JSON.stringify({ name: name.trim(), visibility, conversationId: chosenConversationId, content }),
          source: { caseName: input.caseName, conversationId: input.conversationId, isPublicCase: input.isPublicCase },
          intent: { forceNew: Boolean(options?.forceNew), resetConversation: Boolean(options?.resetConversation), kind: options?.kind ?? 'case' } };
        // Record the immutable request and its recovery pointer before any network write.
        try { await persistBrowserCaseWrite(operation); }
        catch { throw new Error('Could not preserve this save for recovery. No save request was sent. Keep or export your draft.'); }
        if (!sameEditor() || input !== latestDraftInput.current) {
          removeBrowserCaseWrite(operation);
          throw new Error('The active draft changed before saving. Review it and save again.');
        }
        pendingCaseWrite.current = operation;
        if (!(await preserveCurrentDraft())) {
          if (sameEditor()) pendingCaseWrite.current = null;
          if (sameEditor()) removeBrowserCaseWrite(operation);
          throw new Error('Could not preserve the pending save. No save request was sent.');
        }
      }
      setCasePersistenceNotice('Saving Case…');
      let data: CaseRecord;
      try { data = await sendCaseWrite(operation, token); }
      catch (error) {
        if (sameEditor() && error instanceof CaseWriteError) {
          if (!error.uncertain) {
            pendingCaseWrite.current = null;
            if (await preserveCurrentDraft()) removeBrowserCaseWrite(operation);
            else if (sameEditor()) pendingCaseWrite.current = operation;
            if (!sameEditor()) throw error;
            if (['case_revision_conflict', 'saved_case_unavailable', 'case_revision_required'].includes(error.code ?? '')) {
              continuationBlocked.current = true;
            }
          }
          setCasePersistenceNotice(error.message);
        }
        throw error;
      }
      if (!sameEditor()) throw new Error('The saved snapshot is in My Cases. Your current draft is kept.');
      const latest = latestDraftInput.current;
      const unchanged = matchesSavedDraft(operation, latest);
      const submitted = JSON.parse(operation.body);
      const sameIntent = name.trim() === submitted.name && visibility === submitted.visibility
        && Boolean(options?.forceNew) === operation.intent.forceNew
        && Boolean(options?.resetConversation) === operation.intent.resetConversation
        && (options?.kind ?? 'case') === operation.intent.kind;
      const nextName = latest.caseName !== operation.source.caseName ? latest.caseName
        : retrying && name.trim() !== submitted.name ? name.trim() : submitted.name;
      const nextConversation = latest.conversationId !== operation.source.conversationId ? latest.conversationId
        : data.conversation_id || submitted.conversationId;
      const nextVisibility = latest.isPublicCase !== operation.source.isPublicCase ? latest.isPublicCase : Boolean(data.is_public);
      const link: SavedCaseLink = { ownerId: draftOwnerId, caseId: data.id, revision: data.revision! };
      // Persist the acknowledgement and latest authored work before dropping its retry pointer.
      acknowledgingStore.current = store;
      try {
        await store.write({ ...latest, caseName: nextName, conversationId: nextConversation, isPublicCase: nextVisibility, serverCase: link }, sameEditor);
      } catch {
        if (sameEditor()) setCasePersistenceNotice('The server confirmed the save, but local recovery could not be updated. Your work is kept. Retry Save to confirm it again.');
        throw new Error('Case saved on the server; local recovery is not updated. Keep this page open and retry Save or export your draft.');
      } finally {
        if (acknowledgingStore.current === store) acknowledgingStore.current = null;
      }
      if (!sameEditor()) throw new Error('The saved snapshot is in My Cases. Your current draft is kept.');
      const duringAcknowledgement = latestDraftInput.current;
      savedCaseLink.current = link; pendingCaseWrite.current = null; continuationBlocked.current = false;
      removeBrowserCaseWrite(operation);
      setCurrentCaseId(data.id); setIsCaseOwner(true);
      if (duringAcknowledgement.caseName === latest.caseName) setCaseName(nextName);
      if (duringAcknowledgement.conversationId === latest.conversationId) setConversationId(nextConversation);
      if (duringAcknowledgement.isPublicCase === latest.isPublicCase) setIsPublicCase(nextVisibility);
      const changed = duringAcknowledgement !== latest || !unchanged || retrying && !sameIntent;
      if (duringAcknowledgement !== latest) setDraftSaveAttempt(attempt => attempt + 1);
      acknowledgedDraft.current = changed ? null : { ...latest, caseName: nextName, conversationId: nextConversation, isPublicCase: nextVisibility };
      setCasePersistenceNotice(changed ? 'The earlier snapshot is saved. Your newer changes still need Save.' : 'Saved to My Cases.');
      toast.success(changed ? 'Earlier snapshot confirmed; newer changes are kept.' : `Case "${nextName}" saved`);
      if (nextConversation && nextConversation !== 'default') {
        void createConversationRecord(nextConversation, nextName).then(ensured => {
          if (!ensured || !sameEditor() || latestDraftInput.current.conversationId !== nextConversation) return;
          setConversations(prev => [ensured, ...prev.filter(item => item.conversationId !== ensured.conversationId)]);
        });
      }
      if (retrying && changed) throw new Error('The earlier save is confirmed. Your newer work is kept; review the save options and save again.');
    } finally { caseSavePending.current = false; }
  };

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 's') {
        e.preventDefault();
        if (workspace !== 'studio') return;
        if (!token) { toast.error('Sign in to save'); return; }
        const active = latestDraftInput.current;
        if ((currentCaseId && isCaseOwner || pendingCaseWrite.current) && active.caseName.trim()) {
          void handleSaveCase(active.caseName, active.isPublicCase ? 'public' : 'private').catch(error => {
            toast.error(error instanceof Error ? error.message : 'Failed to save case');
          });
        } else {
          toast('Use the ⋮ menu to save as a new case', { duration: 3000 });
        }
      }
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key === 'P') {
        e.preventDefault();
        void guardedSetViewMode('procedure');
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [workspace, token, currentCaseId, isCaseOwner, caseName, isPublicCase, guardedSetViewMode]);

  useEffect(() => {
    document.title = caseName ? `${caseName} — Call Flow Weaver` : 'Call Flow Weaver';
  }, [caseName]);

  const handleLoadCase = async (record: CaseRecord, options?: LoadCaseOptions) => {
      const request = ++caseLoadRequest.current;
      const input = latestDraftInput.current;
      const context = latestEditorContext.current;
      const isCurrent = () => editorMounted.current && request === caseLoadRequest.current
        && input === latestDraftInput.current && context.token === latestEditorContext.current.token
        && context.currentCaseId === latestEditorContext.current.currentCaseId
        && context.isCaseOwner === latestEditorContext.current.isCaseOwner;
      if (!(await ensureQueueReady())) {
        return false;
      }
      if (!isCurrent()) return false;
      let content: unknown = record.content;
      let resolvedRecord = record;
      if (content === undefined || content === null) {
        const res = await fetch(`/api/cases/${record.id}`, {
          headers: { 'Authorization': `Bearer ${token}` },
        });
        if (!isCurrent()) return false;
        if (!res.ok) throw new Error('Could not load this case. Your current draft is kept.');
        const full = await res.json();
        content = full.content;
        resolvedRecord = { ...record, ...full };
      }
      if (typeof content === 'string') {
          try {
              content = JSON.parse(content) as unknown;
          } catch {
              throw new Error('This case contains unreadable content. Your current draft is kept.');
          }
      }
      const parsed =
          content && typeof content === 'object' && !Array.isArray(content) ? (content as Record<string, unknown>) : {};
       const parsedSequence = parsed.sequence;
       if (!isEditableCaseSequence(parsedSequence)) throw new Error('This Case uses an unsupported flow format. You can export the original from My Cases.');
       const editableSequence = projectGuiCase(parsedSequence);
       const legacyCopy = editableSequence !== parsedSequence;
       const editOriginal = resolvedRecord.is_owner && !legacyCopy;
       const parsedWalkthroughs = parsed.walkthroughs === undefined ? [] : readWalkthroughs(parsed.walkthroughs);
       if (!parsedWalkthroughs) throw new Error('This case has unreadable walkthroughs.');
       if (!isCurrent()) return false;
       if (!(await preserveCurrentDraft()) || !isCurrent()) return false;
       resetPersistence();
       if (legacyCopy) setCasePersistenceNotice('Opened an editable copy of an older Case. Save creates a separate Case.');
       if (editOriginal && draftOwnerId !== null) {
         if (Number.isSafeInteger(resolvedRecord.revision) && resolvedRecord.revision! > 0) {
           savedCaseLink.current = { ownerId: draftOwnerId, caseId: resolvedRecord.id, revision: resolvedRecord.revision! };
         } else {
           continuationBlocked.current = true;
           setCasePersistenceNotice('This Case has no confirmed revision. Reload it from My Cases before updating the original.');
         }
       }
       setDraftRestoreError(false);
       setSequence(editableSequence);
       setWalkthroughs(parsedWalkthroughs);
       setWalkthroughSource(readWalkthroughBinding(parsed.walkthroughSource));
       setUseInstanceLanes(parsed.useInstanceLanes === true);
       const parsedInstanceRoleMap =
         parsed.instanceRoleMap ??
         (parsed.meta && typeof parsed.meta === 'object' && !Array.isArray(parsed.meta)
           ? (parsed.meta as Record<string, unknown>).instanceRoleMap
           : undefined);
       if (parsedInstanceRoleMap && typeof parsedInstanceRoleMap === 'object') {
         setInstanceRoleMap(parsedInstanceRoleMap as InstanceRoleMapV1);
       } else {
         setInstanceRoleMap(null);
       }
       setCaseDescription(typeof parsed.description === 'string' ? parsed.description : '');
       const contentConversationId = typeof parsed.conversationId === 'string' ? parsed.conversationId : undefined;
      const baseConversationId = resolvedRecord.conversation_id || contentConversationId;
      const shouldFork = legacyCopy || (options?.forkConversation ?? !resolvedRecord.is_owner);
       const nextConversationId = shouldFork ? generateTempConversationId() : baseConversationId || generateTempConversationId();
       // Commit the flow and its identity together, before asynchronous chat work.
       setConversationId(nextConversationId);
       if (nextConversationId !== 'default') {
         void createConversationRecord(nextConversationId, record.name || undefined).then(ensured => {
           if (!ensured || !editorMounted.current || request !== caseLoadRequest.current
             || context.token !== latestEditorContext.current.token
             || latestDraftInput.current.conversationId !== nextConversationId) return;
           setConversations(prev => [ensured, ...prev.filter(item => item.conversationId !== ensured.conversationId)]);
         });
       }
       setIsPublicCase(Boolean(editOriginal && resolvedRecord.is_public));
       setCaseName(resolvedRecord.name || '');
       setCurrentCaseId(editOriginal ? resolvedRecord.id : null);
       setIsCaseOwner(Boolean(editOriginal));
      return true;
  };

  const handleStartNewCase = useCallback(async () => {
    if (!(await ensureQueueReady())) return false;
    const input = latestDraftInput.current;
    if ((sequence.length || walkthroughs.length || caseName.trim() || caseDescription.trim()) && !(await confirm({
      title: 'Start a new case?',
      description: 'Your current draft stays in Local drafts. The new case opens with an empty flow.',
      confirmText: 'Start new case',
      cancelText: 'Continue editing',
    }))) return false;
    const store = localDraftStore.current;
    if (input !== latestDraftInput.current || !(await preserveCurrentDraft())
      || input !== latestDraftInput.current || localDraftStore.current !== store) return false;
    resetPersistence();
    setSequence([]);
    setWalkthroughs([]);
    setWalkthroughSource(undefined);
    setUseInstanceLanes(false);
    setInstanceRoleMap(null);
    setCaseName('');
    setCaseDescription('');
    setIsPublicCase(false);
    await beginNewConversation(undefined, { bypassQueueCheck: true });
    setCurrentCaseId(null);
    setIsCaseOwner(false);
    setDraftRestoreError(false);
    return true;
  }, [beginNewConversation, ensureQueueReady, confirm, sequence.length, walkthroughs.length, caseName, caseDescription, preserveCurrentDraft, resetPersistence]);

  const applyImportedDraft = async (draft: Pick<RecordedDraft, 'steps' | 'name' | 'walkthroughSource'>, isSelected = () => true,
    outlines: Walkthrough[] = []) => {
    const input = latestDraftInput.current;
    const context = latestEditorContext.current;
    if (!context.token || !(await ensureQueueReady())) return false;
    if (input !== latestDraftInput.current || context.token !== latestEditorContext.current.token
      || context.currentCaseId !== latestEditorContext.current.currentCaseId
      || context.isCaseOwner !== latestEditorContext.current.isCaseOwner || !editorMounted.current || !isSelected()) return false;
    if (!draft.steps.length || !(await preserveCurrentDraft()) || input !== latestDraftInput.current
      || context.token !== latestEditorContext.current.token || context.currentCaseId !== latestEditorContext.current.currentCaseId
      || context.isCaseOwner !== latestEditorContext.current.isCaseOwner || !editorMounted.current || !isSelected()) return false;
    resetPersistence();
    setSequence(draft.steps); setCaseName(draft.name); setCaseDescription('');
    setWalkthroughs(outlines);
    setWalkthroughSource(draft.walkthroughSource);
    setUseInstanceLanes(false); setInstanceRoleMap(null);
    setIsPublicCase(false); setCurrentCaseId(null); setIsCaseOwner(false);
    setDraftRestoreError(false);
    await guardedSetConversationId(generateTempConversationId(), { force: true });
    switchWorkspace('studio'); setViewMode('build');
    return true;
  };

  const handleImportCapture = (draft: CaptureImportDraft) => applyImportedDraft(draft);

  const handleCopyRecording = async (draft: RecordedDraft, isSelected: () => boolean, carryWalkthroughs = false) => {
    const input = latestDraftInput.current;
    const context = latestEditorContext.current;
    const isCurrent = () => editorMounted.current && explorePreviewActive.current && isSelected() && input === latestDraftInput.current
      && context.token === latestEditorContext.current.token
      && context.currentCaseId === latestEditorContext.current.currentCaseId
      && context.isCaseOwner === latestEditorContext.current.isCaseOwner;
    const outlines = carryWalkthroughs && input.walkthroughSource && draft.walkthroughSource
      ? walkthroughOutlines(input.walkthroughs, input.walkthroughSource, draft.walkthroughSource) : [];
    if (!context.token || !isCurrent() || (carryWalkthroughs && !outlines.length) || !(await confirm({
      title: carryWalkthroughs ? 'Copy recording and walkthrough outlines?' : 'Copy recording to Studio?',
      description: carryWalkthroughs
        ? `${draft.recordingLabel} will open as a new private draft. Select new evidence and review the step text for this recording. Your original draft stays in Local drafts.`
        : `${draft.recordingLabel} will open as a new private draft. The current draft and original recording are kept.`,
      confirmText: 'Copy to Studio', cancelText: 'Keep reading' }))) return;
    if (!isCurrent() || !(await applyImportedDraft(draft, isCurrent, outlines))) {
      toast.error('Could not copy this recording. Your current draft is kept.');
    }
  };

  const handleRecoverLocalDraft = async (record: LocalCaseDraftRecord) => {
    if (!(await ensureQueueReady())) return;
    const input = latestDraftInput.current;
    const context = latestEditorContext.current;
    if (!(await confirm({ title: 'Open a recovery copy?',
      description: 'Your current draft and the original record are kept. Save the recovered copy as a new case.',
      confirmText: 'Open copy', cancelText: 'Keep editing' }))) return;
    if (input !== latestDraftInput.current || context.token !== latestEditorContext.current.token
      || context.currentCaseId !== latestEditorContext.current.currentCaseId
      || context.isCaseOwner !== latestEditorContext.current.isCaseOwner) return;
    try {
      const store = localDraftStore.current;
      const source = await store?.readRecord(record.id);
      const isCurrent = () => editorMounted.current && store === localDraftStore.current && input === latestDraftInput.current
        && context.token === latestEditorContext.current.token && context.currentCaseId === latestEditorContext.current.currentCaseId
        && context.isCaseOwner === latestEditorContext.current.isCaseOwner;
      if (!isCurrent()) return;
      if (!source || source.raw !== record.raw) {
        refreshLocalDrafts(); toast.error('This local draft changed. Review its latest entry and open it again.'); return;
      }
      if (!source.payload || !isEditableCaseSequence(source.payload.sequence) || !(await preserveCurrentDraft()) || !isCurrent()) return;
      resetPersistence();
      const payload = projectGuiCase(source.payload);
      setSequence(payload.sequence);
      setWalkthroughs(payload.walkthroughs ?? []);
      setWalkthroughSource(payload.walkthroughSource);
      setUseInstanceLanes(payload.useInstanceLanes === true);
      setInstanceRoleMap(payload.instanceRoleMap && typeof payload.instanceRoleMap === 'object' ? payload.instanceRoleMap : null);
      setCaseName(typeof payload.caseName === 'string' ? payload.caseName : '');
      setCaseDescription(typeof payload.caseDescription === 'string' ? payload.caseDescription : '');
      setIsPublicCase(false); setCurrentCaseId(null); setIsCaseOwner(false);
      await guardedSetConversationId(generateTempConversationId(), { force: true });
      setDraftRestoreError(false); setLocalDraftsOpen(false);
      switchWorkspace('studio'); setViewMode('build');
      toast.success('Opened a local recovery copy. Save as a new case to keep it on the server.');
    } catch { toast.error('Could not open this recovery copy. Your current draft is kept.'); }
  };

  const handleRenameConversation = useCallback(
    async (targetConversationId: string, nextTitle: string) => {
      if (!token) throw new Error('Not authenticated');
      const res = await fetch(`/api/ai/conversations/${encodeURIComponent(targetConversationId)}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ title: nextTitle }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data?.error || 'Failed to rename conversation');
      }
      if (data?.conversation) {
        setConversations((prev) =>
          prev.map((item) => (item.conversationId === targetConversationId ? data.conversation : item)),
        );
      }
    },
    [token],
  );

  const handleDeleteConversation = useCallback(
    async (targetConversationId: string) => {
      if (!token) throw new Error('Not authenticated');
      if (conversationId === targetConversationId && !(await ensureQueueReady())) {
        return;
      }
      const res = await fetch(`/api/ai/conversations/${encodeURIComponent(targetConversationId)}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!res.ok) {
        const text = await res.text();
        throw new Error(text || 'Failed to delete conversation');
      }
      let nextPreferredId: string | null = null;
      setConversations((prev) => {
        const filtered = prev.filter((item) => item.conversationId !== targetConversationId);
        nextPreferredId = filtered[0]?.conversationId || null;
        return filtered;
      });
      if (conversationId === targetConversationId) {
        if (nextPreferredId) {
          await guardedSetConversationId(nextPreferredId, { force: true });
        } else {
          void beginNewConversation(undefined, { bypassQueueCheck: true });
        }
      }
      await fetchConversations();
    },
    [token, conversationId, beginNewConversation, fetchConversations, ensureQueueReady, guardedSetConversationId],
  );

  const activeConversation = useMemo(
    () => conversations.find((item) => item.conversationId === conversationId) || null,
    [conversations, conversationId],
  );
  const hasDraftContent = sequence.length > 0 || walkthroughs.length > 0 || Boolean(
    caseName.trim() || caseDescription.trim() || walkthroughSource || useInstanceLanes || instanceRoleMap ||
    currentCaseId != null || savedCaseLink.current || pendingCaseWrite.current || isPublicCase,
  );
  const studioDraftState = !hasLoadedDraft ? 'restoring'
    : draftRestoreError || hasDraftContent ? 'editing' : 'empty';

  return (
    <div className="flex flex-col h-screen bg-background text-foreground overflow-hidden font-sans">
      <Header onLoadLabRun={applyLabRun} sourceRead={sourceRead}
        workspace={workspace}
        onWorkspaceChange={guardedSwitchWorkspace}
        viewMode={viewMode} 
        setViewMode={guardedSetViewMode} 
        queuePendingCount={derivedPendingCount}
        queueErrorCount={derivedErrorCount}
        onQueueAction={handleManualQueueFlush}
        isPresentationDemo={workspace === 'explore'}
      />
      {draftRestoreError && <div role="alert" className="border-b border-amber-200 bg-amber-50 px-4 py-2 text-xs text-amber-900">The saved Studio draft could not be restored. Autosave is paused to preserve it. Export the original from Local drafts or start a new case to save separately.</div>}
      {draftSaveError && <div role="alert" className="flex flex-wrap items-center gap-2 border-b border-amber-200 bg-amber-50 px-4 py-2 text-xs text-amber-900">
        <span>{draftSaveError}</span>
        <button type="button" className="underline" onClick={() => setDraftSaveAttempt(value => value + 1)}>Retry save</button>
        <button type="button" className="underline" onClick={() => downloadCaseJson(JSON.stringify(projectGuiCase(latestDraftInput.current), null, 2), 'studio-draft.json')}>Export current draft</button>
      </div>}
      {queueNeedsAttention && (
        <div
          className={clsx(
            'flex items-center justify-between px-4 py-2 text-xs',
            queueBannerTone === 'error'
              ? 'bg-red-50 text-red-700 border-b border-red-200'
              : 'bg-amber-50 text-amber-800 border-b border-amber-200',
          )}
        >
          <span>{queueBannerMessage}</span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handleManualQueueFlush}
              className={clsx(
                'rounded border px-2 py-1 text-[11px] font-semibold',
                queueBannerTone === 'error'
                  ? 'border-red-300 text-red-700 bg-white/80 hover:bg-white'
                  : 'border-amber-300 text-amber-700 bg-white/80 hover:bg-white',
              )}
            >
              Save All
            </button>
            <button
              type="button"
              onClick={() =>
                setBeaconState((prev) => ({ pending: false, error: null, lastSuccessAt: prev.lastSuccessAt }))
              }
              className="text-[11px] text-gray-500 underline-offset-2 hover:underline"
            >
              Ignore
            </button>
          </div>
        </div>
      )}
      {!queueNeedsAttention && showSuccessBanner && (
        <div className="flex items-center justify-between border-b border-emerald-100 bg-emerald-50 px-4 py-2 text-xs text-emerald-700">
          <span>All chat messages were saved successfully.</span>
          <button
            type="button"
            onClick={() => setShowSuccessBanner(false)}
            className="text-[11px] font-medium text-emerald-700 underline-offset-2 hover:underline"
          >
            Got it
          </button>
        </div>
      )}
      <div className="flex flex-1 overflow-hidden">
        <div className="flex-1 flex flex-col min-w-0">
          <RetainedMode name="explore" active={workspace === 'explore'}>
            <Suspense fallback={<p className="p-4 text-xs">Loading cases…</p>}>
              <ExploreWorkspace sourceRead={sourceRead} operationDetailRead={operationDetailRead} recordedRun={recordedRun} viewMode={viewMode} onModeChange={guardedSetViewMode}
                persistQueueHandle={persistQueueHandle} onQueueSyncedChange={registerExploreQueueSyncedHandler}
                carryWalkthroughsFrom={walkthroughs.some(guide => guide.recordingId === walkthroughSource?.recordingId)
                  ? walkthroughSource : undefined}
                onCopyRecording={workspace === 'explore' && viewMode === 'preview' ? handleCopyRecording : undefined} />
            </Suspense>
          </RetainedMode>
          <RetainedMode name="studio" active={workspace === 'studio'}>
            <div className="flex min-h-0 min-w-0 flex-1 flex-col">
              <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-gray-200 bg-white px-3 py-1.5 text-xs text-gray-500">
                <span>Case draft <span className="ml-2 font-medium text-gray-700">{caseName || 'Untitled case'}</span></span>
                {casePersistenceNotice && <span role="status" className="min-w-0 break-words">{casePersistenceNotice}</span>}
                {continuationBlocked.current && savedCaseLink.current && !pendingCaseWrite.current && <button type="button"
                  onClick={() => void verifySavedCase()} className="rounded px-2 py-1 text-gray-600 underline hover:bg-gray-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500">Retry check</button>}
                <button type="button" onClick={() => setLocalDraftsOpen(true)} className="ml-auto rounded px-2 py-1 text-gray-600 hover:bg-gray-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500">Local drafts</button>
              </div>
              <MainContent 
                 studioDraftState={studioDraftState}
                 viewMode={viewMode} 
                 onModeChange={guardedSetViewMode}
                 onSaveCase={handleSaveCase}
                 onLoadCase={handleLoadCase}
                 onNewCase={handleStartNewCase}
                  onImportCapture={handleImportCapture}
                 currentCaseId={currentCaseId}
                 savedCaseRevision={savedCaseLink.current?.caseId === currentCaseId ? savedCaseLink.current?.revision : undefined}
                 currentCaseVisibility={isPublicCase ? 'public' : 'private'}
                 sequence={sequence}
                 setSequence={setSequence}
                 walkthroughs={walkthroughs}
                 setWalkthroughs={setWalkthroughs}
                 walkthroughSource={walkthroughSource}
                 setWalkthroughSource={setWalkthroughSource}
                 useInstanceLanes={useInstanceLanes}
                 setUseInstanceLanes={setUseInstanceLanes}
                 instanceRoleMap={instanceRoleMap}
                 setInstanceRoleMap={setInstanceRoleMap}
                 caseName={caseName}
                 setCaseName={setCaseName}
                 caseDescription={caseDescription}
                 setCaseDescription={setCaseDescription}
                 conversationId={conversationId}
                activeConversation={activeConversation}
                onOpenConversationDrawer={token ? () => setConversationDrawerOpen(true) : undefined}
                persistQueueHandle={persistQueueHandle}
                onQueueSyncedChange={registerQueueSyncedHandler}
            />
            </div>
          </RetainedMode>
        </div>
      </div>
      {localDraftsOpen && <LocalDraftsModal records={localDrafts} error={localDraftListError}
        onClose={() => setLocalDraftsOpen(false)} onRecover={handleRecoverLocalDraft}
        onExport={record => downloadCaseJson(record.raw, 'studio-draft-original.json')} />}
      {token && (
        <AnimatePresence>
          {isConversationDrawerOpen && (
            <motion.div
              key="drawer-backdrop"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.2 }}
              className="fixed inset-0 z-30 bg-black/20"
              onClick={() => setConversationDrawerOpen(false)}
              aria-hidden="true"
            />
          )}
          {isConversationDrawerOpen && (
            <ConversationDrawer
              key="drawer"
              open={true}
              onClose={() => setConversationDrawerOpen(false)}
              conversations={conversations}
              activeConversationId={conversationId}
              onSelect={(id) => {
                void guardedSetConversationId(id).then((ok) => {
                    if (ok) {
                      setConversationDrawerOpen(false);
                    }
                  });
                }}
                onCreate={() => {
                  beginNewConversation().then(() => {
                    fetchConversations();
                  });
                }}
                onRename={handleRenameConversation}
                onDelete={handleDeleteConversation}
                loading={conversationsLoading}
              />
          )}
        </AnimatePresence>
      )}
    </div>
  );
}
